"""FastAPI application: JSON API under /api, WebSocket at /ws, static UI.

Reuses the same services and background-job store as the CLI so the web
UI and terminal stay in sync. Built as a single process that also serves
the prebuilt React frontend from :data:`STATIC_DIR`.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
import json
import math
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from array import array
from collections.abc import Callable
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from fastapi import HTTPException, Request
from pydantic import BaseModel, ValidationError

from bankai import __version__
from bankai.cli import bgjobs as bgjobs_mod
from bankai.config import (
    AnimeAutomationSettings,
    MangaSettings,
    SelectorSettings,
    get_settings,
    reset_settings_cache,
)
from bankai.logging import get_logger
from bankai.processor.extractor import normalize_stream_url
from bankai.queue.models import MediaKind
from bankai.web import anime as anime_mod
from bankai.web import discover as discover_mod
from bankai.web import erai as erai_mod
from bankai.web import jobs as webjobs
from bankai.web import media as media_mod
from bankai.web import posters as posters_mod
from bankai.web import review as review_mod

log = get_logger(__name__)

STATIC_DIR = Path(__file__).parent / "static"

# In-memory cache of downsampled audio waveforms keyed by (path, mtime, stream).
_WAVEFORM_CACHE: dict[tuple, dict] = {}
_WAVEFORM_CACHE_LOCK = threading.Lock()

# Requests from the review preloader and an immediate Play click can target the
# exact same clip.  Stripe the cache locks so only one ffmpeg process builds a
# given key while unrelated clips can still be prepared concurrently.
_CLIP_CACHE_LOCKS = tuple(threading.Lock() for _ in range(64))

# Cap concurrent ffmpeg transcodes. Review scrubbing + many open browser tabs
# used to spawn dozens of ffmpeg at once, exhausting the request threadpool and
# hanging the whole server. Requests that can't get a slot fail fast with 503
# so the client can show a loader and retry instead of blocking everything.
_FFMPEG_SLOTS = threading.BoundedSemaphore(4)
_LAPTOP_VPN_SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
_RECENT_RELEASE_CACHE: dict[tuple[str, int], tuple[float, dict]] = {}


def _backfill_review_source_video_fps() -> None:
    """Recover declared German FPS for outputs made before it was persisted."""

    from bankai.cli import bgjobs

    by_output: dict[str, float] = {}
    for job in bgjobs.list_jobs():
        if not job.final_path:
            continue
        fps = bgjobs.source_video_fps(job)
        if fps is None:
            continue
        try:
            by_output[str(Path(job.final_path).resolve())] = fps
        except OSError:
            continue
    if not by_output:
        return
    for entry in media_mod.scan_library():
        state = review_mod.get_state(entry.path)
        if state.source_video_fps is not None:
            continue
        try:
            fps = by_output.get(str(Path(entry.path).resolve()))
        except OSError:
            continue
        if fps is not None:
            review_mod.set_source_video_fps(entry.path, fps)


def _backfill_review_metadata() -> None:
    _backfill_review_source_video_fps()
    _backfill_review_duration_integrity()


def _backfill_review_duration_integrity() -> None:
    """Populate runtime compatibility for review files made by older builds."""
    for entry in media_mod.scan_library():
        state = review_mod.get_state(entry.path)
        if state.duration_compatible is not None:
            continue
        info = media_mod.probe(Path(entry.path))
        if info is None or not info.duration:
            continue
        german = next(
            (
                track
                for track in info.audio_tracks
                if track.is_german and track.duration and track.duration > 0
            ),
            None,
        )
        if german is None or german.duration is None:
            continue
        delta = german.duration - info.duration
        incompatible = abs(delta) > max(300.0, info.duration * 0.08)
        confidence = state.sync_confidence
        if incompatible and confidence is not None:
            confidence = min(confidence, 0.2)
        review_mod.set_sync_review(
            entry.path,
            needs_review=state.needs_sync_review or incompatible,
            confidence=confidence,
            applied_delay_ms=state.auto_delay_ms,
            duration_delta_seconds=delta,
            duration_compatible=not incompatible,
        )


def _laptop_vpn_command(command: str, *, timeout: int = 20) -> subprocess.CompletedProcess[str]:
    """Run one fixed NordVPN command on the configured ``laptop`` SSH host."""
    if command not in {"status", "connect"}:
        raise ValueError("unsupported VPN command")
    # Keller already uses this SSH target for remote extraction, including the
    # LocalSystem service account's working key. On development machines the
    # requested ``ssh laptop`` alias remains the fallback.
    target = get_settings().scraper.remote_extract_ssh.strip() or "laptop"
    return subprocess.run(
        [*_LAPTOP_VPN_SSH, target, "nordvpn", command],
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def _gluetun_get(path: str, *, method: str = "GET", json_body: dict | None = None) -> dict:
    import httpx

    vpn = get_settings().vpn
    headers = {"X-API-Key": vpn.api_key} if vpn.api_key else {}
    response = httpx.request(
        method,
        vpn.control_url.rstrip("/") + path,
        headers=headers,
        json=json_body,
        timeout=8.0,
    )
    response.raise_for_status()
    return response.json() if response.content else {}


def _gluetun_vpn_status() -> dict:
    """What the tunnel qBittorrent sits behind is doing, from gluetun itself.

    "Connected" means the tunnel is running *and* traffic is actually leaving
    through it: gluetun can report running for a moment after a server stops
    answering, and a public IP is only known once packets have made it out.
    """
    try:
        state = _gluetun_get("/v1/vpn/status").get("status")
        ip = _gluetun_get("/v1/publicip/ip")
    except Exception as exc:  # unreachable, unauthorised, or not JSON
        return {"connected": False, "status": "unavailable", "detail": f"gluetun: {exc}"[:500]}
    port = None
    with suppress(Exception):
        port = _gluetun_get("/v1/portforward").get("port") or None
    public_ip = ip.get("public_ip") or ""
    connected = state == "running" and bool(public_ip)
    where = ", ".join(part for part in (ip.get("city"), ip.get("country")) if part)
    parts = [f"Proton via gluetun: {state or 'unknown'}"]
    if public_ip:
        parts.append(f"{public_ip} ({where})" if where else public_ip)
    if port:
        parts.append(f"forwarded port {port}")
    return {
        "connected": connected,
        "status": "connected" if connected else "disconnected",
        "detail": " · ".join(parts),
        "public_ip": public_ip or None,
        "forwarded_port": port,
    }


def _vpn_status() -> dict:
    return _gluetun_vpn_status() if get_settings().vpn.control_url else _laptop_vpn_status()


def _laptop_vpn_status() -> dict:
    try:
        result = _laptop_vpn_command("status")
    except (OSError, subprocess.SubprocessError) as exc:
        return {
            "connected": False,
            "status": "unavailable",
            "detail": str(exc)[:500],
        }
    output = "\n".join(part for part in (result.stdout, result.stderr) if part).strip()
    connected = bool(re.search(r"^\s*status\s*:\s*connected\b", output, re.I | re.M))
    return {
        "connected": connected,
        "status": "connected" if connected else "disconnected",
        "detail": output[:500] or f"nordvpn status exited with code {result.returncode}",
    }


def _stream_site_from_url(url: str) -> str:
    """Return the scraper id for a wrapper URL, or ``unknown`` for a hoster.

    Direct hoster links such as VOE must not be sent through a page scraper;
    the extractor can consume them directly through yt-dlp/Playwright.
    """
    parsed = urlparse(url.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("source URL must be an http(s) link")
    host = parsed.hostname.lower().rstrip(".")

    def is_host(domain: str) -> bool:
        return host == domain or host.endswith(f".{domain}")

    if is_host("filmpalast.to"):
        return "filmpalast"
    if any(is_host(domain) for domain in ("burningseries.ac", "bs.to", "bs.cine.to")):
        return "burningseries"
    if is_host("aniworld.to"):
        return "aniworld"
    if is_host("kinox.to"):
        return "kinox"
    return "unknown"


async def _verify_filmpalast_source(url: str) -> int:
    """Return the supported mirror count for a Filmpalast wrapper URL."""
    parsed = urlparse(url.strip())
    host = (parsed.hostname or "").casefold().rstrip(".")
    if not (host == "filmpalast.to" or host.endswith(".filmpalast.to")):
        return 0
    from bankai.scraper.backends.filmpalast import FilmpalastBackend

    backend = FilmpalastBackend()
    try:
        return len(await backend.resolve_live_streams(url))
    finally:
        await backend.aclose()


# Whether the review previews may use the GPU (NVDEC + NVENC); off after a CUDA failure.
_GPU_PREVIEW: dict[str, bool] = {}


def _waveform_envelope(
    samples: Any,
    bins: int,
    *,
    smoothing_radius: int = 1,
) -> bytearray:
    """Build a stable dBFS loudness envelope from full-band PCM samples.

    Each bin uses winsorised RMS: the loudest two percent of samples are capped
    before energy is calculated, so a click or decode glitch cannot create a
    large bar for an otherwise quiet moment. Values are mapped against a fixed
    -72 dBFS noise floor. Crucially, there is no per-window normalisation, so a
    quiet scene remains visually quiet and comparable with a loud scene.
    """
    n = len(samples)
    if n == 0 or bins <= 0:
        return bytearray()
    count = min(bins, n)
    powers: list[float] = []
    for index in range(count):
        lo = index * n // count
        hi = max(lo + 1, (index + 1) * n // count)
        chunk = samples[lo:hi]
        if not chunk:
            continue
        absolute = sorted(abs(int(sample)) for sample in chunk)
        cap = absolute[min(len(absolute) - 1, int((len(absolute) - 1) * 0.98))]
        powers.append(sum(min(abs(int(sample)), cap) ** 2 for sample in chunk) / len(chunk))

    if not any(power > 0 for power in powers):
        return bytearray(len(powers))
    # Overview lanes benefit from a short integration window. Detailed review
    # lanes pass radius=0 so transient edges remain available for alignment.
    smoothed: list[float] = []
    for index in range(len(powers)):
        nearby = powers[
            max(0, index - smoothing_radius) : min(len(powers), index + smoothing_radius + 1)
        ]
        smoothed.append(sum(nearby) / len(nearby))
    floor_db = -72.0
    values = bytearray()
    for power in smoothed:
        if power <= 0:
            values.append(0)
            continue
        rms = math.sqrt(power) / 32768.0
        dbfs = 20.0 * math.log10(max(rms, 1e-9))
        values.append(max(0, min(127, round((dbfs - floor_db) * 127 / -floor_db))))
    return values


_R128_VALUE_RE = re.compile(r"lavfi\.r128\.M=(-?\d+(?:\.\d+)?)")


def _ebur128_envelope(output: str, bins: int) -> bytearray:
    """Map FFmpeg's EBU R128 momentary-loudness frames to display bars.

    R128's 400 ms integration window models perceived loudness much better
    than raw PCM peaks.  We keep a fixed LUFS scale so quiet passages remain
    visibly quiet instead of being normalised to fill the canvas.
    """
    loudness = [float(match.group(1)) for match in _R128_VALUE_RE.finditer(output)]
    if not loudness or bins <= 0:
        return bytearray()
    count = min(bins, len(loudness))
    values = bytearray()
    floor_lufs, ceiling_lufs = -70.0, -5.0
    for index in range(count):
        lo = index * len(loudness) // count
        hi = max(lo + 1, (index + 1) * len(loudness) // count)
        # Average in the energy domain, not directly in decibels.
        energy = sum(10.0 ** (value / 10.0) for value in loudness[lo:hi]) / (hi - lo)
        lufs = 10.0 * math.log10(max(energy, 1e-12))
        scaled = (lufs - floor_lufs) / (ceiling_lufs - floor_lufs)
        values.append(max(0, min(127, round(scaled * 127))))
    return values


@contextmanager
def _ffmpeg_slot():
    if not _FFMPEG_SLOTS.acquire(timeout=1.0):
        raise HTTPException(status_code=503, detail="transcoder busy")
    try:
        yield
    finally:
        _FFMPEG_SLOTS.release()


def _clips_dir() -> Path:
    from bankai.web.review import _state_root

    d = _state_root() / "clips"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _waveforms_dir() -> Path:
    from bankai.web.review import _state_root

    directory = _state_root() / "waveforms"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _waveform_cache_path(key: tuple) -> Path:
    digest = hashlib.sha1(repr(key).encode("utf-8")).hexdigest()
    return _waveforms_dir() / f"{digest}.json"


def _waveform_cache_get(key: tuple) -> dict | None:
    with _WAVEFORM_CACHE_LOCK:
        hit = _WAVEFORM_CACHE.get(key)
    if hit is not None:
        return hit
    path = _waveform_cache_path(key)
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    with _WAVEFORM_CACHE_LOCK:
        _WAVEFORM_CACHE[key] = value
    return value


def _waveform_cache_put(key: tuple, value: dict) -> None:
    with _WAVEFORM_CACHE_LOCK:
        _WAVEFORM_CACHE[key] = value
        while len(_WAVEFORM_CACHE) > 512:
            _WAVEFORM_CACHE.pop(next(iter(_WAVEFORM_CACHE)))
    path = _waveform_cache_path(key)
    tmp = path.with_name(f"{path.name}.{threading.get_ident()}.tmp")
    try:
        tmp.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        tmp.unlink(missing_ok=True)


def _clip_cache_path(key: str, ext: str) -> Path:
    import hashlib

    digest = hashlib.sha1(key.encode("utf-8")).hexdigest()
    return _clips_dir() / f"{digest}.{ext}"


def _cached_clip(key: str, ext: str, build) -> Path:
    """Return a disk-cached media clip, building it once via ``build(tmp)``.

    Clips (short audio/video windows for the review tool) are cached so
    replaying/scrubbing a section is instant and doesn't re-transcode.
    """
    out = _clip_cache_path(key, ext)
    lock = _CLIP_CACHE_LOCKS[hash(key) % len(_CLIP_CACHE_LOCKS)]
    with lock:
        if out.exists() and out.stat().st_size > 0:
            return out
        tmp = out.with_name(out.name + ".tmp")
        build(tmp)
        if not tmp.exists() or tmp.stat().st_size == 0:
            tmp.unlink(missing_ok=True)
            raise HTTPException(status_code=500, detail="clip build failed")
        tmp.replace(out)
        return out


def _video_clip_cache_key(
    path: Path,
    *,
    mtime_ns: int,
    start: float,
    dur: float,
    height: int,
    audio: int | None,
) -> str:
    return f"{path}|{mtime_ns}|vid3|{round(start, 2)}|{round(dur, 2)}|{height}|{audio}"


def _audio_clip_cache_key(
    path: Path,
    *,
    mtime_ns: int,
    stream: int,
    start: float,
    dur: float,
    lead: float,
    rate: float,
) -> str:
    return (
        f"{path}|{mtime_ns}|aud3|{stream}|{round(start, 3)}|{round(dur, 3)}"
        f"|{round(lead, 3)}|{round(rate, 6)}"
    )


def _norm_title(s: str) -> str:
    """Loosely normalise a title/filename so a queue job and its finished
    library file collapse to the same key (one row per movie)."""
    s = s.lower()
    s = re.sub(r"\.[a-z0-9]{2,4}$", "", s)  # extension
    s = re.sub(r"\(\d{4}\)", "", s)  # (2016)
    s = re.sub(r"\b(19|20)\d{2}\b", "", s)  # bare year
    s = re.sub(r"[^a-z0-9]+", "", s)  # punctuation / whitespace
    return s


def _title_membership_keys(title: str) -> set[str]:
    """Return conservative aliases used only for catalog membership checks.

    Media folders sometimes insert a sequel number that the canonical TVDB
    title omits (``Maleficent 2 - Mistress of Evil`` versus
    ``Maleficent: Mistress of Evil``). Ignore such a standalone number only
    when at least three other title words remain, so short numbered sequels
    such as ``Frozen 2`` never collapse into the original.
    """

    keys = {_norm_title(title)}
    value = title.lower()
    value = re.sub(r"\.[a-z0-9]{2,4}$", "", value)
    value = re.sub(r"\(?\b(?:19|20)\d{2}\b\)?", "", value)
    tokens = re.findall(r"[a-z0-9]+", value)
    sequel_numbers = {token for token in tokens if token.isdigit() and 1 <= int(token) <= 20}
    words = [token for token in tokens if token not in sequel_numbers]
    if sequel_numbers and len(words) >= 3:
        keys.add("".join(words))
    return {key for key in keys if key}


async def _in_qbittorrent(torrent_hash: str) -> bool:
    """Whether qBittorrent still has this torrent (False when it cannot be asked)."""
    from bankai.torrent.qbittorrent import QBittorrentClient

    try:
        async with QBittorrentClient(timeout=6.0) as qbit:
            return bool(await qbit.info([torrent_hash]))
    except Exception:
        return False


def _set_cli_option(args: list[str], option: str, value: str) -> list[str]:
    """Return argv with one canonical ``option value`` pair."""
    updated: list[str] = []
    skip_next = False
    for arg in args:
        if skip_next:
            skip_next = False
            continue
        if arg == option:
            skip_next = True
            continue
        if arg.startswith(f"{option}="):
            continue
        updated.append(arg)
    updated.extend([option, value])
    return updated


def _extract_year(s: str) -> int | None:
    """Pull a 4-digit year out of a title/filename, if present."""
    m = re.search(r"\((\d{4})\)", s) or re.search(r"\b(19|20)\d{2}\b", s)
    if not m:
        return None
    try:
        return int(m.group(0).strip("()"))
    except ValueError:
        return None


def _validate_media_title(raw: str) -> str:
    """Return a filesystem-safe movie/episode stem for Windows and Linux."""
    title = raw.strip()
    if not title or title in {".", ".."}:
        raise ValueError("title cannot be empty")
    if len(title) > 180:
        raise ValueError("title must be 180 characters or fewer")
    if any(ord(char) < 32 or char in '<>:"/\\|?*' for char in title):
        raise ValueError("title contains an invalid filename character")
    if title.endswith((".", " ")):
        raise ValueError("title cannot end with a dot or space")
    reserved = {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{index}" for index in range(1, 10)),
        *(f"LPT{index}" for index in range(1, 10)),
    }
    if title.split(".", 1)[0].upper() in reserved:
        raise ValueError("title is reserved by Windows")
    return title


def _clean_title(s: str) -> str:
    """Human title without the file extension, ``(year)`` or release cruft."""
    s = re.sub(r"\.[a-z0-9]{2,4}$", "", s, flags=re.I)  # extension
    s = re.sub(r"\s*\(\d{4}\)\s*", " ", s)  # (2016)
    s = re.sub(r"\s*\((?:unknown)\)\s*", " ", s, flags=re.I)
    return s.strip()


def _job_priority(job: dict) -> tuple[int, float]:
    """Rank jobs of the same title so the most relevant one wins.

    Active (running/queued) beats any finished attempt; among finished attempts
    the most recent one wins — so a fresh *failed* re-run is shown as Failed
    rather than being masked by an older successful run.
    """
    active = 1 if (job.get("pending") or job.get("status") == "running") else 0
    return (active, float(job.get("started_at") or 0))


class MovieQueueRequest(BaseModel):
    title: str
    german: str | None = None
    url: str | None = None
    site: str = "filmpalast"
    year: int | None = None


class CustomEpisodeRequest(BaseModel):
    episode: int
    url: str
    title: str | None = None


class ShowQueueRequest(BaseModel):
    show: str
    season: int
    episodes: list[int] | None = None
    site: str | None = None
    custom_episodes: list[CustomEpisodeRequest] | None = None


class DirectDownloadRequest(BaseModel):
    # A row of a recent Torrents search (web/direct.py keeps its links).
    id: str
    kind: str
    # A library root, or "by-language": each file by its audio into the German or
    # English folder (the followed show's, else the first of each).
    root: str
    title: str
    year: int | None = None
    season: int | None = None
    follow: int | None = None
    episodes: list[str] | None = None
    names: list[str] = []


class FollowRequest(BaseModel):
    tmdb_id: int
    quality: str = "1080p"
    root_german: str
    root_english: str


class LibraryMatchRequest(BaseModel):
    kind: str
    key: str
    # None goes back to the automatic match.
    tmdb_id: int | None = None
    name: str | None = None
    year: int | None = None
    poster_url: str | None = None
    status: str | None = None


class AnimeDownloadRequest(BaseModel):
    release_title: str
    torrent_url: str
    detail_url: str
    magnet_uri: str
    info_hash: str
    anilist_id: int
    kind: str
    # The AniList episode, when the release is one; a batch numbers each file by its name.
    episode: int | None = None
    # Straight into the library, as the automation's downloads go: a show
    # from the Anime search page or a missing episode picked in the drawer.
    # A movie from the search page stages, for the movies' Transfer.
    publish: bool = False
    # Where it was found: "nyaa", "nekobt" -- by its magnet alone, no .torrent link --, or
    # "animez" -- by its .torrent alone (a private tracker: no magnet).
    source: str = "nyaa"
    # Where an anime film goes, said by hand: "anime" or "movie" (else ``anilist.film_home`` decides).
    film_home: str | None = None


class FilmHomeRequest(BaseModel):
    # As AnimeDownloadRequest.film_home.
    film_home: str | None = None


class TorrentUploadRequest(BaseModel):
    # The .torrent's bytes, base64: a JSON body needs no multipart parser.
    data: str
    name: str = ""


class QueuePriorityRequest(BaseModel):
    position: int


class SourceRetryRequest(BaseModel):
    url: str


class DelayRequest(BaseModel):
    path: str
    delay_ms: int
    # Optional drift correction: time-stretch the German track by this factor
    # (atempo, pitch-preserving) before applying the constant delay. 1.0 / None
    # means "no stretch" (constant-delay repack only).
    atempo: float | None = None
    track_index: int | None = None


class ApproveRequest(BaseModel):
    path: str
    delay_ms: int | None = None
    atempo: float | None = None
    track_index: int | None = None


class TorrentCandidateRequest(BaseModel):
    id: str | None = None
    title: str
    indexer: str = ""
    indexer_id: int | None = None
    download_url: str
    info_url: str | None = None
    magnet_uri: str | None = None
    info_hash: str | None = None
    size_bytes: int = 0
    seeders: int = 0
    leechers: int = 0
    publish_date: str | None = None
    runtime_seconds: float | None = None
    eligible: bool = False


class ReplaceTorrentRequest(BaseModel):
    path: str
    query: str
    target_runtime_seconds: float | None = None
    candidate: TorrentCandidateRequest | None = None
    magnet_uri: str | None = None
    kind: str = "movie"
    series_title: str | None = None
    season: int | None = None
    episode: int | None = None


class PathRequest(BaseModel):
    path: str


class PathsRequest(BaseModel):
    paths: list[str]


class TorrentChoiceRequest(BaseModel):
    candidate_id: str | None = None
    candidate: TorrentCandidateRequest | None = None
    magnet_uri: str | None = None
    title: str | None = None


class LibraryMoveRequest(BaseModel):
    source: str
    target_root: str


class ServerDirRequest(BaseModel):
    kind: str  # "movie" | "show"
    path: str = ""


class ServerRenameRequest(BaseModel):
    kind: str
    path: str
    title: str


class SettingRequest(BaseModel):
    key: str
    value: Any


# Settings keys the web UI is allowed to edit (safe subset).
SAFE_SETTING_KEYS: set[str] = {
    "notifications.webhook_url",
    "notifications.on_success",
    "notifications.on_failure",
    "output.directory",
    "output.skip_existing",
    "transfer.root",
    "transfer.movies_dir",
    "transfer.shows_dir",
    "transfer.anime_shows_dir",
    "anime.enabled",
    "anime.rss_url",
    "anime.poll_interval_seconds",
    "anime.settle_minutes",
    "anime.min_free_space_gib",
    "anime.max_enqueues_per_cycle",
    "anime.max_concurrent_transfers",
    "anime.max_hevc_upgrades_per_cycle",
    "anime.backfill_enabled",
    "anime.backfill_request_delay_seconds",
    "anime.erai_feed_token",
    "anime.erai_username",
    "anime.erai_password",
    "anime.animez_username",
    "anime.animez_password",
    "anime.animez_pid",
    "avistaz.username",
    "avistaz.password",
    "avistaz.pid",
    "anime.german_avc_fallback",
    "anime.auto_download_new",
    "anime.thumbs_enabled",
    "anime.thumb_mode",
    "anime.thumb_percent",
    "anime.thumb_time_seconds",
    "anime.thumb_width",
    "anime.artwork_tmdb",
    "anime.publishers",
    "anime.nekobt_languages",
    "manga.enabled",
    "manga.library_dir",
    "manga.novels_dir",
    "manga.novels",
    "manga.poll_interval_seconds",
    "manga.search_interval_days",
    "manga.searches_per_pass",
    "manga.request_delay_seconds",
    "manga.qbittorrent_category",
    "manga.min_free_space_gib",
    "manga.openpanel_url",
    "manga.openpanel_username",
    "manga.openpanel_password",
    "metadata.tmdb_api_key",
    "scraper.interactive_pick",
    "selector.german_release_first",
    "selector.max_size_gib",
    "selector.min_seeders",
    "selector.min_size_gib",
    "selector.preferred_resolutions",
    "web.port",
    "web.host",
    # The roots the Movies & Shows library scans. Editable because they are
    # per-machine and the defaults describe somebody else's disks.
    "web.server_movie_dirs",
    "web.server_show_dirs",
    "web.server_anime_dirs",
    "web.max_concurrent_jobs",
    "web.transcode_fallback",
}


_DIRECTORY_LIST_KEYS = {
    "web.server_movie_dirs",
    "web.server_show_dirs",
    "web.server_anime_dirs",
}

def _queue_progress(row: dict) -> float:
    """What the progress column is showing, so sorting matches the eye."""
    if row.get("phase") == "transferring" and row.get("transfer_percent") is not None:
        return float(row.get("transfer_percent") or 0.0)
    return float(row.get("overall_percent") or 0.0)


_QUEUE_SORTERS = {
    "title": lambda row: str(row.get("title") or "").casefold(),
    "status": lambda row: str(row.get("phase") or row.get("status") or ""),
    "progress": _queue_progress,
    "updated": lambda row: float(row.get("updated_at") or row.get("started_at") or 0.0),
}

_SERVER_DIR_KEYS = {
    "movie": "web.server_movie_dirs",
    "show": "web.server_show_dirs",
    "anime": "web.server_anime_dirs",
}


def _validate_setting_value(key: str, value: Any) -> Any:
    """Coerce and validate a web setting before it reaches config.toml."""
    if key in _DIRECTORY_LIST_KEYS:
        # Accepted as a list or as one per line, which is how a textarea in
        # the browser hands back several paths.
        if isinstance(value, str):
            value = [line.strip() for line in value.replace(",", "\n").splitlines()]
        if not isinstance(value, list):
            raise ValueError("expected one directory per line")
        paths = [str(item).strip() for item in value if str(item).strip()]
        if not paths:
            raise ValueError("at least one directory is required")
        return paths

    if key == "anime.erai_feed_token":
        # Pasted as the whole feed link from the show page, or just the token.
        raw = str(value or "").strip()
        found = re.search(r"token=([0-9A-Za-z]+)", raw)
        token = found[1] if found else raw
        if token and not re.fullmatch(r"[0-9A-Za-z]{16,128}", token):
            raise ValueError("paste a feed link from erai-raws.info, or the token= part of one")
        return token
    if key == "anime.erai_username":
        return str(value or "").strip()
    if key == "anime.publishers":
        # A list, or one per line (a textarea) / comma separated.
        if isinstance(value, str):
            value = value.replace(",", "\n").splitlines()
        if not isinstance(value, list):
            raise ValueError("expected one publisher per line")
        return list(dict.fromkeys(str(item).strip() for item in value if str(item).strip()))
    if key == "anime.nekobt_languages":
        from bankai.web.nekobt import valid_language

        if isinstance(value, str):
            value = value.replace(",", "\n").splitlines()
        if not isinstance(value, list):
            raise ValueError("expected one language code per line")
        codes = list(dict.fromkeys(str(item).strip().casefold() for item in value if str(item).strip()))
        wrong = [code for code in codes if not valid_language(code)]
        if wrong:
            raise ValueError("not a language code as nekobt writes them (de, en, ja, pt-br, es-419): " + ", ".join(wrong))
        return codes
    if key.startswith("anime."):
        field = key.removeprefix("anime.")
        data = get_settings().anime.model_dump()
        data[field] = value
        try:
            validated = AnimeAutomationSettings.model_validate(data)
        except ValidationError as exc:
            message = (
                exc.errors()[0].get("msg", "invalid value") if exc.errors() else "invalid value"
            )
            raise ValueError(str(message)) from exc
        return getattr(validated, field)
    if key.startswith("manga."):
        field = key.removeprefix("manga.")
        data = get_settings().manga.model_dump()
        data[field] = value
        try:
            validated = MangaSettings.model_validate(data)
        except ValidationError as exc:
            message = exc.errors()[0].get("msg", "invalid value") if exc.errors() else "invalid value"
            raise ValueError(str(message)) from exc
        result = getattr(validated, field)
        return str(result) if isinstance(result, Path) else result
    if not key.startswith("selector."):
        return value

    field = key.removeprefix("selector.")
    data = get_settings().selector.model_dump()
    if field == "preferred_resolutions":
        if not isinstance(value, list) or not value:
            raise ValueError("preferred quality must be 1080p or 2160p")
        preferred = str(value[0]).lower()
        if preferred not in {"1080p", "2160p"}:
            raise ValueError("preferred quality must be 1080p or 2160p")
        other = "1080p" if preferred == "2160p" else "2160p"
        value = [preferred, other]
    data[field] = value
    try:
        validated = SelectorSettings.model_validate(data)
    except ValidationError as exc:
        message = exc.errors()[0].get("msg", "invalid value") if exc.errors() else "invalid value"
        raise ValueError(str(message)) from exc
    return getattr(validated, field)


def _is_secret_key(key: str) -> bool:
    # A PID is the AvistaZ network's passkey: whoever has it downloads as the user.
    return key.endswith("pid") or any(part in key.casefold() for part in ("password", "api_key", "pin", "webhook", "token"))


def _review_transfer_kind(path: Path, state: review_mod.ReviewState) -> str:
    """Route direct Nyaa shows to the dedicated anime library."""

    is_show = any(part.casefold() in {"shows", "series"} for part in path.parts)
    if not is_show:
        return "movie"
    if anime_mod.is_nyaa_url(state.torrent_source_url or ""):
        return "anime"
    return "show"


def create_app() -> Any:
    from contextlib import asynccontextmanager

    from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import (
        FileResponse,
        HTMLResponse,
        Response,
        StreamingResponse,
    )
    from fastapi.staticfiles import StaticFiles

    @asynccontextmanager
    async def _lifespan(_app: Any):
        # Sync endpoints (media probing/transcoding, library scans) run in the
        # anyio threadpool. Give it headroom so a burst of review clips or many
        # open tabs can't starve lightweight endpoints like /api/health.
        migration_task: asyncio.Task | None = None
        erai_task: asyncio.Task | None = None
        queue_task: asyncio.Task | None = None
        snapshot_task: asyncio.Task | None = None
        # asyncio.to_thread's pool: Python's default is cores + 4 (10 here), and the passes that read
        # for minutes (episode check, library walk, track inventory) held them while requests and
        # snapshot builds queued behind -- builds with no network of their own took 76-86 s (Nov 2026).
        from concurrent.futures import ThreadPoolExecutor

        from bankai.web import stopping as stopping_mod

        stopping_mod.reset()
        from bankai.web import loop_watch

        loop_watch.start()
        from bankai.web import library_moves

        # A move cut off by the last stop left a hidden copy; it goes, the original stays.
        with suppress(Exception):
            await asyncio.to_thread(library_moves.recover)
        executor = ThreadPoolExecutor(max_workers=48, thread_name_prefix="bankai")
        asyncio.get_running_loop().set_default_executor(executor)
        try:
            import anyio.to_thread

            anyio.to_thread.current_default_thread_limiter().total_tokens = 96
            migration_task = asyncio.create_task(
                anyio.to_thread.run_sync(_backfill_review_metadata)
            )
            # Downloads queued by hand that earlier starts turned into release
            # records nothing starts go back into the job queue.
            with suppress(Exception):
                returned = erai_mod.return_adopted_downloads()
                if returned.get("found"):
                    log.info("Returned %(returned)d of %(found)d downloads to the job queue", returned)
            with suppress(Exception):
                stale = erai_mod.reconcile_stale_holds()
                if stale.get("reopened") or stale.get("filtered"):
                    log.info(
                        "Cleared stale review holds: %(reopened)d re-opened, "
                        "%(filtered)d dropped as non-HEVC",
                        stale,
                    )
            erai_task = asyncio.create_task(erai_mod.scheduler())
            queue_task = asyncio.create_task(webjobs.scheduler())
            if os.environ.get("BANKAI_WARM_SNAPSHOTS", "1") != "0":
                registry = _app.state.snapshots

                async def keep_ready() -> None:
                    await registry.warm()
                    await registry.refresher()

                snapshot_task = asyncio.create_task(keep_ready())
        except Exception:
            pass
        try:
            yield
        finally:
            from bankai.web import availability as availability_mod
            from bankai.web import stopping

            # First: the passes in worker threads end at their next file, so the process can exit.
            stopping.stop()

            if migration_task is not None:
                with suppress(Exception):
                    await migration_task
            await availability_mod.shutdown()
            if snapshot_task is not None:
                snapshot_task.cancel()
                with suppress(asyncio.CancelledError):
                    await snapshot_task
            await erai_mod.shutdown()
            if queue_task is not None:
                queue_task.cancel()
                with suppress(asyncio.CancelledError):
                    await queue_task
            if erai_task is not None:
                erai_task.cancel()
                with suppress(asyncio.CancelledError):
                    await erai_task
            # Work not started yet is dropped; what runs finishes on its own.
            executor.shutdown(wait=False, cancel_futures=True)
            from bankai.web import server as server_mod

            if server_mod.exit_after_shutdown:
                server_mod._exit_soon()

    app = FastAPI(
        title="bankai",
        version=__version__,
        docs_url="/api/docs",
        openapi_url="/api/openapi.json",
        lifespan=_lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    from bankai.web import compression as compression_mod
    from bankai.web import snapshots as snapshots_mod

    # Each tab's answer, kept ready; see bankai.web.snapshots.
    snaps = snapshots_mod.Registry()
    app.state.snapshots = snaps
    app.add_middleware(snapshots_mod.InvalidateOnWrite, registry=snaps)
    app.add_middleware(compression_mod.GzipJson)

    # Queue/library membership is used by both catalogue pages.  Computing it
    # used to parse every historical job log for every Search/Discover request.
    # Keep a short-lived immutable snapshot instead; queue rows themselves
    # continue to update at their normal cadence.
    catalog_cache: dict[str, tuple[float, tuple[set[str], set[str], set[str]]]] = {}
    catalog_cache_lock = threading.Lock()

    # ------------------------------------------------------------------
    # Path safety
    # ------------------------------------------------------------------
    def _library_root() -> Path:
        return Path(get_settings().output.directory).resolve()

    def _safe_path(raw: str) -> Path:
        p = _safe_library_output(raw)
        if not p.exists():
            raise HTTPException(status_code=404, detail="file not found")
        return p

    def _safe_library_output(raw: str) -> Path:
        p = Path(raw).resolve()
        root = _library_root()
        try:
            p.relative_to(root)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail="path outside library") from exc
        return p

    # ------------------------------------------------------------------
    # The UI's own settings, shared between devices (see ui_prefs)
    # ------------------------------------------------------------------
    @app.get("/api/ui/prefs")
    async def ui_prefs_all() -> dict:
        from bankai.web import ui_prefs

        return {"prefs": await asyncio.to_thread(ui_prefs.load)}

    @app.put("/api/ui/prefs/{key}")
    async def ui_prefs_put(key: str, req: dict) -> dict:
        """Keep one setting: ``{"value": ...}``; a null value forgets it."""
        from bankai.web import ui_prefs

        try:
            await asyncio.to_thread(ui_prefs.save, key, req.get("value"))
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"ok": True}

    # ------------------------------------------------------------------
    # Health / meta
    # ------------------------------------------------------------------
    @app.get("/api/health")
    def health() -> dict:
        s = get_settings()
        return {
            "status": "ok",
            "version": __version__,
            "library": str(s.output.directory),
            "ffprobe": media_mod.ffprobe_bin() is not None,
            "ffmpeg": media_mod.ffmpeg_bin() is not None,
            "mkvmerge": media_mod.mkvmerge_bin() is not None,
            "tmdb_configured": discover_mod.is_configured(),
        }

    # ------------------------------------------------------------------
    # Discover
    # ------------------------------------------------------------------
    def _server_have(kind: str) -> set[str]:
        """Normalised names already present on the server library (both the
        German-dub target and, if configured, other server dirs)."""
        have: set[str] = set()
        try:
            for t in media_mod.scan_server(kind):
                have.update(_title_membership_keys(t.name))
        except Exception:
            pass
        return have

    def _active_titles() -> set[str]:
        """Normalised titles currently in the queue (running/queued/done) so
        Discover doesn't re-offer something you're already downloading."""
        names: set[str] = set()
        try:
            titles = webjobs.catalog_titles()
            # Keep compatibility with empty/test registries whose display
            # snapshot may be supplied independently.
            if not titles:
                titles = {j.get("title", "") for j in webjobs.snapshot()}
            for title in titles:
                names.update(_title_membership_keys(title))
        except Exception:
            pass
        return names

    def _catalog_membership(kind: str) -> tuple[set[str], set[str], set[str]]:
        """Return ``(server, active, staged)`` title sets with a short TTL."""

        now = time.monotonic()
        with catalog_cache_lock:
            cached = catalog_cache.get(kind)
            if cached and now - cached[0] < 3.0:
                return tuple(set(values) for values in cached[1])  # type: ignore[return-value]
        have = _server_have(kind)
        active = _active_titles()
        staged: set[str] = set()
        try:
            for entry in media_mod.scan_library():
                if kind == "movie" and entry.kind == "movie":
                    staged.update(_title_membership_keys(entry.name))
                elif kind == "show" and entry.kind == "episode":
                    staged.update(_title_membership_keys(entry.series or entry.name))
        except Exception:
            pass
        value = (have, active, staged)
        with catalog_cache_lock:
            catalog_cache[kind] = (now, tuple(set(values) for values in value))
        return value

    def _added_titles(kind: str) -> set[str]:
        """Normalised titles already queued, staged, or on the media server."""
        have, active, staged = _catalog_membership(kind)
        return have | active | staged

    def _library_titles(kind: str) -> set[str]:
        """Normalised titles staged in bankai's local review library."""
        have, _active, staged = _catalog_membership(kind)
        return have | staged

    def _filmpalast_library_keys(title: str, kind: str) -> set[str]:
        """Membership aliases for a Filmpalast movie or episode title."""
        keys = _title_membership_keys(title)
        if kind.strip().casefold() != "movie":
            series = re.split(
                r"\b(?:s\d{1,2}\s*e\d{1,3}|staffel\s*\d+|season\s*\d+)\b",
                title,
                maxsplit=1,
                flags=re.IGNORECASE,
            )[0].strip(" ._:-")
            if series:
                keys.update(_title_membership_keys(series))
        return keys

    def _mark_filmpalast_library(items: list[dict]) -> list[dict]:
        """Return source results annotated against staged/server media."""
        library = {
            "movie": _library_titles("movie"),
            "show": _library_titles("show"),
        }
        marked: list[dict] = []
        for item in items:
            kind = str(item.get("kind") or "movie")
            membership = library["movie" if kind == "movie" else "show"]
            keys = _filmpalast_library_keys(str(item.get("title") or ""), kind)
            marked.append({**item, "in_library": bool(keys & membership)})
        return marked

    def _filter_discover(items: list, kind: str, membership=None) -> list:
        """Hide upcoming (not-yet-released) titles, anything already on the
        server, and anything already in the queue, so Discover only shows
        things worth downloading now."""
        have, active, _staged = membership or _catalog_membership(kind)
        out = []
        for it in items:
            if not discover_mod.is_released(it):
                continue
            nt = _norm_title(it.name)
            if nt and (nt in have or nt in active):
                continue
            out.append(it)
        return out

    def _apply_availability(items: list, kind: str) -> list[dict]:
        """Drop titles confirmed to have no working filmpalast mirror, backfill
        from deeper in the pool, schedule background checks for every unchecked
        pool item, and mark survivors with availability for the UI checkmark."""
        if kind != "movie":
            return [discover_mod.to_dict(i) for i in items]
        from bankai.web import availability as avail

        out: list[dict] = []
        for it in items:
            st = avail.get_status(it.name, year=it.year)
            # Schedule a check for anything unresolved -- including items beyond
            # the first `cap` so they're ready to backfill on the next refresh.
            if st is None or st["status"] == "unknown":
                avail.schedule(it.name, year=it.year)
            if st and st["status"] == "unavailable":
                continue  # hide it; a later pool item takes the slot
            d = discover_mod.to_dict(it)
            d["available"] = bool(st and st["status"] == "available")
            d["checked"] = bool(st and st["status"] in ("available", "unavailable"))
            if st and st.get("url"):
                d["filmpalast_url"] = st["url"]
            out.append(d)
        return out

    async def _discover_visible_page(
        kind: str,
        *,
        page: int,
        page_size: int,
        membership: tuple[set[str], set[str], set[str]],
    ) -> tuple[list[dict], int | None, bool]:
        """Paginate the entries that survive membership and mirror checks."""
        logical_start = page * page_size
        logical_target = logical_start + page_size + 1
        raw_page = 0
        visible: list[dict] = []
        seen: set[tuple] = set()
        provider_total: int | None = None
        provider_has_next = True
        while len(visible) < logical_target and provider_has_next:
            result = await discover_mod.browse_page(kind, page=raw_page, page_size=100)
            if provider_total is None:
                provider_total = result.total
            filtered = _filter_discover(result.items, kind, membership)
            for item in _apply_availability(filtered, kind):
                identity = (
                    item.get("tmdb_id"),
                    _norm_title(str(item.get("name") or "")),
                    item.get("year"),
                )
                if identity in seen:
                    continue
                seen.add(identity)
                visible.append(item)
            provider_has_next = result.has_next
            raw_page += 1

        items = visible[logical_start : logical_start + page_size]
        has_next = len(visible) > logical_start + page_size or provider_has_next
        return items, provider_total, has_next

    @app.get("/api/discover/trending")
    async def discover_trending(
        kind: str = Query("movie"),
        page: int = Query(0, ge=0),
        page_size: int = Query(50, ge=10, le=100),
    ) -> dict:
        k = "movie" if kind == "movie" else "show"
        import anyio.to_thread

        membership = await anyio.to_thread.run_sync(_catalog_membership, k)
        items, total, has_next = await _discover_visible_page(
            k,
            page=page,
            page_size=page_size,
            membership=membership,
        )
        return {
            "configured": discover_mod.is_configured(),
            "items": items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_next": has_next,
        }

    @app.get("/api/discover/search")
    async def discover_search(
        q: str = Query(...),
        kind: str = Query("movie"),
        search_by: str = Query("title", alias="by"),
        page: int = Query(0, ge=0),
        page_size: int = Query(50, ge=10, le=100),
    ) -> dict:
        # "all": films and shows together, as TMDB ranks them (title search only).
        k = kind if kind in {"movie", "all"} else "show"
        mode = search_by.strip().casefold()
        if mode not in {"title", "person", "studio"}:
            raise HTTPException(status_code=400, detail="by must be title, person, or studio")
        if k != "movie" and mode != "title":
            raise HTTPException(
                status_code=400, detail="person and studio search are only available for movies"
            )
        paged = await discover_mod.search_page(
            q, kind=k, page=page, page_size=page_size, search_by=mode
        )
        # An explicit search should surface everything that matches. We only
        # hide clearly-unreleased titles; the discover mirror/on-server/queued
        # filters would otherwise hide exactly what the user searched for.
        items = [i for i in paged.items if discover_mod.is_released(i)]
        import anyio.to_thread

        # Each result against its own library: a film's against the films, a show's the shows.
        membership = {}
        for each in ({"movie", "show"} if k == "all" else {k}):
            have, active, staged = await anyio.to_thread.run_sync(_catalog_membership, each)
            membership[each] = (have | active | staged, have | staged)
        results: list[dict] = []
        for item in items:
            result = discover_mod.to_dict(item)
            key = _norm_title(item.name)
            added, in_library = membership.get(item.kind, (set(), set()))
            result["added"] = bool(key and key in added)
            result["in_library"] = bool(key and key in in_library)
            results.append(result)
        return {
            "configured": discover_mod.is_configured(),
            "items": results,
            "page": paged.page,
            "page_size": paged.page_size,
            "total": paged.total,
            "has_next": paged.has_next,
        }

    @app.get("/api/discover/people/suggest")
    async def discover_people_suggest(
        q: str = Query(..., min_length=2),
        limit: int = Query(8, ge=1, le=15),
    ) -> dict:
        suggestions = await discover_mod.person_suggestions(q, limit=limit)
        return {
            "configured": discover_mod.is_configured(),
            "items": [
                {"name": suggestion.name, "tmdb_id": suggestion.tmdb_id}
                for suggestion in suggestions
            ],
        }

    @app.get("/api/discover/poster")
    async def discover_poster(url: str = Query(...)) -> Response:
        import httpx

        if not url.startswith("https://") and not url.startswith("http://"):
            raise HTTPException(status_code=400, detail="invalid url")
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                r = await client.get(url)
                r.raise_for_status()
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail="poster fetch failed") from exc
        return Response(
            content=r.content,
            media_type=r.headers.get("content-type", "image/jpeg"),
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/api/discover/german")
    async def discover_german(id: int = Query(...), kind: str = Query("movie")) -> dict:
        k = "movie" if kind == "movie" else "show"
        details = await discover_mod.title_details(id, kind=k)
        return {
            "tmdb_id": id,
            "kind": k,
            "english": details.english,
            "german": details.german,
            "year": details.worldwide_year,
            "release_date": details.worldwide_release_date,
        }

    # ------------------------------------------------------------------
    # Search (stream sources)
    # ------------------------------------------------------------------
    @app.get("/api/search")
    async def search_sources(
        q: str = Query(...),
        kind: str = Query("movie"),
        site: str | None = Query(None),
        limit: int = Query(15, ge=1, le=50),
    ) -> dict:
        from bankai.backend import search_stream_sources

        normalized_kind = kind.strip().casefold()
        if normalized_kind not in {"all", "movie", "episode", "show"}:
            raise HTTPException(
                status_code=400,
                detail="kind must be all, movie, episode, or show",
            )
        media_kind = (
            None
            if normalized_kind == "all"
            else MediaKind.MOVIE
            if normalized_kind == "movie"
            else MediaKind.EPISODE
        )
        results = await search_stream_sources(q, site=site, limit=limit, kind=media_kind)
        filmpalast_results = [result for result in results if result.site == "filmpalast"]
        if filmpalast_results:
            from bankai.scraper.backends.filmpalast import FilmpalastBackend

            backend = FilmpalastBackend()
            try:
                enriched = await backend.enrich_search_results(filmpalast_results)
            finally:
                await backend.aclose()
            by_url = {result.url: result for result in enriched}
            results = [by_url.get(result.url, result) for result in results]
        source_items = [
            {
                "site": r.site,
                "title": r.title,
                "year": r.year,
                "kind": str(r.kind),
                "url": r.url,
                "release_name": r.release_name,
                "poster_url": r.poster_url,
                "runtime_minutes": int(r.raw["runtime_minutes"])
                if r.raw.get("runtime_minutes", "").isdigit()
                else None,
            }
            for r in results
        ]
        import anyio.to_thread

        marked_items = await anyio.to_thread.run_sync(_mark_filmpalast_library, source_items)
        return {"results": marked_items}

    @app.get("/api/filmpalast/detail")
    async def filmpalast_detail(url: str = Query(...)) -> dict:
        try:
            site = _stream_site_from_url(url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if site != "filmpalast":
            raise HTTPException(status_code=422, detail="a Filmpalast title URL is required")

        from bankai.scraper.backends.filmpalast import FilmpalastBackend, is_supported_hoster

        backend = FilmpalastBackend()
        try:
            details = await backend.title_details(url)
        except Exception as exc:
            log.warning("Filmpalast detail fetch failed: %s", exc)
            raise HTTPException(
                status_code=502,
                detail="The Filmpalast title details could not be loaded. Please try again.",
            ) from exc
        finally:
            await backend.aclose()

        return {
            "title": details.title,
            "url": details.url,
            "kind": str(details.kind),
            "year": details.year,
            "poster_url": details.poster_url,
            "release_name": details.release_name,
            "runtime_minutes": details.runtime_minutes,
            "mirrors": [
                {
                    "url": mirror.url,
                    "host": (urlparse(mirror.url).hostname or mirror.url).removeprefix("www."),
                    "hint": mirror.hint,
                    "supported": is_supported_hoster(mirror.url),
                }
                for mirror in details.mirrors
            ],
            "episodes": [
                {
                    "season": episode.season,
                    "episode": episode.episode,
                    "title": episode.title or None,
                    "url": episode.url,
                }
                for episode in details.episodes
            ],
        }

    @app.get("/api/releases/recent")
    async def recent_releases(
        page: int = Query(0, ge=0),
        feed: str = Query("new"),
    ) -> dict:
        """Return three Filmpalast listing pages as one Bankai page."""
        normalized_feed = feed.strip().casefold()
        if normalized_feed not in {"new", "movies", "shows", "top"}:
            raise HTTPException(status_code=400, detail="feed must be new, movies, shows, or top")
        cache_key = (normalized_feed, page)
        cached = _RECENT_RELEASE_CACHE.get(cache_key)
        if cached is not None and time.monotonic() - cached[0] < 300:
            import anyio.to_thread

            payload = cached[1]
            marked_items = await anyio.to_thread.run_sync(
                _mark_filmpalast_library, payload["items"]
            )
            return {**payload, "items": marked_items}

        from bankai.scraper.backends.filmpalast import FilmpalastBackend

        backend = FilmpalastBackend()
        try:
            results, has_next, source_start, source_end = await backend.recent(
                page, feed=normalized_feed
            )
        except Exception as exc:
            log.warning("Filmpalast recent-release fetch failed: %s", exc)
            raise HTTPException(
                status_code=502,
                detail="Filmpalast's recent releases could not be loaded. Please try again.",
            ) from exc
        finally:
            await backend.aclose()

        payload = {
            "items": [
                {
                    "site": result.site,
                    "title": result.title,
                    "url": result.url,
                    "kind": str(result.kind),
                    "year": result.year,
                    "poster_url": result.poster_url,
                    "release_name": result.release_name,
                    "runtime_minutes": int(result.raw["runtime_minutes"])
                    if result.raw.get("runtime_minutes", "").isdigit()
                    else None,
                }
                for result in results
            ],
            "page": page,
            "feed": normalized_feed,
            "source_page_start": source_start,
            "source_page_end": source_end,
            "has_next": has_next,
        }
        _RECENT_RELEASE_CACHE[cache_key] = (time.monotonic(), payload)
        import anyio.to_thread

        marked_items = await anyio.to_thread.run_sync(_mark_filmpalast_library, payload["items"])
        return {**payload, "items": marked_items}

    @app.get("/api/torrents/search")
    async def torrent_search(
        q: str = Query(...),
        runtime_seconds: float | None = Query(None, gt=0),
        kind: str = Query("movie"),
        series_title: str | None = Query(None),
        season: int | None = Query(None, ge=1),
        episode: int | None = Query(None, ge=1),
        min_seeders: int | None = Query(None, ge=0),
        max_seeders: int | None = Query(None, ge=0),
        min_size_gib: float | None = Query(None, ge=0),
        max_size_gib: float | None = Query(None, gt=0),
    ) -> dict:
        """Candidates for the review replacement picker."""
        from bankai.torrent.actions import candidate_id, candidate_to_dict
        from bankai.torrent.prowlarr import ProwlarrClient
        from bankai.torrent.selector import TorrentSelector
        from bankai.torrent.worker import _CAT_MOVIES, _CAT_TV, episode_search_queries

        if kind not in {"movie", "episode"}:
            raise HTTPException(status_code=422, detail="kind must be movie or episode")
        if max_seeders is not None and min_seeders is not None and max_seeders < min_seeders:
            raise HTTPException(status_code=422, detail="maximum seeders cannot be below minimum")
        base_policy = get_settings().selector
        policy_data = base_policy.model_dump()
        if min_seeders is not None:
            policy_data["min_seeders"] = min_seeders
        if min_size_gib is not None:
            policy_data["min_size_gib"] = min_size_gib
        if max_size_gib is not None:
            policy_data["max_size_gib"] = max_size_gib
        try:
            policy = SelectorSettings.model_validate(policy_data)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc.errors()[0]["msg"])) from exc

        payload = {
            "query": q,
            "kind": kind,
            "series_title": series_title,
            "season": season,
            "episode": episode,
        }

        queries = episode_search_queries(payload) if kind == "episode" else [q]
        categories = _CAT_TV if kind == "episode" else _CAT_MOVIES

        client = ProwlarrClient()
        try:
            by_id = {}
            relevant = []
            for search_query in queries:
                candidates = await client.search(search_query, categories=categories)
                for candidate in TorrentSelector(policy).relevant(candidates, query=search_query):
                    ident = candidate_id(candidate)
                    if ident not in by_id:
                        by_id[ident] = candidate
                        relevant.append(candidate)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Prowlarr search failed: {exc}") from exc
        finally:
            await client.aclose()
        selector = TorrentSelector(policy)
        policy_candidates = [
            candidate
            for candidate in relevant
            if max_seeders is None or candidate.seeders <= max_seeders
        ]
        ranked = selector.rank(
            policy_candidates,
            query=None,
            target_runtime_seconds=runtime_seconds,
        )
        eligible = {candidate_id(item.candidate) for item in ranked}
        order = {candidate_id(item.candidate): index for index, item in enumerate(ranked)}
        relevant.sort(
            key=lambda item: (
                candidate_id(item) not in eligible,
                order.get(candidate_id(item), 10_000),
                -item.seeders,
            )
        )
        return {
            "query": q,
            "target_runtime_seconds": runtime_seconds,
            "policy": {
                "min_seeders": policy.min_seeders,
                "max_seeders": max_seeders,
                "min_size_gib": policy.min_size_gib,
                "max_size_gib": policy.max_size_gib,
            },
            "candidates": [
                candidate_to_dict(item, eligible=candidate_id(item) in eligible)
                for item in relevant
            ],
        }

    # ------------------------------------------------------------------
    # Movies & Shows -> Torrents: a release downloaded and filed as it is
    # ------------------------------------------------------------------
    @app.get("/api/direct/search")
    async def direct_search(
        q: str = Query(..., min_length=1),
        kind: str = Query("movie"),
        quality: str = Query("all"),
        title_filters: str | None = Query(None),
        exclude_filters: str | None = Query(None),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        from bankai.web import direct

        if kind not in direct.CATEGORIES:
            raise HTTPException(status_code=422, detail="kind must be movie or show")
        try:
            return await direct.search(
                q.strip(),
                kind=kind,
                quality=quality,
                title_filters=title_filters,
                exclude_filters=exclude_filters,
                min_seeders=min_seeders,
            )
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/direct/targets")
    def direct_targets() -> dict:
        from bankai.web import direct

        return {"targets": direct.targets()}

    @app.post("/api/direct/magnet")
    def direct_magnet(req: dict) -> dict:
        """A magnet link (or a dropped .torrent's magnet) as a release to download like a search's."""
        from bankai.web import direct

        try:
            return direct.from_magnet(str(req.get("magnet") or ""))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/direct/download")
    async def direct_download(req: DirectDownloadRequest) -> dict:
        from bankai.web import direct

        row = direct.found(req.id)
        if row is None:
            raise HTTPException(status_code=409, detail="that release is no longer known: search again")
        if req.kind not in direct.CATEGORIES:
            raise HTTPException(status_code=422, detail="kind must be movie or show")
        title = req.title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="a title is needed to name the folder")
        if req.year is not None and not 1900 <= req.year <= 2100:
            raise HTTPException(status_code=422, detail="the year is out of range")
        args = ["direct-download", "--release-title", row["title"], "--kind", req.kind, "--title", title]
        if req.root == "by-language":
            from bankai.web import mas_follow

            shown = mas_follow.get(req.follow) if req.follow else None
            roots = (shown or {}).get("roots") or await asyncio.to_thread(direct.default_roots, req.kind)
            try:
                for language in ("German", "English"):
                    if not roots.get(language):
                        raise ValueError(f"there is no folder for {language}")
                    await asyncio.to_thread(direct.target, roots[language], req.kind)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            args += ["--root-german", roots["German"], "--root-english", roots["English"]]
            label = "by language"
        else:
            try:
                target = await asyncio.to_thread(direct.target, req.root, req.kind)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            args += ["--root", target["root"]]
            label = target["label"]
        for option, value in (
            ("--download-url", row.get("download_url")),
            ("--magnet-uri", row.get("magnet_uri")),
            ("--info-hash", row.get("info_hash")),
            ("--info-url", row.get("info_url")),
            ("--year", req.year),
            ("--season", req.season),
            ("--follow", req.follow),
            ("--episodes", ",".join(req.episodes or [])),
        ):
            if value:
                args.extend([option, str(value)])
        for other in req.names:
            if other.strip() and other.strip() != title:
                args.extend(["--also-named", other.strip()])
        name = f"{title} ({req.year})" if req.year else title
        return await asyncio.to_thread(
            webjobs.enqueue,
            kind="movie" if req.kind == "movie" else "show",
            title=f"{name} · {label} · {row['title']}",
            args=args,
        )

    # -- Movies & Shows review: German-dubbed releases found by the pass (web/mas_releases.py) ----------

    @app.get("/api/mas/review")
    async def mas_review() -> dict:
        """The German releases waiting for a word: a card per TMDB title, and the unmatched ones."""
        from bankai.web import mas_releases

        return await asyncio.to_thread(mas_releases.review)

    @app.post("/api/mas/review/refresh")
    async def mas_review_refresh() -> dict:
        """Look for German releases now, not at the pass's next turn."""
        from bankai.web import mas_releases

        return await mas_releases.discover()

    @app.post("/api/mas/review/discard")
    async def mas_review_discard(req: dict) -> dict:
        """Remove releases from the review; they are not offered again."""
        from bankai.web import mas_releases

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        return {"discarded": await asyncio.to_thread(mas_releases.discard, ids)}

    @app.post("/api/mas/review/link")
    async def mas_review_link(req: dict) -> dict:
        """These releases are this TMDB title (``{ids, kind, tmdb_id, name, year, poster_url}``)."""
        from bankai.web import mas_releases

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        kind = str(req.get("kind") or "")
        if not ids or kind not in {"movie", "show"} or not str(req.get("tmdb_id") or "").isdigit():
            raise HTTPException(status_code=422, detail="ids, kind (movie or show) and tmdb_id are required")
        match = {
            "tmdb_id": int(req["tmdb_id"]), "name": str(req.get("name") or ""), "year": req.get("year"),
            "poster_url": req.get("poster_url"), "german_title": req.get("german_title"),
        }
        return {"linked": await asyncio.to_thread(mas_releases.link, ids, kind, match)}

    @app.post("/api/mas/review/{ident}/download")
    async def mas_review_download(ident: str) -> dict:
        """Download a German release into the library: each file by its own audio into the German
        folder (the English one if it turns out to have none), named as TMDB names the title."""
        from bankai.web import direct, mas_releases

        row = await asyncio.to_thread(mas_releases.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        kind = row["kind"]
        match = row.get("match") or {}
        guess = row.get("guess") or {}
        title = str(match.get("name") or guess.get("title") or "").strip()
        year = match.get("year") or guess.get("year")
        if not title:
            raise HTTPException(status_code=422, detail="link the release to a title first: its name gives none")
        roots = await asyncio.to_thread(direct.default_roots, kind)
        try:
            for language in ("German", "English"):
                if not roots.get(language):
                    raise ValueError(f"there is no {language} folder for {'films' if kind == 'movie' else 'shows'}")
                await asyncio.to_thread(direct.target, roots[language], kind)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        args = [
            "direct-download", "--release-title", row["title"], "--kind", kind, "--title", title,
            "--root-german", roots["German"], "--root-english", roots["English"],
        ]
        for option, value in (
            ("--download-url", row.get("download_url")),
            ("--magnet-uri", row.get("magnet_uri")),
            ("--info-hash", row.get("info_hash")),
            ("--info-url", row.get("info_url")),
            ("--year", year),
            ("--season", guess.get("season")),
        ):
            if value:
                args.extend([option, str(value)])
        if match.get("german_title") and match["german_title"] != title:
            args.extend(["--also-named", str(match["german_title"])])
        name = f"{title} ({year})" if year else title
        job = await asyncio.to_thread(
            webjobs.enqueue, kind="movie" if kind == "movie" else "show", title=f"{name} · German release · {row['title']}", args=args,
        )
        await asyncio.to_thread(mas_releases.mark_queued, ident, job.get("id"))
        return job

    # -- Anime German dubs: releases with German audio the anime library lacks (web/anime_german.py) -----

    from bankai.cli import bgjobs as bgjobs_mod

    async def _anime_german_payload() -> dict:
        from bankai.web import anime_german

        return await asyncio.to_thread(anime_german.review)

    # 1-2 s a build, reading the library's folders on G: (which can stall for minutes while qBittorrent
    # writes): kept built, rebuilt as the review, the file index or the track inventory change.
    snaps.add(
        "anime_german",
        _anime_german_payload,
        inputs=snapshots_mod.file_stamps(
            lambda: [bgjobs_mod.jobs_root().parent / name for name in ("anime_german.json", "anime_files.json", "track_inventory.json")]
        ),
        tags={"anime"},
        min_interval=5.0,
        max_age=300.0,
    )

    @app.get("/api/anime/german", response_model=None)
    async def anime_german_review(request: Request):
        """The German-dubbed anime releases waiting for a word: a card per AniList entry, and the unmatched ones.
        Ended downloads are settled by the scheduler every few minutes (``anime_german.settle``)."""
        return snapshots_mod.response(await snaps["anime_german"].get(), request)

    @app.post("/api/anime/german/refresh")
    async def anime_german_refresh() -> dict:
        """Look for German-dubbed anime now, not at the pass's next turn."""
        from bankai.web import anime_german

        return await anime_german.discover()

    @app.post("/api/anime/german/discard")
    async def anime_german_discard(req: dict) -> dict:
        """Remove releases from the review; they are not offered again."""
        from bankai.web import anime_german

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        return {"discarded": await asyncio.to_thread(anime_german.discard, ids)}

    @app.post("/api/anime/german/link")
    async def anime_german_link(req: dict) -> dict:
        """These releases are this AniList entry (``{ids, anilist_id}``); names like theirs follow."""
        from bankai.metadata import anilist
        from bankai.web import anime_german

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        if not ids or not str(req.get("anilist_id") or "").isdigit():
            raise HTTPException(status_code=422, detail="ids and anilist_id are required")
        if await anilist.anime(int(req["anilist_id"])) is None:
            raise HTTPException(status_code=422, detail="AniList has no such anime")
        return {"linked": await asyncio.to_thread(anime_german.link, ids, int(req["anilist_id"]))}

    async def _german_magnet(row: dict) -> tuple[str, str]:
        """A review release's magnet and info hash. AnimeZ gives a .torrent alone (fetched with the
        login's token) and an indexer a link: either is kept as an uploaded .torrent, whose plain
        magnet qBittorrent is handed the file for."""
        from bankai.torrent import uploads
        from bankai.web import avistaz

        # Whichever field holds which: Uindex gives its magnet as the download link, and Prowlarr's
        # download link as the magnet (Lycoris Recoil, Nov 2026).
        links = [str(row.get(key) or "") for key in ("magnet_uri", "torrent_url")]
        for magnet in links:
            found = re.search(r"btih:([0-9a-fA-F]{40})", magnet) if magnet.casefold().startswith("magnet:") else None
            if found:
                return magnet, found.group(1).casefold()
        url = next((link for link in links if link.casefold().startswith(("http://", "https://"))), "")
        if not url:
            raise HTTPException(status_code=422, detail="the release has neither a magnet nor a .torrent link")
        try:
            if row.get("source") == "animez":
                data = await avistaz.fetch_torrent(url)
            else:
                from bankai.processor.direct import _link

                magnet_found, data, info_hash = await _link(None, url)
                if magnet_found and info_hash:
                    return magnet_found, info_hash.casefold()
            if not data:
                raise RuntimeError("no torrent came back")
            kept = await asyncio.to_thread(uploads.save, data)
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001 -- said to the user as it is
            raise HTTPException(status_code=502, detail=f"the release's torrent could not be fetched: {exc}") from exc
        return kept["magnet"], kept["info_hash"]

    async def _german_fills(anilist_id: int, episodes: list) -> list[dict]:
        """Episodes not on disk -- (entry, episode), over a season's parts -- as the library numbers them
        (season and episode), for a Replace that fills them from the same torrent; none when the
        entry is in no show."""
        if not episodes:
            return []
        listing = await _anime_library_payload()
        key = next((show["key"] for show in listing.get("shows") or [] if anilist_id in (show.get("anilist_ids") or [])), None)
        if key is None:
            return []
        detail = await _anime_library_payload(show=key)
        wanted = {(int(aid), int(number)) for aid, number in episodes}
        return [
            {"anilist_id": row["anilist_id"], "anilist_episode": row["anilist_episode"],
             "season_number": row["season_number"], "episode": row["episode"]}
            for show in detail.get("shows") or []
            for row in show.get("episodes") or []
            if row.get("missing") and (row.get("anilist_id"), row.get("anilist_episode")) in wanted
            and row.get("season_number") is not None and row.get("episode") is not None
        ]

    @app.post("/api/anime/german/{ident}/plan")
    async def anime_german_plan(ident: str) -> dict:
        """What Replace would do with a German release, for the Replace dialog to show and confirm: its
        magnet, the library files without German it replaces, the episodes not on disk it fills."""
        from bankai.metadata import anilist
        from bankai.web import anime_german

        row = await asyncio.to_thread(anime_german.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        if not row.get("anilist_id"):
            raise HTTPException(status_code=422, detail="link the release to its anime first")
        aid = int(row["anilist_id"])
        await anime_german.fetch_seasons([row])
        held = await asyncio.to_thread(anime_german.library_german, anime_german.entries_of(row))
        plan = anime_german._plan(row, held, aid)
        magnet, _info_hash = await _german_magnet(row)
        return {
            "magnet": magnet,
            "paths": [path for part, number in plan["replaces"] for path in held[part][number]["paths"]],
            "missing": await _german_fills(aid, plan["adds"] or []) if plan["replaces"] else [],
        }

    @app.post("/api/anime/german/{ident}/queued")
    async def anime_german_queued(ident: str) -> dict:
        """The Replace dialog queued the release: it waits as queued, and the others of its anime stop
        counting its episodes."""
        from bankai.web import anime_german

        if await asyncio.to_thread(anime_german.release, ident) is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        await asyncio.to_thread(anime_german.mark_queued, ident, None)
        return {"ok": True}

    @app.post("/api/anime/german/{ident}/download")
    async def anime_german_download(ident: str, req: FilmHomeRequest | None = None) -> dict:
        """Download a German release: a Replace of the entry's episodes on disk without German (filling
        the ones not on disk from the same torrent), else a plain download of the anime."""
        from bankai.metadata import anilist
        from bankai.web import anime_german

        row = await asyncio.to_thread(anime_german.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        if not row.get("anilist_id"):
            raise HTTPException(status_code=422, detail="link the release to its anime first")
        aid = int(row["anilist_id"])
        entry = await anilist.anime(aid)
        if entry is None:
            raise HTTPException(status_code=422, detail="AniList has no such anime")
        await anime_german.fetch_seasons([row])
        held = await asyncio.to_thread(anime_german.library_german, anime_german.entries_of(row))
        plan = anime_german._plan(row, held, aid)
        magnet, info_hash = await _german_magnet(row)
        if plan.get("seasons") and not plan["replaces"]:
            # A pack of several seasons (Overlord S01-S04): each file filed as the episode it is, read from
            # the torrent's own list -- as one entry's download, every season after the first would wait in
            # Files to match.
            from bankai.web import magnet_preview

            meta = await magnet_preview.metadata(magnet, wait=45)
            if meta is None:
                raise HTTPException(status_code=503, detail="the torrent's swarm has not answered yet: try Download again in a minute")
            german_already = {tuple(pair) for pair in plan["german_already"]}
            picks = [
                pick for pick in anime_german.assignments(magnet_preview.files_of(meta), row)
                if (pick["anilist_id"], pick["anilist_episode"]) not in german_already
            ]
            if not picks:
                raise HTTPException(status_code=409, detail="none of the torrent's files could be told apart as an episode it should bring")
            try:
                result = await erai_mod.replace_from_magnet([], magnet, assignments=picks)
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            except RuntimeError as exc:
                raise HTTPException(status_code=502, detail=str(exc)) from exc
            await asyncio.to_thread(anime_german.mark_queued, ident, None)
            return {**result, "episodes": len(picks), "library": "anime"}
        if plan["replaces"]:
            paths = [path for part, number in plan["replaces"] for path in held[part][number]["paths"]]
            fills = await _german_fills(aid, plan["adds"] or [])
            try:
                result = await erai_mod.replace_from_magnet(paths, magnet, missing=fills)
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            except RuntimeError as exc:
                raise HTTPException(status_code=502, detail=str(exc)) from exc
            await asyncio.to_thread(anime_german.mark_queued, ident, None)
            return {**result, "replaces": len(plan["replaces"]), "fills": len(fills)}
        nyaa = row.get("source") == "nyaa"
        result = await _enqueue_anime_download(
            entry,
            title=row["title"],
            torrent_url=str(row.get("torrent_url") or "") if nyaa else "",
            detail_url=str(row.get("info_url") or "") if nyaa else "",
            magnet_uri=magnet,
            info_hash=info_hash,
            kind="movie" if anilist.kind(aid) == "MOVIE" else "show",
            # A pack's name read as its first episode ("01-12") is a pack.
            episode=anime_german.release_episode(row["title"], row.get("episode")),
            publish=True,
            film_home=req.film_home if req else None,
        )
        await asyncio.to_thread(anime_german.mark_queued, ident, result.get("id"))
        return result

    # Shows followed in English (web/mas_follow.py): every aired episode, German where a release has it.
    follow_tasks: set[asyncio.Task] = set()

    def _follow_soon(tmdb_id: int) -> None:
        from bankai.web import mas_follow

        async def go() -> None:
            try:
                await mas_follow.run(only=tmdb_id)
            except Exception as exc:
                log.warning("follow pass for %s failed: %s", tmdb_id, exc)

        task = asyncio.ensure_future(go())
        follow_tasks.add(task)
        task.add_done_callback(follow_tasks.discard)

    @app.get("/api/mas/follow")
    async def follow_list() -> dict:
        from bankai.web import mas_follow

        return {"shows": await mas_follow.overview()}

    @app.get("/api/mas/follow/preview")
    async def follow_preview(tmdb_id: int = Query(...), quality: str = Query("1080p")) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.preview(tmdb_id, quality=quality)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/mas/follow")
    async def follow_add(req: FollowRequest) -> dict:
        from bankai.web import mas_follow
        from bankai.web.anime_library import show_info

        info = await show_info(req.tmdb_id)
        if not info:
            raise HTTPException(status_code=404, detail="TMDB has no such show (or cannot be reached)")
        before = mas_follow.get(req.tmdb_id)
        try:
            row = await asyncio.to_thread(
                mas_follow.follow,
                req.tmdb_id,
                title=info["name"],
                year=info.get("year"),
                quality=req.quality,
                roots={"German": req.root_german, "English": req.root_english},
                names=[info["german"]] if info.get("german") else [],
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        # Only following (or another quality) has anything new to look for; a folder
        # changed applies to the next downloads as they come.
        if before is None or before.get("quality") != row.get("quality"):
            _follow_soon(req.tmdb_id)
        return row

    @app.delete("/api/mas/follow/{tmdb_id}")
    async def follow_remove(tmdb_id: int) -> dict:
        from bankai.web import mas_follow

        return {"removed": await asyncio.to_thread(mas_follow.unfollow, tmdb_id)}

    @app.get("/api/mas/follow/{tmdb_id}")
    async def follow_detail(tmdb_id: int) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.detail(tmdb_id)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/mas/follow/{tmdb_id}/run")
    async def follow_run(tmdb_id: int) -> dict:
        """Look for this show's missing episodes now, whatever was searched before."""
        from bankai.web import mas_follow

        if mas_follow.get(tmdb_id) is None:
            raise HTTPException(status_code=404, detail="that show is not followed")
        await asyncio.to_thread(mas_follow.forget_searches, tmdb_id)
        _follow_soon(tmdb_id)
        return {"started": True}

    @app.get("/api/mas/movie/releases")
    async def movie_releases(tmdb_id: int = Query(...), quality: str = Query("1080p")) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.movie_releases(tmdb_id, quality=quality)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    # ------------------------------------------------------------------
    # Anime (Nyaa-only direct downloads)
    # ------------------------------------------------------------------
    @app.get("/api/anime")
    async def anime_search(
        q: str = Query(""),
        category: str = Query("1_0"),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        description_filters: str | None = Query(None),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        try:
            result = await anime_mod.search(
                q,
                category=category,
                page=page,
                quality=quality,
                publisher=publisher,
                title_filters=title_filters,
                description_filters=description_filters,
                min_seeders=min_seeders,
            )
        except anime_mod.RateLimited as exc:
            # Said as what it is, with when to try again, not as a failure of bankai's.
            raise HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": str(int(exc.retry_after))}) from exc
        except Exception as exc:
            log.warning("Nyaa search failed: %r", exc)
            raise HTTPException(status_code=502, detail=f"Nyaa search failed: {exc}") from exc
        items = [anime_mod.entry_to_dict(item) for item in result.items]
        return {
            "items": await asyncio.to_thread(anime_mod.mark_owned, items),
            "page": result.page,
            "has_next": result.has_next,
            "aliases": result.aliases,
            "sent": list(result.sent),
        }

    @app.get("/api/anime/nekobt")
    async def anime_search_nekobt(
        q: str = Query(""),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        description_filters: str | None = Query(None),
        subtitles: str | None = Query(None, description="nekobt language codes, comma separated: any of them"),
        audio: str | None = Query(None, description="nekobt language codes, comma separated: any of them"),
        batch: bool | None = Query(None, description="true: batches alone, false: single episodes"),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        """Discover's nekobt.to source: its releases in the rows Nyaa's come in."""
        from bankai.web import nekobt

        try:
            result = await nekobt.search(
                q, page=page, quality=quality, publisher=publisher, title_filters=title_filters,
                description_filters=description_filters,
                subtitles=[code for code in (subtitles or "").split(",") if code.strip()],
                audio=[code for code in (audio or "").split(",") if code.strip()],
                batch=batch,
                min_seeders=min_seeders,
            )
        except Exception as exc:
            log.warning("nekobt search failed: %s", exc)
            raise HTTPException(status_code=502, detail=f"nekobt search failed: {exc}") from exc
        await asyncio.to_thread(anime_mod.mark_owned, result["items"])
        return result

    @app.get("/api/anime/animez")
    async def anime_search_animez(
        q: str = Query(""),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        subtitles: str | None = Query(None, description="language codes, comma separated: any of them"),
        audio: str | None = Query(None, description="language codes, comma separated: any of them"),
        batch: bool | None = Query(None, description="true: batches alone, false: single episodes"),
        min_seeders: int = Query(0, ge=0),
        formats: str | None = Query(None, description="AnimeZ formats, comma separated: TV, MOVIE, OVA, ..."),
        freeleech: bool = Query(False),
    ) -> dict:
        """Search's AnimeZ source (the AvistaZ network's anime tracker): rows as Nyaa's come."""
        from bankai.web import avistaz

        def codes(raw: str | None) -> list[str]:
            return [code.strip() for code in (raw or "").split(",") if code.strip()]

        try:
            result = await avistaz.anime_search(
                q, page=page, quality=quality, publisher=publisher, title_filters=title_filters,
                subtitles=codes(subtitles), audio=codes(audio), batch=batch, min_seeders=min_seeders,
                formats=[code.upper() for code in codes(formats)], freeleech=freeleech,
            )
        except avistaz.AvistazError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            log.warning("AnimeZ search failed: %s", exc)
            raise HTTPException(status_code=502, detail=f"AnimeZ search failed: {exc}") from exc
        await asyncio.to_thread(anime_mod.mark_owned, result["items"])
        return result

    @app.get("/api/anime/animez/description")
    def anime_animez_description(id: str = Query(..., min_length=1)) -> dict:
        from bankai.web import avistaz

        try:
            return {"description": avistaz.description(id)}
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/torrents/upload")
    def torrent_upload(req: TorrentUploadRequest) -> dict:
        """A .torrent dropped where a magnet link goes: kept, and answered with the magnet that
        stands for it (``torrent.uploads``)."""
        import base64
        import binascii

        from bankai.torrent import uploads

        try:
            data = base64.b64decode(req.data, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(status_code=422, detail="the file did not arrive whole") from exc
        try:
            return uploads.save(data)
        except uploads.TorrentFileError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/anime/owned")
    async def anime_owned(anilist_id: int = Query(..., ge=1)) -> dict:
        """An entry's episodes in the library: what a download of it leaves out."""
        from bankai.metadata import anilist
        from bankai.web import anime_files

        have = await asyncio.to_thread(anime_files.in_library, [anilist_id])
        return {"owned": sorted(have.get(anilist_id, ())), "episodes": anilist.episode_count(anilist_id)}

    @app.get("/api/anime/nekobt/description")
    async def anime_nekobt_description(id: str = Query(..., min_length=1)) -> dict:
        from bankai.web import nekobt

        try:
            return {"description": await nekobt.description(id)}
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"nekobt did not answer: {exc}") from exc

    def _anime_state_files(*names: str) -> Callable[[], tuple]:
        """Inputs of the anime snapshots: the automation's files in the state directory."""

        def paths() -> list[Path]:
            base = erai_mod._state_path()
            return [base, *(base.with_name(name) for name in names)]

        return snapshots_mod.file_stamps(paths)

    def _jobs_stamp() -> tuple:
        """Every job's latest write: a job rewrites its own directory as it runs."""
        from bankai.cli import bgjobs

        newest, count, written = 0, 0, 0
        with suppress(OSError), os.scandir(bgjobs.jobs_root()) as entries:
            for entry in entries:
                with suppress(OSError):
                    newest = max(newest, entry.stat(follow_symlinks=False).st_mtime_ns)
                    count += 1
                # A running job writes its progress into its log, which leaves the folder's time
                # as it was: the queue's bars moved only when some other job came or went. In
                # steps of 10 s, so a busy queue is rebuilt that often, not on every line.
                with suppress(OSError):
                    written = max(written, (Path(entry.path) / "log").stat().st_mtime_ns // 10_000_000_000)
        return (count, newest, written)

    _anime_inputs = _anime_state_files(
        "erai_series_policies.json",
        "erai_mappings.json",
        "erai_retry_requests.json",
    )

    def _library_generation() -> int:
        from bankai.web import library_walk

        return library_walk.generation()

    def _anilist_stamp() -> tuple:
        """AniList's data as kept: names, covers, episodes and relations all come from it."""
        from bankai.metadata import anilist, offline

        stamps: list[int | None] = []
        for path in (anilist._media_store(), offline._store()):
            try:
                stamps.append(path.stat().st_mtime_ns)
            except OSError:
                stamps.append(None)
        return tuple(stamps)

    async def _automation_payload() -> dict:
        return await asyncio.to_thread(erai_mod.status)

    snaps.add(
        "anime_automation",
        _automation_payload,
        inputs=_anime_state_files("erai_worker.json"),
        tags={"anime"},
        min_interval=2.0,
        max_age=10.0,
    )

    @app.get("/api/anime/automation", response_model=None)
    async def anime_automation_status(request: Request):
        return snapshots_mod.response(await snaps["anime_automation"].get(), request)

    @app.post("/api/anime/automation/run")
    async def anime_automation_run() -> dict:
        return erai_mod.trigger_cycle()

    @app.post("/api/anime/thumbs/regenerate")
    async def anime_thumbs_regenerate() -> dict:
        """Take every episode picture again, a slice a pass, at the current setting."""
        from bankai.web import anime_thumbs

        await asyncio.to_thread(anime_thumbs.regenerate)
        return {"ok": True}

    @app.get("/api/anime/thumbs/preview", response_model=None)
    async def anime_thumbs_preview(
        mode: str = Query("percent", pattern="^(percent|time)$"),
        percent: float = Query(50.0, ge=1.0, le=99.0),
        time_seconds: int = Query(600, ge=0, le=6 * 3600),
        width: int = Query(960, ge=320, le=3840),
        sample: int = Query(0, ge=0),
    ):
        """A frame of a library episode as these settings would take it; ``sample`` picks another episode."""
        from bankai.web import anime_thumbs, library_walk

        root = Path(get_settings().transfer.anime_shows_dir)
        videos = sorted(
            row["path"] for row in await asyncio.to_thread(library_walk.files, [root])
        ) if root.exists() else []
        if not videos:
            raise HTTPException(status_code=404, detail="the anime library has no episodes")
        # Spread over the library, so the next sample is another show, not the next episode.
        video = Path(videos[(sample * 7919) % len(videos)])
        target = _clips_dir() / f"thumb-preview-{uuid.uuid4().hex[:8]}.jpg"

        def grab() -> tuple[float | None, bytes]:
            with _ffmpeg_slot():
                at = anime_thumbs.preview(
                    video, target, mode=mode, percent=percent, time_seconds=time_seconds, width=width
                )
            try:
                return at, target.read_bytes() if at is not None else b""
            finally:
                target.unlink(missing_ok=True)

        at, data = await asyncio.to_thread(grab)
        if at is None:
            raise HTTPException(status_code=422, detail="no frame could be taken from " + video.name)
        return Response(
            content=data,
            media_type="image/jpeg",
            headers={
                "Cache-Control": "no-store",
                "X-Episode": quote(video.name),
                "X-Position": f"{at:.1f}",
            },
        )

    @app.post("/api/anime/automation/retry-held")
    async def anime_automation_retry_held(reason: str | None = Query(None, max_length=60)) -> dict:
        return erai_mod.retry_held(reason)

    async def _review_payload() -> dict:
        from bankai.metadata import anilist
        from bankai.web.anime_library import enrich_review_rows

        # Cards are AniList entries; the title index has to be built to tell.
        table = await anilist.index()
        rows = await enrich_review_rows(await asyncio.to_thread(erai_mod.review_items, None, table))
        return {"items": rows}

    def _review_inputs() -> tuple:
        return (_anime_inputs(), _anilist_stamp())

    snaps.add(
        "anime_review", _review_payload, inputs=_review_inputs, tags={"anime", "review"},
        min_interval=30.0, max_age=600.0,
    )

    @app.get("/api/anime/review", response_model=None)
    async def anime_review(request: Request):
        return snapshots_mod.response(await snaps["anime_review"].get(), request)

    # -- bankai's curated genres (web.genres, web.genre_sync) -----------------

    def _state_files(*names: str) -> Callable[[], tuple]:
        """A snapshot's inputs: these files of the state directory, by size and time."""
        from bankai.cli import bgjobs

        return snapshots_mod.file_stamps(lambda: [bgjobs.jobs_root().parent / name for name in names])

    async def _genres_payload() -> dict:
        from bankai.web import genre_sync

        return await genre_sync.plan()

    # Jellyfin's catalogue took a quarter of a second to two and a half every time the
    # tab was opened: kept built, again when a rule or a pick changes, else every 5 min.
    snaps.add(
        "genres", _genres_payload,
        inputs=_state_files("genre_rules.json", "genre_overrides.json", "genre_sources.json", "genre_state.json"),
        tags={"genres"}, min_interval=30.0, max_age=300.0,
    )

    @app.get("/api/genres", response_model=None)
    async def genres_overview(request: Request, language: str | None = Query(None, pattern="^(en|de)$"), fresh: bool = False):
        """The vocabulary with its counts, every title's genres now and as curated (a dry run:
        nothing is written), the raw genres no rule maps, and what each rule catches."""
        import httpx

        from bankai.web import genre_sync

        try:
            if language is None and not fresh:
                return snapshots_mod.response(await snaps["genres"].get(), request)
            return await genre_sync.plan(fresh=fresh, language=language)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Jellyfin could not be asked: {exc}") from exc

    @app.put("/api/genres/rules")
    async def genres_rules(req: dict) -> dict:
        """The rules: ``language``, ``vocabulary`` (in priority order), ``genres``, ``tags``,
        ``libraries`` and ``yields`` mappings."""
        from bankai.web import genres

        try:
            return await asyncio.to_thread(genres.save_rules, req)
        except genres.RulesError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/genres/titles/{key:path}")
    async def genres_title(key: str) -> dict:
        """One title's genres now and as curated, with its hand choices."""
        from bankai.web import genre_sync

        plan = await genre_sync.plan()
        row = next((row for row in plan["titles"] if row["key"] == key), None)
        if row is None:
            raise HTTPException(status_code=404, detail="no such title")
        return {**row, "vocabulary": plan["vocabulary"]}

    @app.put("/api/genres/titles/{key:path}")
    async def genres_title_choices(key: str, req: dict) -> dict:
        """One title's hand choices: ``add`` and ``remove``, lists of genre ids; both empty forgets them."""
        from bankai.web import genres

        add, remove = req.get("add") or [], req.get("remove") or []
        if not isinstance(add, list) or not isinstance(remove, list):
            raise HTTPException(status_code=422, detail="add and remove are lists of genre ids")
        if not re.fullmatch(r"(anime:\d+|tmdb:(movie|tv):\d+|tvdb:tv:\d+|imdb:tt\d+)", key):
            raise HTTPException(status_code=422, detail="not a title key")
        try:
            return await asyncio.to_thread(genres.save_override, key, [str(g) for g in add], [str(g) for g in remove])
        except genres.RulesError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/genres/apply")
    async def genres_apply(req: dict) -> dict:
        """Write the curated genres to Jellyfin: ``keys`` (a trial, those titles only), or
        ``movies`` / ``anime`` true to switch writing on for the whole library -- movies and
        series then a pass at a time, anime through their tvshow.nfo as the layout writes it."""
        from bankai.web import anime_layout, genre_sync

        keys = req.get("keys")
        result: dict[str, Any] = {}
        if isinstance(keys, list) and keys:
            anime = {int(key.split(":")[1]) for key in keys if str(key).startswith("anime:")}
            others = {str(key) for key in keys if not str(key).startswith("anime:")}
            if anime:
                on = genre_sync.switches()
                genre_sync.switch(anime_cids=sorted(set(on["anime_cids"]) | anime))
                result["anime"] = await anime_layout.relayout(anime, label="genres")
            if others:
                result["movies"] = await genre_sync.apply(keys=others, limit=None)
            return result
        if req.get("movies"):
            genre_sync.switch(movies=True)
            result["movies"] = await genre_sync.apply(limit=None)
        if req.get("anime"):
            genre_sync.switch(anime=True)
            # The maintenance pass lays out every collection whose tvshow.nfo changes.
            result["anime"] = "on"
        return result or {"idle": "nothing asked"}

    @app.post("/api/genres/undo")
    async def genres_undo(req: dict) -> dict:
        """Put titles' genres back as they were before bankai wrote them: ``keys``; ``movies`` /
        ``anime`` false switches writing off first."""
        from bankai.web import genre_sync

        if req.get("movies") is False:
            genre_sync.switch(movies=False)
        if req.get("anime") is False:
            genre_sync.switch(anime=False, anime_cids=[])
        done = 0
        for key in req.get("keys") or []:
            done += await genre_sync.undo(str(key))
        return {"undone": done, "write": genre_sync.switches()}

    # -- German age ratings (FSK) of anime and shows --------------------------

    @app.get("/api/age-ratings")
    async def age_ratings_overview() -> dict:
        """Every anime collection and show with the FSK rating bankai would give it, where from
        (TMDB's German rating, an estimate from another country's, by hand), and what it has now."""
        import httpx

        from bankai.web import age_ratings

        try:
            return await age_ratings.plan()
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Jellyfin or TMDB: {exc}") from exc

    @app.post("/api/age-ratings/apply")
    async def age_ratings_apply(req: dict) -> dict:
        """Write the ratings of ``keys`` (a trial), or of every title with one (``all`` true):
        anime into tvshow.nfo, shows into Jellyfin, locked."""
        from bankai.web import age_ratings

        keys = req.get("keys")
        if isinstance(keys, list) and keys:
            return await age_ratings.apply({str(key) for key in keys})
        if req.get("all") is True:
            return await age_ratings.apply(None)
        raise HTTPException(status_code=400, detail="keys or all")

    @app.post("/api/age-ratings/hand")
    async def age_ratings_hand(req: dict) -> dict:
        """A title's rating by hand: ``key``, ``age`` (0, 6, 12, 16, 18; null: TMDB's again). A title
        already written is written again with it."""
        from bankai.web import age_ratings

        key, age = str(req.get("key") or ""), req.get("age")
        if not key:
            raise HTTPException(status_code=400, detail="key")
        try:
            age_ratings.set_hand(key, None if age is None else int(age))
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if key in age_ratings.load()["written"]:
            return await age_ratings.apply({key})
        return {"ok": True}

    @app.post("/api/age-ratings/tmdb")
    async def age_ratings_tmdb(req: dict) -> dict:
        """The TMDB show a title is, by hand: ``key``, ``tmdb_id`` (null: matched again)."""
        from bankai.web import age_ratings

        key, tmdb_id = str(req.get("key") or ""), req.get("tmdb_id")
        if not key:
            raise HTTPException(status_code=400, detail="key")
        try:
            age_ratings.set_tmdb(key, None if tmdb_id in (None, "") else int(tmdb_id))
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True}

    @app.post("/api/age-ratings/undo")
    async def age_ratings_undo(req: dict) -> dict:
        """Take written ratings back: ``keys``."""
        from bankai.web import age_ratings

        done = 0
        for key in req.get("keys") or []:
            done += await age_ratings.undo(str(key))
        return {"undone": done}

    # -- Audio and subtitle tracks taken out of the libraries' videos ---------

    async def _tracks_payload() -> dict:
        from bankai.web import track_cleanup

        return await asyncio.to_thread(track_cleanup.overview)

    # A fifth of a second every time: kept built, rebuilt as the inventory, the rules or the
    # results change (and every few seconds, for the file being cleaned).
    snaps.add(
        "tracks", _tracks_payload,
        inputs=_state_files("track_inventory.json", "track_rules.json", "track_cleanup.json", "track_removals.json"),
        tags={"tracks"}, min_interval=3.0, max_age=10.0,
    )

    @app.get("/api/tracks", response_model=None)
    async def tracks_overview(request: Request):
        """Each library's languages, the ones switched off, what that changes and what was done."""
        return snapshots_mod.response(await snaps["tracks"].get(), request)

    # Ahead of /api/tracks/{scope}: it took "language" for a library ("no such library").
    # Languages written in the background: held so they are not collected half way.
    language_tasks: set[asyncio.Task] = set()

    @app.get("/api/tracks/language")
    def tracks_language_progress() -> dict:
        """A language being written into many files in the background: {done, total}, or {}."""
        from bankai.web import track_cleanup

        return dict(track_cleanup.progress_language)

    @app.post("/api/tracks/language")
    async def tracks_set_language(req: dict) -> dict:
        """Write a language into tracks that name none: ``tracks`` [{path, kind, position}], ``language``."""
        from bankai.web import track_cleanup

        tracks = list(req.get("tracks") or [])
        language = str(req.get("language") or "")
        if track_cleanup.language(language) == "und":
            raise HTTPException(status_code=422, detail="pick a language (a code such as ger, eng, jpn)")
        if len({str(item.get("path")) for item in tracks}) > 25:
            # Many files (Naruto Shippuden's 500): written in the background, the page not kept waiting.
            if track_cleanup.progress_language:
                raise HTTPException(status_code=409, detail="a language is being written already; wait for it")
            track_cleanup.progress_language.update(done=0, total=len({str(item.get("path")) for item in tracks}))
            task = asyncio.create_task(asyncio.to_thread(track_cleanup.set_language, tracks, language))
            language_tasks.add(task)
            task.add_done_callback(language_tasks.discard)
            return {"background": True, "files": track_cleanup.progress_language["total"], "language": track_cleanup.language(language)}
        try:
            return await asyncio.to_thread(track_cleanup.set_language, tracks, language)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/api/track-names")
    async def track_names_status() -> dict:
        """Tracks named in their own language: today's renames and removals queued, and what is left."""
        from bankai.web import track_names

        return await asyncio.to_thread(track_names.status)

    @app.post("/api/tracks/remove")
    async def tracks_remove(req: dict) -> dict:
        """Take tracks out of their files: ``tracks`` [{path, kind, position}], queued for the cleanup."""
        from bankai.web import track_cleanup

        try:
            return await asyncio.to_thread(track_cleanup.remove_tracks, list(req.get("tracks") or []))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc


    @app.get("/api/browser-audio")
    async def browser_audio_overview() -> dict:
        """Dolby and DTS made AAC: per library what it would do, whether it is on, what was done."""
        from bankai.web import browser_audio

        return await asyncio.to_thread(browser_audio.overview)

    @app.get("/api/browser-audio/files")
    async def browser_audio_files(scope: str | None = Query(None), limit: int = Query(100, ge=1, le=2000)) -> dict:
        """The files it would write anew, track by track: replaced, added beside, kept."""
        from bankai.web import browser_audio, track_cleanup

        if scope is not None and scope not in track_cleanup.SCOPES:
            raise HTTPException(status_code=404, detail="no such library")
        return {"files": await asyncio.to_thread(browser_audio.files, scope, limit)}

    @app.post("/api/browser-audio/try")
    async def browser_audio_try(req: dict) -> dict:
        """Do these files next, even while it is off: ``paths``."""
        from bankai.web import browser_audio

        paths = req.get("paths")
        if not isinstance(paths, list) or not paths:
            raise HTTPException(status_code=422, detail="paths is a list of files")
        return await asyncio.to_thread(browser_audio.try_files, [str(path) for path in paths])

    @app.post("/api/browser-audio")
    async def browser_audio_switch(req: dict) -> dict:
        """Switch the whole-library run on or off: ``enabled``."""
        from bankai.web import browser_audio

        if not isinstance(req.get("enabled"), bool):
            raise HTTPException(status_code=422, detail="enabled is true or false")
        return {"enabled": await asyncio.to_thread(browser_audio.set_enabled, req["enabled"])}

    @app.post("/api/tracks/{scope}")
    async def tracks_rules(scope: str, req: dict) -> dict:
        """A library's rules: ``enabled``, and the ``audio`` and ``subtitles`` languages to take out."""
        from bankai.web import track_cleanup

        if scope not in track_cleanup.SCOPES:
            raise HTTPException(status_code=404, detail="no such library")
        changes: dict[str, Any] = {}
        if "enabled" in req:
            changes["enabled"] = bool(req["enabled"])
        for kind in track_cleanup.KINDS:
            if kind in req:
                codes = req[kind]
                if not isinstance(codes, list) or not all(isinstance(code, str) for code in codes):
                    raise HTTPException(status_code=422, detail=f"{kind} is a list of language codes")
                changes[kind] = codes
        rule = await asyncio.to_thread(lambda: track_cleanup.set_rules(scope, **changes))
        preview = await asyncio.to_thread(track_cleanup.preview, scope)
        return {"rules": rule, "preview": preview}

    @app.get("/api/tracks/{scope}/unknown")
    async def tracks_unknown(scope: str, kind: str, title: str | None = None, language: str = "und") -> dict:
        """Tracks in one language (``und``, the default: naming none): the titles that have them, or
        one title's files and tracks."""
        from bankai.web import track_cleanup

        if scope not in track_cleanup.SCOPES or kind not in track_cleanup.KINDS:
            raise HTTPException(status_code=404, detail="no such library or kind")
        code = language.strip().casefold() or "und"
        if title is None:
            return {"titles": await asyncio.to_thread(track_cleanup.unknown_titles, scope, kind, code)}
        return {"files": await asyncio.to_thread(track_cleanup.unknown_tracks, scope, kind, title, code)}

    # -- Oversized videos encoded again on the GPU ------------------------------

    async def _encode_payload() -> dict:
        from bankai.web import encode_library

        return await asyncio.to_thread(encode_library.overview)

    # Kept built like the other tabs; rebuilt every few seconds for the encode's progress.
    snaps.add(
        "encode", _encode_payload,
        inputs=_state_files("encode_state.json", "encode_queue.json", "track_inventory.json"),
        tags={"encode"}, min_interval=2.0, max_age=4.0,
    )

    @app.get("/api/encode", response_model=None)
    async def encode_overview(request: Request):
        """Each library's switch, what it would encode, what is being encoded and what was done."""
        return snapshots_mod.response(await snaps["encode"].get(), request)

    def _paths(req: dict) -> list[str]:
        paths = req.get("paths")
        if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
            raise HTTPException(status_code=422, detail="paths is a list of files")
        return paths

    @app.post("/api/encode/queue")
    async def encode_enqueue(req: dict) -> dict:
        """Queue files to encode, in the order given: ``{"paths": [...]}``."""
        from bankai.web import encode_library

        return await asyncio.to_thread(encode_library.enqueue, _paths(req))

    @app.post("/api/encode/queue/front")
    async def encode_to_front(req: dict) -> dict:
        """Move queued files to the front of the queue: ``{"paths": [...]}``."""
        from bankai.web import encode_library

        return {"moved": await asyncio.to_thread(encode_library.to_front, _paths(req))}

    @app.post("/api/encode/queue/remove")
    async def encode_dequeue(req: dict) -> dict:
        """Take files out of the queue: ``{"paths": [...]}``, or ``{"all": true}``."""
        from bankai.web import encode_library

        paths = None if req.get("all") is True else _paths(req)
        return {"removed": await asyncio.to_thread(encode_library.dequeue, paths)}

    # -- Manga and light novels: found on nyaa, matched, downloaded once approved --

    def _manga_aid(req: dict) -> int:
        try:
            return int(req.get("anilist_id"))
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="anilist_id required") from exc

    @app.get("/api/manga/review")
    async def manga_review() -> dict:
        """The releases waiting for a decision, a card per series."""
        from bankai.web import manga_releases

        return {"items": await asyncio.to_thread(manga_releases.review)}

    @app.post("/api/manga/releases/{info_hash}/download")
    async def manga_release_download(info_hash: str) -> dict:
        """Approve a release: it is added to qBittorrent and filed once complete."""
        from bankai.web import manga_releases

        try:
            row = await asyncio.to_thread(manga_releases.approve, info_hash)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="no such release") from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"status": row["status"]}

    @app.post("/api/manga/releases/{info_hash}/discard")
    async def manga_release_discard(info_hash: str) -> dict:
        """Discard a release: never offered again."""
        from bankai.web import manga_releases

        try:
            row = await asyncio.to_thread(manga_releases.discard, info_hash)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="no such release") from exc
        return {"status": row["status"]}

    @app.post("/api/manga/releases/match")
    async def manga_releases_match(req: dict) -> dict:
        """These releases are another series: ``{"info_hashes": [...], "anilist_id": n}``."""
        from bankai.web import manga_releases

        hashes = [str(item) for item in req.get("info_hashes") or []]
        try:
            changed = await manga_releases.rematch(hashes, _manga_aid(req))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {"changed": changed}

    @app.post("/api/manga/series/{anilist_id}/blacklist")
    async def manga_series_blacklist(anilist_id: int) -> dict:
        """Never look for this series again; its waiting releases are discarded."""
        from bankai.web import manga_releases

        return {"discarded": await asyncio.to_thread(manga_releases.blacklist, anilist_id)}

    @app.get("/api/manga/layout")
    async def manga_layout_plan() -> dict:
        """What laying the manga out by collection would move and rename; nothing moves. With the runs done."""
        from bankai.web import manga_layout

        return {**await asyncio.to_thread(manga_layout.plan), "journals": await asyncio.to_thread(manga_layout.journals)}

    @app.post("/api/manga/layout/apply")
    async def manga_layout_apply() -> dict:
        """Lay the manga out by collection: folders moved, books renamed, every move journaled."""
        from bankai.web import manga_layout, openpanel

        try:
            result = await asyncio.to_thread(manga_layout.apply)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        await openpanel.scan()
        return result

    @app.post("/api/manga/layout/undo")
    async def manga_layout_undo(req: dict) -> dict:
        """Put one run of the layout back: ``{"journal": name}``."""
        from bankai.web import manga_layout, openpanel

        try:
            result = await asyncio.to_thread(manga_layout.undo, str(req.get("journal") or ""))
        except (OSError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        await openpanel.scan()
        return result

    async def _manga_regroup(change: Any, affected: set[int]) -> dict:
        """A collection changed by hand, then its entries' folders follow (manga_layout, journaled)."""
        from bankai.web import manga_collections, manga_layout, openpanel

        def work() -> dict:
            with manga_collections.editing() as store:
                change(store)
            return manga_layout.apply(only=affected)

        try:
            result = await asyncio.to_thread(work)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if result.get("journal"):
            await openpanel.scan()
        return result

    @app.post("/api/manga/collections/{cid}/name")
    async def manga_collection_name(cid: int, req: dict) -> dict:
        """A collection's own name (``{"name": ""}`` gives back the one its entries share); its folder follows."""
        from bankai.web import manga_collections

        name = str(req.get("name") or "").strip() or None
        store = manga_collections.load()
        row = store.collections.get(cid)
        if row is None:
            raise HTTPException(status_code=404, detail="no such collection")

        def change(store: Any) -> None:
            store.collections[cid].custom = name

        return await _manga_regroup(change, set(row.members))

    @app.post("/api/manga/collections/include")
    async def manga_collection_include(req: dict) -> dict:
        """An entry into a collection by hand: ``{"collection_id": n, "anilist_id": n}``, or two entries into
        a new one: ``{"anilist_ids": [a, b]}``."""
        from bankai.web import manga_collections

        store = manga_collections.load()
        if req.get("anilist_ids"):
            aids = [int(aid) for aid in req["anilist_ids"]]
            affected = set(aids) | {m for aid in aids if (row := store.collection_of(aid)) for m in row.members}
            return await _manga_regroup(lambda store: manga_collections.together(store, aids), affected)
        cid, aid = int(req.get("collection_id") or 0), _manga_aid(req)
        row = store.collections.get(cid)
        if row is None:
            raise HTTPException(status_code=404, detail="no such collection")
        old = store.collection_of(aid)
        affected = set(row.members) | {aid} | set(old.members if old else [])
        return await _manga_regroup(lambda store: manga_collections.include(store, cid, aid), affected)

    @app.post("/api/manga/collections/split")
    async def manga_collection_split(req: dict) -> dict:
        """Entries split off by hand: ``{"anilist_ids": [...]}`` -- one on its own, several into a new collection."""
        from bankai.web import manga_collections

        aids = [int(aid) for aid in req.get("anilist_ids") or []]
        if not aids:
            raise HTTPException(status_code=422, detail="anilist_ids required")
        store = manga_collections.load()
        affected = set(aids) | {m for aid in aids if (row := store.collection_of(aid)) for m in row.members}
        return await _manga_regroup(lambda store: manga_collections.split(store, aids), affected)

    @app.post("/api/manga/collections/merge")
    async def manga_collection_merge(req: dict) -> dict:
        """A whole collection merged into another: ``{"collection_id": into, "other_id": merged}``."""
        from bankai.web import manga_collections

        cid, other = int(req.get("collection_id") or 0), int(req.get("other_id") or 0)
        store = manga_collections.load()
        rows = [store.collections.get(cid), store.collections.get(other)]
        if not all(rows):
            raise HTTPException(status_code=404, detail="no such collection")
        affected = {m for row in rows for m in row.members}
        return await _manga_regroup(lambda store: manga_collections.merge(store, cid, other), affected)

    @app.post("/api/manga/collections/exclude")
    async def manga_collection_exclude(req: dict) -> dict:
        """An entry out of its collection by hand: ``{"anilist_id": n}``; it never joins one on its own again."""
        from bankai.web import manga_collections

        aid = _manga_aid(req)
        row = manga_collections.load().collection_of(aid)
        affected = set(row.members) if row else {aid}
        return await _manga_regroup(lambda store: manga_collections.exclude(store, aid), affected)

    @app.post("/api/manga/series/{anilist_id}/plan")
    async def manga_series_plan(anilist_id: int) -> dict:
        """Download a series' plan as it stands now: the fewest waiting releases that bring all they offer."""
        from bankai.web import manga_releases

        try:
            return {"approved": await asyncio.to_thread(manga_releases.take_plan, anilist_id)}
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/manga/series/{anilist_id}/remove")
    async def manga_series_remove(anilist_id: int, req: dict) -> dict:
        """A series out of the library: its folder deleted, its downloads stopped, and blacklisted
        unless ``{"blacklist": false}``. The folder is the one the library knows as the series',
        never a path from the request."""
        from bankai.web import manga_releases

        try:
            return await manga_releases.remove_series(anilist_id, blacklisting=req.get("blacklist") is not False)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/manga/series/{anilist_id}/restore")
    async def manga_series_restore(anilist_id: int) -> dict:
        """Off the blacklist: what it discarded waits for review again."""
        from bankai.web import manga_releases

        return {"restored": await asyncio.to_thread(manga_releases.restore, anilist_id)}

    @app.post("/api/manga/series/{anilist_id}/follow")
    async def manga_series_follow(anilist_id: int) -> dict:
        """Look for this series too, from the next pass."""
        from bankai.web import manga_releases

        await manga_releases.follow(anilist_id)
        return {"followed": True}

    @app.post("/api/manga/series/{anilist_id}/unfollow")
    async def manga_series_unfollow(anilist_id: int) -> dict:
        """Stop looking for a series followed by hand."""
        from bankai.web import manga_series

        await asyncio.to_thread(manga_series.clear_policy, anilist_id)
        return {"followed": False}

    @app.post("/api/manga/series/{anilist_id}/move/plan")
    async def manga_series_move_plan(anilist_id: int, req: dict) -> dict:
        """Where ``{"files": [...], "anilist_id": n}`` would go in series n (this one: renumbered),
        each with a suggested volume or chapter, and what that series has and lacks. Nothing moves."""
        from bankai.metadata import anilist_manga
        from bankai.web import manga_views

        target = _manga_aid(req)
        files = [str(name) for name in req.get("files") or []]
        await anilist_manga.ensure([target], refresh=False)
        return await asyncio.to_thread(manga_views.move_plan, anilist_id, files, target)

    @app.post("/api/manga/series/{anilist_id}/move")
    async def manga_series_move(anilist_id: int, req: dict) -> dict:
        """Books that are another series, or renumbered in this one (``anilist_id`` its own):
        ``{"files": [...], "anilist_id": n, "names": {old: new}}``."""
        from bankai.metadata import anilist_manga
        from bankai.web import manga_library, openpanel

        target = _manga_aid(req)
        files = [str(name) for name in req.get("files") or []]
        names = {str(key): str(value) for key, value in (req.get("names") or {}).items()}
        await anilist_manga.ensure([target], refresh=False)
        if not anilist_manga.name(target):
            raise HTTPException(status_code=422, detail=f"AniList has no manga {target}")
        try:
            result = await asyncio.to_thread(manga_library.move, anilist_id, files, target, names)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        await openpanel.scan()
        return result

    @app.get("/api/manga/series/{anilist_id}")
    async def manga_series_detail(anilist_id: int) -> dict:
        """A series: AniList's details, its files, its releases and its relations."""
        from bankai.web import manga_views

        return await manga_views.series_detail(anilist_id)

    async def _manga_library_payload() -> dict:
        from bankai.web import manga_views

        return await asyncio.to_thread(manga_views.library)

    _manga_files = _anime_state_files(
        "manga_library.json", "manga_releases.json", "manga_collections.json", "manga_policies.json", "manga_contents.json",
    )
    # 2.4 s a build (537 folders looked at over 9p, Nov 2026) and the page asks every 15 s: kept built,
    # rebuilt when bankai's own manga files change, and once a minute for what changes on disk alone.
    snaps.add(
        "manga_library",
        _manga_library_payload,
        inputs=lambda: (_manga_files(), int(time.time() // 60)),
        tags={"manga"},
        min_interval=5.0,
        max_age=120.0,
    )

    @app.get("/api/manga/library", response_model=None)
    async def manga_library_view(request: Request):
        """The series on disk, those followed with nothing yet, folders to match, downloads."""
        return snapshots_mod.response(await snaps["manga_library"].get(), request)

    @app.post("/api/manga/library/match")
    async def manga_library_match(req: dict) -> dict:
        """A library folder is this series: ``{"kind", "folder", "anilist_id"}``."""
        from bankai.metadata import anilist_manga
        from bankai.web import manga_library

        aid = _manga_aid(req)
        await anilist_manga.ensure([aid], refresh=False)
        try:
            await asyncio.to_thread(manga_library.match, str(req.get("kind") or "manga"), str(req.get("folder") or ""), aid)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {"matched": True}

    @app.get("/api/manga/linked")
    async def manga_linked(anime: str = "") -> dict:
        """The manga and light novels of these anime (``anime=1,2,3``), for the anime drawer."""
        from bankai.web import manga_views

        ids = [int(part) for part in anime.split(",") if part.strip().isdigit()][:50]
        return {"items": await manga_views.linked(ids)}

    @app.get("/api/manga/blacklist")
    async def manga_blacklist() -> dict:
        from bankai.web import manga_views

        return {"items": await asyncio.to_thread(manga_views.blacklist)}

    @app.get("/api/manga/anilist/search")
    async def manga_anilist_search(q: str = "", kind: str | None = None) -> dict:
        """AniList's manga (``kind`` "manga") or light novels ("novel"), for picking a series by hand."""
        from bankai.metadata import anilist_manga

        try:
            return {"items": await anilist_manga.search(q, kind=kind if kind in ("manga", "novel") else None)}
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AniList could not be searched: {exc}") from exc

    @app.get("/api/manga/search")
    async def manga_nyaa_search(q: str = "") -> dict:
        """nyaa's English literature searched by hand."""
        import httpx

        from bankai.web import manga_views

        if not q.strip():
            return {"items": []}
        try:
            return {"items": await manga_views.search(q)}
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"nyaa could not be searched: {exc}") from exc

    @app.post("/api/manga/download")
    async def manga_download(req: dict) -> dict:
        """A release picked by hand: ``{"entry": {...}, "anilist_id": n}``, approved as it is added."""
        from bankai.web import manga_releases

        entry = req.get("entry")
        if not isinstance(entry, dict):
            raise HTTPException(status_code=422, detail="entry required")
        try:
            row = await manga_releases.download(entry, _manga_aid(req))
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"status": row["status"]}

    @app.get("/api/manga/status")
    async def manga_status() -> dict:
        from bankai.web import manga_releases

        return await asyncio.to_thread(manga_releases.status)

    _manga_run: dict[str, asyncio.Task | None] = {"task": None}

    @app.post("/api/manga/run")
    async def manga_run() -> dict:
        """Look for releases now rather than at the next pass."""
        from bankai.web import manga_releases

        if manga_releases.discovering():
            return {"started": False}
        _manga_run["task"] = asyncio.create_task(manga_releases.discover())
        return {"started": True}

    # -- A download's files no episode could be told of, matched by hand ------

    @app.get("/api/anime/unsorted")
    async def anime_unsorted_list() -> dict:
        """The files waiting to be matched, by the download they came from, with the entries they likely are."""
        from bankai.web import anime_unsorted

        return {"groups": await asyncio.to_thread(anime_unsorted.groups)}

    def _unsorted_request(req: dict) -> tuple[list[str], list[int]]:
        ids = [str(raw) for raw in req.get("ids") or [] if str(raw).strip()]
        episodes = req.get("episodes") or []
        if not ids or not isinstance(episodes, list) or len(episodes) != len(ids):
            raise HTTPException(status_code=422, detail="one episode number per file")
        if not all(str(number).isdigit() for number in episodes):
            raise HTTPException(status_code=422, detail="episode numbers are whole numbers")
        numbers = [int(number) for number in episodes]
        if len(set(numbers)) != len(numbers):
            raise HTTPException(status_code=422, detail="two files cannot be the same episode")
        return ids, numbers

    @app.post("/api/anime/unsorted/check")
    async def anime_unsorted_check(req: dict) -> dict:
        """Which of these episodes of an entry the library has a file of already."""
        from bankai.web import anime_files

        entry = await _anilist_entry(req.get("anilist_id"))
        numbers = [int(number) for number in req.get("episodes") or [] if str(number).isdigit()]
        held = await asyncio.to_thread(anime_files.on_disk, entry.id)
        return {"taken": sorted(number for number in numbers if number in held), "anilist_id": entry.id}

    @app.post("/api/anime/unsorted/match")
    async def anime_unsorted_match(req: dict) -> dict:
        """Files become episodes of an AniList entry and go into the library (``replace``: over files it has)."""
        from bankai.web import anime_unsorted

        ids, numbers = _unsorted_request(req)
        entry = await _anilist_entry(req.get("anilist_id"))

        async def work(_action: Any) -> dict:
            return await anime_unsorted.file_into(ids, entry.id, numbers, replace=bool(req.get("replace")))

        return await _run_action(
            req, kind="anime-match", title=_label(req, f"Match {len(ids)} files to {entry.title}"),
            path="/api/anime/unsorted/match", work=work,
        )

    @app.post("/api/anime/unsorted/movie")
    async def anime_unsorted_movie(req: dict) -> dict:
        """Kept films (an anime film bankai could not place) go to Movies & Shows' film library."""
        from bankai.web import anime_unsorted

        ids = [str(raw) for raw in req.get("ids") or [] if str(raw).strip()]
        try:
            return await anime_unsorted.file_as_film(ids)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/anime/unsorted/discard")
    async def anime_unsorted_discard(req: dict) -> dict:
        """Delete files waiting to be matched: extras nobody wants."""
        from bankai.web import anime_unsorted

        ids = [str(raw) for raw in req.get("ids") or [] if str(raw).strip()]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        return {"deleted": await asyncio.to_thread(anime_unsorted.forget, ids, delete=True)}

    # -- The user's actions, run in the background ---------------------------

    async def _run_action(
        req: dict, *, kind: str, title: str, path: str, work: Callable[[Any], Any]
    ) -> dict:
        """Start ``work`` as a background action; see bankai.web.actions.

        With ``"background": true`` -- what the pages send -- the answer is the
        action's id, at once. Otherwise the request waits and answers with the
        result, as these endpoints always did. The pages it touches are
        invalidated when it is done rather than when it started.
        """
        from bankai.web import actions as actions_mod

        action = actions_mod.start(
            kind, title, work, on_done=lambda: snaps.invalidate(snapshots_mod.write_tags(path))
        )
        if req.get("background"):
            return {"action_id": action.id, "status": action.status}
        await actions_mod.wait(action)
        if action.status == "failed":
            raise HTTPException(status_code=422, detail=action.error or "the action failed")
        return action.result or {}

    @app.get("/api/actions")
    async def actions_list() -> dict:
        """What the user started that is running, and what finished lately."""
        from bankai.web import actions as actions_mod

        return {"items": actions_mod.listing()}

    @app.get("/api/actions/{action_id}")
    async def actions_get(action_id: str) -> dict:
        from bankai.web import actions as actions_mod

        action = actions_mod.get(action_id)
        if action is None:
            raise HTTPException(status_code=404, detail="no such action")
        return action.as_dict()

    def _label(req: dict, fallback: str) -> str:
        return str(req.get("label") or fallback).strip()[:120]

    @app.post("/api/anime/review/owned")
    async def anime_review_mark_owned(req: dict) -> dict:
        """Dismiss held releases already present in the library."""
        hashes = req.get("info_hashes")
        key = str(req.get("key") or "")
        if isinstance(hashes, list) and hashes:
            wanted = [str(h) for h in hashes]

            async def owned(action: Any) -> dict:
                return await asyncio.to_thread(erai_mod.mark_releases_owned, wanted)

        elif key:

            async def owned(action: Any) -> dict:
                return await asyncio.to_thread(erai_mod.mark_series_owned, key)

        else:
            raise HTTPException(status_code=422, detail="info_hashes or key is required")
        return await _run_action(
            req, kind="owned", title="Already downloaded: " + _label(req, key or "release"),
            path="/api/anime/review/owned", work=owned,
        )

    @app.get("/api/anime/review/replace-plan")
    async def anime_review_replace_plan(info_hash: str, key: str = "", anilist_id: int | None = None) -> dict:
        """What taking an Erai-raws release for a review card would change (no card: straight from the
        Erai-raws page, as the entry its name says or ``anilist_id`` picked in the dialog)."""
        try:
            return await erai_mod.replacement_plan(key, info_hash, anilist_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/anime/review/replace")
    async def anime_review_replace(req: dict) -> dict:
        """Take an Erai-raws release, batch or episode, in place of a card's releases; without
        a card, straight from the Erai-raws page, for the AniList entry its name says."""
        key = str(req.get("key") or "")
        info_hash = str(req.get("info_hash") or "").strip()
        if not re.fullmatch(r"[0-9a-fA-F]{40}", info_hash):
            raise HTTPException(status_code=422, detail="info_hash is required")

        lose_german = bool(req.get("lose_german"))
        chosen = req.get("anilist_id")
        anilist_id = int(chosen) if str(chosen or "").isdigit() else None

        async def replace(action: Any) -> dict:
            return await erai_mod.replace_from_erai(key, info_hash, lose_german=lose_german, anilist_id=anilist_id)

        return await _run_action(
            req, kind="replace", title=("Replace: " if key else "Download: ") + _label(req, key or info_hash),
            path="/api/anime/review/replace", work=replace,
        )

    _REVIEW_VERBS = {"blacklist": "Discard", "recheck": "Recheck", "allow_german": "Allow"}

    @app.post("/api/anime/review/{info_hash}")
    async def anime_review_action(info_hash: str, req: dict) -> dict:
        action_name = str(req.get("action", ""))
        if action_name not in _REVIEW_VERBS:
            raise HTTPException(status_code=422, detail="Unknown review action")

        async def decide(action: Any) -> dict:
            return await erai_mod.review_action(info_hash, action_name)

        return await _run_action(
            req,
            kind="review",
            title=_REVIEW_VERBS[action_name] + ": " + _label(req, "review card"),
            path=f"/api/anime/review/{info_hash}",
            work=decide,
        )

    @app.post("/api/anime/review/{info_hash}/purge")
    async def anime_review_purge(info_hash: str, req: dict) -> dict:
        """Blacklist a series and reclaim what it already occupies.

        Deleting published episodes is destructive and deliberately separate
        from blacklisting, so it only happens when delete_files is asked for.
        """
        from bankai.web import library_walk

        delete_files = bool(req.get("delete_files"))
        try:
            card = await erai_mod.review_card(info_hash)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if delete_files and not card.startswith("anilist:"):
            # One card is one season, and without its AniList entry there is no
            # telling which files of the show folder are that season's.
            raise HTTPException(
                status_code=422,
                detail="Choose this show's AniList entry first, so only its own files are deleted",
            )

        async def purge(action: Any) -> dict:
            action.detail = "Discarding its releases"
            decision = await erai_mod.review_action(info_hash, "blacklist")
            files: list = []
            if delete_files:
                action.detail = "Finding its files"
                files = await asyncio.to_thread(erai_mod.entry_files, int(card.split(":", 1)[1]))
            action.detail = "Removing torrents" + (f" and {len(files)} files" if files else "")
            purged = await erai_mod.purge_series(
                card, english_title="", delete_files=delete_files, extra_files=files
            )
            if files:
                library_walk.mark_stale()
            return {**decision, **purged}

        return await _run_action(
            req,
            kind="purge",
            title=("Discard and delete: " if delete_files else "Discard: ") + _label(req, card),
            path=f"/api/anime/review/{info_hash}/purge",
            work=purge,
        )

    @app.get("/api/anime/review/{key}/releases")
    async def anime_review_releases(key: str) -> dict:
        """Every held release behind one review card."""
        rows = await asyncio.to_thread(erai_mod.review_releases, key)
        return {"items": rows}

    async def _blacklist_payload() -> dict:
        from bankai.web.anime_library import enrich_review_rows

        rows = await enrich_review_rows(await asyncio.to_thread(erai_mod.blacklist_items))
        return {"items": rows}

    snaps.add(
        "anime_blacklist", _blacklist_payload, inputs=_review_inputs, tags={"anime", "review"},
        min_interval=30.0, max_age=600.0,
    )

    @app.get("/api/anime/blacklist", response_model=None)
    async def anime_blacklist(request: Request):
        return snapshots_mod.response(await snaps["anime_blacklist"].get(), request)

    @app.post("/api/anime/blacklist/remove")
    async def anime_blacklist_remove(req: dict) -> dict:
        key = str(req.get("key", ""))

        async def restore(action: Any) -> dict:
            # In a thread: it rewrites the release state, seconds on the event loop.
            result = await asyncio.to_thread(erai_mod.remove_blacklist, key, schedule=False)
            if result.get("requested"):
                erai_mod._start_retry_cycle()
            return result

        return await _run_action(
            req, kind="restore", title="Restore: " + _label(req, key),
            path="/api/anime/blacklist/remove", work=restore,
        )

    async def _anilist_entry(raw: object) -> Any:
        """The AniList entry a request names, or a 422."""
        from bankai.metadata import anilist

        if not str(raw or "").isdigit():
            raise HTTPException(status_code=422, detail="anilist_id is required")
        entry = await anilist.anime(int(raw))  # type: ignore[arg-type]
        if entry is None:
            raise HTTPException(status_code=422, detail="AniList has no such anime")
        return entry

    def _anime_choice(entry: Any) -> dict:
        """An entry as the automation keeps a choice: its titles to match releases by."""
        from bankai.metadata import anilist

        return {**entry.as_dict(), "title": entry.title, "poster_url": anilist.cover(entry.id)}

    @app.post("/api/anime/blacklist/link")
    async def anime_blacklist_link(req: dict) -> dict:
        """Tie a blacklist card to its AniList entry, so its releases are matched by title."""
        key = str(req.get("key") or "")
        if not key:
            raise HTTPException(status_code=422, detail="key and anilist_id are required")
        entry = await _anilist_entry(req.get("anilist_id"))
        try:
            return await asyncio.to_thread(erai_mod.link_blacklist, key, _anime_choice(entry))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/anime/mapping/anilist")
    async def anime_mapping_anilist(req: dict) -> dict:
        """Remember which AniList entry a held show name is, and recheck its releases."""
        release_title = str(req.get("release_title") or "").strip()
        if not release_title:
            raise HTTPException(status_code=422, detail="release_title and anilist_id are required")
        entry = await _anilist_entry(req.get("anilist_id"))
        key = await asyncio.to_thread(erai_mod.save_anilist_mapping, release_title, _anime_choice(entry))
        requested = await asyncio.to_thread(erai_mod.retry_series, release_title)
        return {"ok": True, "key": key, "requested": requested, "title": entry.name}

    @app.get("/api/anime/anilist/search")
    async def anime_anilist_search(q: str = Query(..., min_length=1, max_length=200)) -> dict:
        """AniList entries by title -- or by an anilist.co link or id -- for picking one by hand."""
        from bankai.metadata import anilist

        try:
            items = await anilist.search(q)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AniList search failed: {exc}") from exc
        for item in items:
            item["poster_url"] = item.get("cover")
        return {"items": items}

    @app.get("/api/anime/episode/search")
    async def anime_episode_search(
        anilist_id: int = Query(..., gt=0),
        episode: int = Query(..., gt=0),
        q: str | None = None,
    ) -> dict:
        from bankai.web.anime_library import search_episode

        try:
            return await search_episode(anilist_id, episode, q)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Episode search failed: {exc}") from exc

    _queue_files = _anime_state_files("web_pending.json")
    # view -> (built_at of the rows it was cut from, the answer)
    _queue_pages: dict[tuple, tuple[float, dict]] = {}

    async def _anime_queue_rows() -> list[dict]:
        rows = await asyncio.to_thread(webjobs.anime_snapshot)
        # Most releases are waiting on qBittorrent and deliberately have no
        # bankai job, so the queue has to show them from the release table or
        # the backlog would be invisible -- with qBittorrent's own progress.
        torrents: dict[str, Any] = {}
        with suppress(Exception):
            from bankai.torrent.qbittorrent import QBittorrentClient

            async with QBittorrentClient(timeout=6.0) as client:
                torrents = {str(t.hash).casefold(): t for t in await client.list_torrents(category=get_settings().qbittorrent.category)}
        return [*rows, *await asyncio.to_thread(erai_mod.release_queue_rows, None, torrents)]

    # The whole queue, before any page's search, sort or slice. Kept as rows,
    # not an encoded answer, since each request cuts its own page from it.
    snaps.add(
        "anime_queue_rows",
        _anime_queue_rows,
        # And every 15 s: the releases' progress is qBittorrent's, which changes no file here.
        inputs=lambda: (_queue_files(), _jobs_stamp(), int(time.time() // 15)),
        tags={"anime", "qbit", "review"},
        min_interval=2.0,
        # Rebuilt when the state or a job changes; a full build is seconds of
        # work, so not on a timer faster than that.
        max_age=60.0,
        encode=False,
    )

    @app.get("/api/anime/queue")
    async def anime_queue(
        page: int = Query(0, ge=0),
        page_size: int = Query(100, ge=20, le=200),
        include_done: bool = False,
        q: str | None = None,
        status: str | None = None,
        sort: str | None = None,
        direction: str = "desc",
    ) -> dict:
        from bankai.web.anime_library import queue_covers

        snapshot = await snaps["anime_queue_rows"].get()
        # The page polls the same view every few seconds: its answer holds
        # until the rows under it are rebuilt.
        view = (page, page_size, include_done, q, status, sort, direction)
        held = _queue_pages.get(view)
        if held is not None and held[0] == snapshot.built_at:
            return held[1]
        # A copy: the rows are shared with every other request.
        rows = list(snapshot.value)
        # Sorted here rather than in the browser: the page is a slice of the
        # whole queue, so sorting what arrived would only order the slice.
        sorter = _QUEUE_SORTERS.get(str(sort or ""))
        if sorter is None:
            rows.sort(key=lambda row: row.get("started_at") or 0.0, reverse=True)
        else:
            rows.sort(key=sorter, reverse=direction != "asc")
        if not include_done:
            rows = [row for row in rows if row.get("status") != "done"]
        term = (q or "").strip().casefold()
        if term:
            rows = [row for row in rows if term in str(row.get("title") or "").casefold()]
        # Filter on the phase, which narrows "running" to downloading /
        # transferring, and is the status for everything else.
        # Counts are taken after the search but before the phase filter, so a
        # chip always advertises exactly what selecting it will show.
        counts: dict[str, int] = {}
        for row in rows:
            name = str(row.get("phase") or row.get("status") or "unknown")
            counts[name] = counts.get(name, 0) + 1
        wanted = (status or "").strip().casefold()
        if wanted and wanted != "all":
            rows = [
                row
                for row in rows
                if str(row.get("phase") or row.get("status") or "").casefold() == wanted
            ]
        start = page * page_size
        # Copies again: queue_covers writes the posters into the rows it gets.
        visible = [dict(row) for row in rows[start : start + page_size]]
        result = {
            "jobs": await queue_covers(visible),
            "total": len(rows),
            "counts": counts,
            "page": page,
            "page_size": page_size,
        }
        if len(_queue_pages) >= 64:
            _queue_pages.clear()
        _queue_pages[view] = (snapshot.built_at, result)
        return result

    @app.post("/api/anime/library/remove")
    async def anime_library_remove(req: dict) -> dict:
        """Delete a show from the library, remove its torrents, and blacklist it.

        The show is looked up here from its card key, never taken as paths from
        the request: what gets deleted is decided by the library itself. A
        collection is its own folder; every AniList entry of it is blacklisted --
        unless ``blacklist`` is false: then its files go and the automation stops
        following it, but new releases of it can still be found and taken.
        """
        from bankai.web import anime_collections, anime_files, library_walk

        key = str(req.get("key") or "").strip()
        if not key:
            raise HTTPException(status_code=422, detail="key is required")
        blacklist = req.get("blacklist") is not False

        async def remove(action: Any) -> dict:
            action.detail = "Finding the show's folders"
            listing = await _anime_library_payload(show=key, include_entries=False, rescan=True)
            show = next(iter(listing.get("shows") or []), None)
            if show is None:
                raise ValueError("show not found in the library")
            root = Path(listing["root"])
            folders = [root / name for name in show.get("folders") or [] if name]
            entries = [int(aid) for aid in show.get("anilist_ids") or []]
            action.detail = ("Blacklisting it and deleting " if blacklist else "Deleting ") + (
                f"{len(folders)} folder" + ("" if len(folders) == 1 else "s")
            )
            if blacklist:
                result = await erai_mod.blacklist_show(
                    title=str(show.get("title") or key),
                    source_title=str(show.get("source_title") or show.get("title") or ""),
                    anilist_ids=entries,
                    folders=folders,
                )
            else:
                # Only off the disk: not blacklisted, but no longer followed
                # either, or the card would stay behind as an empty one.
                result = await asyncio.to_thread(
                    erai_mod._delete_series_files, delete_files=True, extra_folders=folders, extra_files=None
                )

                def unfollow() -> None:
                    with erai_mod._STATE_LOCK:
                        state = erai_mod._load_state()
                        for aid in entries:
                            state.get("anime", {}).pop(str(aid), None)
                        erai_mod._save_state(state)

                await asyncio.to_thread(unfollow)

            def forget() -> None:
                # Gone from disk: out of the index, and the collection with it.
                with anime_files.editing() as rows:
                    for rel in [rel for rel, pairs in rows.items() if pairs[0][0] in entries]:
                        if not anime_files.existing(rel):
                            del rows[rel]
                if show.get("collection_id") is not None:
                    with anime_collections.editing() as store:
                        store.collections.pop(int(show["collection_id"]), None)

            await asyncio.to_thread(forget)
            library_walk.mark_stale()
            return {**result, "anilist_id": show.get("anilist_id")}

        return await _run_action(
            req, kind="remove", title=("Remove and blacklist: " if blacklist else "Remove: ") + _label(req, key),
            path="/api/anime/library/remove", work=remove,
        )

    @app.post("/api/anime/library/episodes/delete")
    async def anime_library_delete_episodes(req: dict) -> dict:
        """Delete episode files of one library show, with their subtitle sidecars.

        The paths only pick among the files the library itself lists under the
        show; a path it does not list is refused rather than deleted.
        """
        from bankai.web import anime_files, library_walk

        key = str(req.get("key") or "").strip()
        wanted = {str(raw) for raw in req.get("paths") or [] if str(raw).strip()}
        if not key or not wanted:
            raise HTTPException(status_code=422, detail="key and paths are required")
        listing = await _anime_library_payload(show=key)
        episodes = {
            str(row["path"]): row
            for show in listing.get("shows") or []
            for row in show.get("episodes") or []
            if row.get("path") and not row.get("missing")
        }
        unknown = sorted(wanted - set(episodes))
        if unknown:
            raise HTTPException(
                status_code=404, detail="not an episode of this show: " + Path(unknown[0]).name
            )

        def files_with_sidecars() -> list[Path]:
            files: list[Path] = []
            for raw in sorted(wanted):
                path = Path(raw)
                files.append(path)
                with suppress(OSError):
                    files.extend(
                        sidecar
                        for sidecar in path.parent.iterdir()
                        if sidecar.name.startswith(path.stem + ".")
                        and sidecar.suffix.casefold() in {".ass", ".ssa", ".srt", ".sub", ".vtt", ".nfo"}
                    )
            return files

        result = await asyncio.to_thread(
            erai_mod._delete_series_files,
            english_title="",
            delete_files=True,
            extra_folders=None,
            extra_files=await asyncio.to_thread(files_with_sidecars),
        )
        for raw in wanted:
            # A staged copy keeps a tombstone, as in the movie library.
            if episodes[raw].get("staged"):
                review_mod.set_stage(raw, "deleted")
            rel = anime_files.key(raw)
            if rel is not None and not await asyncio.to_thread(anime_files.existing, rel):
                await asyncio.to_thread(anime_files.forget, raw)
        library_walk.mark_stale()
        return result

    def _approved_upgrades(req: dict) -> dict[str, list[str]]:
        raw = req.get("approved")
        if not isinstance(raw, dict) or not raw:
            raise HTTPException(status_code=422, detail="approve the replacements first (approved: {info_hash: [paths]})")
        return {str(key): [str(path) for path in paths or []] for key, paths in raw.items()}

    @app.post("/api/anime/library/upgrade-hevc/preview")
    async def anime_library_upgrade_hevc_preview(req: dict) -> dict:
        """What an HEVC upgrade of one show would download and replace, file by file; nothing is queued."""
        anilist_ids = [int(aid) for aid in req.get("anilist_ids") or [] if str(aid).isdigit()]
        if not anilist_ids:
            raise HTTPException(status_code=422, detail="anilist_ids are required")
        try:
            return await erai_mod.upgrade_show_to_hevc(anilist_ids, queue=False)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/anime/library/upgrade-hevc")
    async def anime_library_upgrade_hevc(req: dict) -> dict:
        """Queue the approved HEVC replacements for one show's published AVC episodes."""
        anilist_ids = [int(aid) for aid in req.get("anilist_ids") or [] if str(aid).isdigit()]
        if not anilist_ids:
            raise HTTPException(status_code=422, detail="anilist_ids are required")
        approved = _approved_upgrades(req)
        try:
            return await erai_mod.upgrade_show_to_hevc(anilist_ids, approved=approved)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    async def _missing_releases(key: str) -> tuple[dict, list[dict]]:
        """A show, and what the background search found for its missing episodes."""
        from bankai.web import anime_missing

        listing = await _anime_library_payload(show=key)
        show = next(iter(listing.get("shows") or []), None)
        if show is None:
            raise HTTPException(status_code=404, detail="show not found in the library")
        state = await asyncio.to_thread(erai_mod.state_for_reading)
        items = await asyncio.to_thread(anime_missing.releases_for, show.get("episodes") or [], state)
        # A blacklisted entry is never downloaded again, whatever was found for it.
        blocked = erai_mod._policy_anilist_ids(await asyncio.to_thread(erai_mod._load_policies))
        return show, [item for item in items if item["anilist_id"] not in blocked]

    @app.get("/api/anime/library/missing")
    async def anime_library_missing(key: str = Query(..., min_length=1)) -> dict:
        """The releases found for one show's missing episodes; a batch once, with the episodes it covers."""
        show, items = await _missing_releases(key)
        return {"key": show["key"], "items": items}

    @app.post("/api/anime/library/missing/download")
    async def anime_library_missing_download(req: dict) -> dict:
        """Queue the picked releases of a show's missing episodes, straight into the library.

        The hashes only pick among what the search found for this show's
        missing episodes; one it did not find is refused rather than queued.
        Each goes as the drawer's own download of a missing episode does.
        """
        key = str(req.get("key") or "").strip()
        wanted = {str(raw).strip().casefold() for raw in req.get("info_hashes") or [] if str(raw).strip()}
        if not key or not wanted:
            raise HTTPException(status_code=422, detail="key and info_hashes are required")
        _show, items = await _missing_releases(key)
        by_hash = {item["info_hash"]: item for item in items}
        unknown = sorted(wanted - set(by_hash))
        if unknown:
            raise HTTPException(status_code=404, detail="not a release found for this show: " + unknown[0])
        return await _queue_missing_releases([by_hash[info_hash] for info_hash in by_hash if info_hash in wanted])

    async def _queue_missing_releases(items: list[dict]) -> dict:
        """Queue releases found for missing episodes, each as the drawer's own download of one goes."""
        from bankai.web import anime_missing

        try:
            return await anime_missing.queue_releases(items)
        except LookupError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    # -- Every show at once: "Upgrade all" and "Download all available" -------

    async def _bulk_plan(kind: str) -> list[dict]:
        """What the library's bulk action would take, a row per show, before anything is queued.

        ``upgrade``: the AVC episodes a search found an HEVC release with
        German subtitles for -- the shows' "Upgrade for N". ``missing``: the
        releases found for missing episodes -- the shows' "N available".
        Blacklisted shows are left out of both.
        """
        from bankai.web import anime_missing

        listing = await _anime_library_payload(episodes=True)
        state = await asyncio.to_thread(erai_mod.state_for_reading)
        blocked = erai_mod._policy_anilist_ids(await asyncio.to_thread(erai_mod._load_policies))
        upgrading = erai_mod.upgrading_episodes(state)
        checked = await asyncio.to_thread(erai_mod.hevc_checked)
        plan: list[dict] = []
        for show in listing.get("shows") or []:
            if show.get("blacklisted") or show.get("unmatched"):
                continue
            rows = show.get("episodes") or []
            items: list[dict] = []
            if kind == "upgrade":
                wanted = [
                    row for row in rows
                    if row.get("codec") == "avc" and not row.get("german_dub") and not row.get("missing")
                    and (key := (row.get("anilist_id"), row.get("anilist_episode"))) not in upgrading
                    and checked.get(key, (0.0, False))[1]  # type: ignore[arg-type]
                ]
                episodes = [
                    {name: row.get(name) for name in ("anilist_id", "anilist_episode", "season", "season_number", "episode")}
                    for row in wanted
                ]
            else:
                items = [
                    item for item in await asyncio.to_thread(anime_missing.releases_for, rows, state)
                    if item["anilist_id"] not in blocked
                ]
                episodes = [row for item in items for row in item["episodes"]]
            if not episodes:
                continue
            plan.append(
                {
                    "key": show["key"],
                    "title": show["title"],
                    "poster_url": show.get("poster_url"),
                    "anilist_ids": sorted({int(row["anilist_id"]) for row in episodes if row.get("anilist_id")}),
                    "episodes": episodes,
                    "downloads": len(items),
                    "size_bytes": sum(int(item.get("size_bytes") or 0) for item in items),
                    "items": items,
                }
            )
        return sorted(plan, key=lambda row: row["title"].casefold())

    def _bulk_kind(kind: str) -> str:
        if kind not in {"upgrade", "missing"}:
            raise HTTPException(status_code=422, detail="kind is upgrade or missing")
        return kind

    @app.get("/api/anime/library/bulk")
    async def anime_library_bulk(kind: str = Query(...)) -> dict:
        """The shows and episodes "Upgrade all" or "Download all available" would take; nothing is queued."""
        plan = await _bulk_plan(_bulk_kind(kind))
        shows = [{k: v for k, v in row.items() if k != "items"} for row in plan]
        if kind == "upgrade":
            # What each would replace, as a look found it; None: the dialog looks again for that show.
            for row in shows:
                row["plans"] = await asyncio.to_thread(erai_mod.stored_hevc_plans, row["anilist_ids"])
        return {"kind": kind, "shows": shows}

    @app.post("/api/anime/library/bulk")
    async def anime_library_bulk_run(req: dict) -> dict:
        """Queue what the bulk plan holds for the confirmed shows, in the background.

        The keys only pick among the shows the plan lists; the plan is worked
        out afresh, so an episode queued since the dialog opened is not taken twice.
        """
        kind = _bulk_kind(str(req.get("kind") or ""))
        keys = {str(raw) for raw in req.get("keys") or [] if str(raw).strip()}
        if not keys:
            raise HTTPException(status_code=422, detail="keys are required")
        approved = _approved_upgrades(req) if kind == "upgrade" else {}

        async def work(action: Any) -> dict:
            plan = [row for row in await _bulk_plan(kind) if row["key"] in keys]
            total: dict[str, Any] = {"ok": True, "shows": len(plan), "queued": 0, "failed": []}
            for index, row in enumerate(plan, start=1):
                action.detail = f"{index}/{len(plan)}: {row['title']}"
                try:
                    if kind == "upgrade":
                        result = await erai_mod.upgrade_show_to_hevc(row["anilist_ids"], approved=approved)
                        for name in ("queued", "downloads", "no_replacement", "changed"):
                            total[name] = total.get(name, 0) + int(result.get(name) or 0)
                    else:
                        result = await _queue_missing_releases(row["items"])
                        for name in ("queued", "duplicates", "episodes"):
                            total[name] = total.get(name, 0) + int(result.get(name) or 0)
                except RuntimeError:
                    raise  # qBittorrent is down: every show after this one would fail too
                except Exception as exc:
                    log.warning("Bulk %s of %s failed: %s", kind, row["title"], exc)
                    total["failed"].append(row["title"])
            return total

        title = "Upgrade all to HEVC" if kind == "upgrade" else "Download all available episodes"
        return await _run_action(req, kind=f"bulk-{kind}", title=title, path="/api/anime/library/bulk", work=work)

    def _episodes_on_disk() -> Callable[[int], int]:
        """How far each entry's files go, for the graph's counts and the Season 00 blocks."""
        from bankai.web import anime_files

        held = anime_files.by_entry(anime_files.load())
        return lambda aid: len(held.get(aid, {}))

    async def _collection_graph(cid: int | None, *, root_aid: int | None = None) -> dict:
        """A collection's graph -- or an entry's in none -- or a 404 / 409."""
        from bankai.web import anime_collections

        store = await asyncio.to_thread(anime_collections.load)
        if cid is not None and cid not in store.collections:
            raise HTTPException(status_code=404, detail="there is no such collection")
        counted = await asyncio.to_thread(_episodes_on_disk)
        try:
            return await asyncio.to_thread(
                anime_collections.graph, store, cid, root_aid=root_aid, episodes_on_disk=counted
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    async def _collection_change(change: Callable[[Any], Any]) -> dict:
        """Change the collections, then lay the ones changed out again on disk.

        ``change`` gets the store, under the state lock, and returns what to
        answer and the collections it changed.
        """
        from bankai.web import anime_collections, anime_layout, library_walk

        def apply() -> tuple[Any, set[int]]:
            with anime_collections.editing() as store:
                answer, changed = change(store)
                for cid in changed:
                    if cid in store.collections:
                        anime_collections.settle_specials(store.collections[cid])
                return answer, changed

        try:
            answer, changed = await asyncio.to_thread(apply)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        layout: dict = {}
        try:
            layout = await anime_layout.relayout(set(changed), label="collection")
        except Exception as exc:
            log.warning("Could not lay the changed collections out: %s", exc)
        if layout.get("moved"):
            library_walk.mark_stale()
        snaps["anime_library"].invalidate()
        return {"ok": True, "result": answer, "moved": layout.get("moved", 0)}

    def _picked(req: dict, field_name: str = "anilist_id") -> int:
        raw = req.get(field_name)
        if not str(raw or "").isdigit():
            raise HTTPException(status_code=422, detail=f"{field_name} is required")
        return int(raw)

    def _with_files() -> set[int]:
        from bankai.web import anime_files

        return set(anime_files.by_entry(anime_files.load()))

    @app.post("/api/anime/collections/title")
    async def anime_collection_title(req: dict) -> dict:
        """Name and picture a collection after one of its entries, as the library card asks."""
        from bankai.web import anime_collections

        key = str(req.get("key") or "").strip()
        if not key:
            raise HTTPException(status_code=422, detail="key and anilist_id are required")
        aid = _picked(req)
        listing = await _anime_library_payload(show=key)
        show = next((row for row in listing.get("shows") or [] if row.get("collection_id")), None)
        if show is None or aid not in {row["anilist_id"] for row in show.get("collection_entries") or []}:
            raise HTTPException(status_code=404, detail="that entry is not one of this collection's")
        cid = int(show["collection_id"])

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.set_title(store, cid, aid)
            return anime_collections.name(store.collections[cid]), {cid}

        result = await _collection_change(change)
        return {"ok": True, "name": result["result"], "anilist_id": aid}

    @app.get("/api/anime/entries/{aid}/graph")
    async def anime_entry_graph(aid: int) -> dict:
        """An entry in no collection, and what it is related to."""
        return await _collection_graph(None, root_aid=aid)

    @app.post("/api/anime/entries/{aid}/move")
    async def anime_entry_move(aid: int, req: dict) -> dict:
        """An entry in no collection into one of the collections it is related to."""
        from bankai.web import anime_collections

        graph = await _collection_graph(None, root_aid=aid)
        target = _picked(req, "collection_id")
        if target not in {node["collection_id"] for node in graph["nodes"] if node["collection_id"]}:
            raise HTTPException(status_code=422, detail="that collection is not related to this entry")

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.include(store, target, aid)
            return target, {target}

        return await _collection_change(change)

    @app.get("/api/anime/collections/{cid}/graph")
    async def anime_collection_graph(cid: int) -> dict:
        """A collection's entries and the entries related to them, as nodes and edges."""
        return await _collection_graph(cid)

    @app.post("/api/anime/collections/{cid}/split")
    async def anime_collection_split(cid: int, req: dict) -> dict:
        """Entries of a collection into a new one of their own."""
        from bankai.web import anime_collections

        graph = await _collection_graph(cid)
        wanted = {int(aid) for aid in req.get("anilist_ids") or [] if str(aid).isdigit()}
        members = {node["anilist_id"] for node in graph["nodes"] if node["in_collection"]}
        if not wanted or not wanted <= members:
            raise HTTPException(status_code=422, detail="pick entries of this collection to split off")
        if wanted == members:
            raise HTTPException(status_code=422, detail="that is the whole collection; nothing would be split")

        def change(store: Any) -> tuple[Any, set[int]]:
            new = anime_collections.split(store, cid, sorted(wanted))
            return new, {cid, new}

        return await _collection_change(change)

    @app.post("/api/anime/collections/{cid}/exclude")
    async def anime_collection_exclude(cid: int, req: dict) -> dict:
        """One entry out of a collection: with files, into one of its own; without, into none."""
        from bankai.web import anime_collections

        graph = await _collection_graph(cid)
        aid = _picked(req)
        members = {node["anilist_id"] for node in graph["nodes"] if node["in_collection"]}
        if aid not in members or members == {aid}:
            raise HTTPException(status_code=422, detail="that entry is not one this collection can lose")
        with_files = await asyncio.to_thread(_with_files)

        def change(store: Any) -> tuple[Any, set[int]]:
            new = anime_collections.exclude(store, cid, [aid], with_files=with_files)
            return new, {cid} | ({new} if new is not None else set())

        return await _collection_change(change)

    @app.post("/api/anime/collections/{cid}/include")
    async def anime_collection_include(cid: int, req: dict) -> dict:
        """Pull a related entry into a collection."""
        from bankai.web import anime_collections

        graph = await _collection_graph(cid)
        aid = _picked(req)
        nodes = {node["anilist_id"]: node for node in graph["nodes"] if not node["in_collection"]}
        if aid not in nodes:
            raise HTTPException(status_code=422, detail="that entry is not related to this collection")
        source = nodes[aid].get("collection_id")

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.include(store, cid, aid)
            return aid, {cid} | ({source} if source else set())

        return await _collection_change(change)

    @app.post("/api/anime/collections/{cid}/merge")
    async def anime_collection_merge(cid: int, req: dict) -> dict:
        """Every entry of another collection into this one."""
        from bankai.web import anime_collections

        await _collection_graph(cid)
        other = _picked(req, "other_id")

        def change(store: Any) -> tuple[Any, set[int]]:
            return anime_collections.merge(store, cid, other), {cid}

        return await _collection_change(change)

    @app.post("/api/anime/collections/{cid}/title")
    async def anime_collection_title_entry(cid: int, req: dict) -> dict:
        """Name and picture a collection after one of its entries; its seasons follow that entry's chain."""
        from bankai.web import anime_collections

        graph = await _collection_graph(cid)
        aid = _picked(req)
        if not any(row["anilist_id"] == aid and row["in_collection"] for row in graph["nodes"]):
            raise HTTPException(status_code=422, detail="only an entry of this collection can name it")

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.set_title(store, cid, aid)
            return anime_collections.name(store.collections[cid]), {cid}

        return await _collection_change(change)

    @app.post("/api/anime/collections/{cid}/arrange")
    async def anime_collection_arrange(cid: int, req: dict) -> dict:
        """Arrange a collection's seasons by hand -- a movie appended to the season it ends,
        seasons reordered -- or (``reset``) let the sequel chain decide again."""
        from bankai.web import anime_collections

        await _collection_graph(cid)
        if req.get("reset"):
            seasons, specials = None, None
        else:
            try:
                seasons = [[int(aid) for aid in season] for season in req.get("seasons") or []]
                specials = [int(aid) for aid in req.get("specials") or []]
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=422, detail="seasons and specials are lists of AniList ids") from exc

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.arrange(store, cid, seasons, specials)
            return anime_collections.plan(store.collections[cid], store=store).arrangement(), {cid}

        return await _collection_change(change)

    @app.get("/api/anime/collections/{cid}/arcs")
    async def anime_collection_arcs(cid: int) -> dict:
        """A collection's seasons that can be split into arcs, their arcs, and suggestions."""
        from bankai.web import anime_arcs

        try:
            return await asyncio.to_thread(anime_arcs.overview, cid)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/anime/collections/{cid}/arcs")
    async def anime_collection_set_arcs(cid: int, req: dict) -> dict:
        """Split an entry that is a season of its own into named arcs, each a season, the episodes
        keeping their numbers: ``{"anilist_id", "arcs": [{"from", "name"}]}``; [] puts it back whole.
        The files move into their seasons at once."""
        from bankai.web import anime_arcs, anime_collections

        try:
            aid = int(req["anilist_id"])
            arcs = [(int(arc["from"]), str(arc.get("name") or "")) for arc in req.get("arcs") or []]
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="anilist_id and arcs [{from, name}] are required") from exc

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.set_arcs(store, cid, aid, arcs)
            return {"ok": True}, {cid}

        answer = await _collection_change(change)
        return {**answer, **await asyncio.to_thread(anime_arcs.overview, cid)}

    @app.post("/api/anime/library/assign")
    async def anime_library_assign(req: dict) -> dict:
        """Files of one card become episodes of an AniList entry -- or (``anilist_id`` null) of none.

        For what no whole-entry rematch can do: eight OVA files in one folder
        that are three AniList entries. The paths only pick among the episode
        files the library itself lists on the card.
        """
        from bankai.web import anime_files

        key = str(req.get("key") or "").strip()
        paths = [str(raw) for raw in req.get("paths") or [] if str(raw).strip()]
        if not key or not paths:
            raise HTTPException(status_code=422, detail="key and paths are required")
        listing = await _anime_library_payload(show=key)
        listed = {
            str(row["path"])
            for show in listing.get("shows") or []
            for row in show.get("episodes") or []
            if row.get("path") and not row.get("missing")
        }
        unknown = [raw for raw in paths if raw not in listed]
        if unknown:
            raise HTTPException(status_code=404, detail="not an episode of this show: " + Path(unknown[0]).name)
        if req.get("anilist_id") is None:
            for raw in paths:
                await asyncio.to_thread(anime_files.forget, raw)
            snaps["anime_library"].invalidate()
            return {"ok": True, "unmatched": len(paths)}
        entry = await _anilist_entry(req.get("anilist_id"))
        episodes = req.get("episodes")
        if episodes is not None:
            if not isinstance(episodes, list) or len(episodes) != len(paths) or not all(
                str(number).isdigit() and int(number) > 0 for number in episodes
            ):
                raise HTTPException(status_code=422, detail="one positive episode number per file")
            numbers = [int(number) for number in episodes]
        else:
            from bankai.processor.anime import episode_number
            from bankai.torrent.matcher import parse_se

            numbers = []
            for raw in paths:
                numbered = parse_se(Path(raw).name)
                number = numbered[1] if numbered else episode_number(Path(raw).name)
                if not number:
                    raise HTTPException(status_code=422, detail=f"no episode number in {Path(raw).name}")
                numbers.append(int(number))

        def assign() -> int:
            with anime_files.editing() as rows:
                for raw, number in zip(paths, numbers, strict=True):
                    rel = anime_files.key(raw)
                    if rel is not None:
                        rows[rel] = [(entry.id, number)]
            return len(paths)

        assigned = await asyncio.to_thread(assign)
        layout = await _relayout_entries({entry.id})
        return {"ok": True, "assigned": assigned, "moved": layout.get("moved", 0), "anilist_id": entry.id}

    @app.post("/api/anime/collections/{cid}/name")
    async def anime_collection_name(cid: int, req: dict) -> dict:
        """Name a collection by hand -- its folder and Jellyfin's show follow -- or (null) by AniList again."""
        from bankai.web import anime_collections

        await _collection_graph(cid)
        raw = req.get("name")
        name = str(raw).strip()[:200] if raw is not None else None

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.set_name(store, cid, name)
            return anime_collections.name(store.collections[cid]), {cid}

        result = await _collection_change(change)
        return {**result, "name": result["result"]}

    @app.post("/api/anime/collections/{cid}/season-name")
    async def anime_season_name(cid: int, req: dict) -> dict:
        """Name the season an entry opens by hand: ``{"anilist_id": 1, "name": "..."}``; an empty
        or null name gives it its entry's name again. The tab and Jellyfin's season follow."""
        from bankai.web import anime_collections

        await _collection_graph(cid)
        try:
            aid = int(req.get("anilist_id"))
        except (TypeError, ValueError) as error:
            raise HTTPException(status_code=422, detail="anilist_id is the entry the season opens with") from error
        raw = req.get("name")

        def change(store: Any) -> tuple[Any, set[int]]:
            anime_collections.name_season(store, cid, aid, None if raw is None else str(raw))
            return store.collections[cid].season_names.get(aid), {cid}

        result = await _collection_change(change)
        return {**result, "name": result["result"]}

    async def _artwork_target(cid: int) -> tuple[Any, Any]:
        """A collection and its plan, for its artwork; a 404 when there is no such collection."""
        from bankai.web import anime_collections, anime_files

        store = await asyncio.to_thread(anime_collections.load)
        row = store.collections.get(cid)
        if row is None:
            raise HTTPException(status_code=404, detail="there is no such collection")
        held = anime_files.by_entry(await asyncio.to_thread(anime_files.load))
        plan = anime_collections.plan(
            row, episodes_on_disk=lambda aid: max(held.get(aid, {0: []}), default=0), store=store
        )
        return row, plan

    @app.get("/api/anime/collections/{cid}/artwork")
    async def anime_collection_artwork(cid: int, refresh: bool = False) -> dict:
        """Each artwork slot of a collection: its picture now, chosen by hand or not, and what it can show.

        TMDB's artwork is fetched here when not kept yet, so the dialog offers
        it at once rather than after the maintenance pass gets to the show.
        """
        from bankai.metadata import animelists, tmdb
        from bankai.web import anime_artwork

        row, plan = await _artwork_target(cid)
        if not animelists.ids_all():
            await animelists.refresh()
        if get_settings().anime.artwork_tmdb and tmdb.configured():
            for (kind, tmdb_id), seasons in anime_artwork.wanted(row, plan).items():
                await tmdb.ensure(kind, tmdb_id, seasons, force=refresh)
        return {
            "collection_id": cid,
            "tmdb": get_settings().anime.artwork_tmdb and tmdb.configured(),
            "tmdb_error": dict(tmdb.last_error) or None,
            "slots": await asyncio.to_thread(anime_artwork.panel, cid, row, plan),
        }

    @app.post("/api/anime/collections/{cid}/artwork")
    async def anime_collection_artwork_choose(cid: int, req: dict) -> dict:
        """Choose a slot's picture by its URL (null: automatic again); it is downloaded into the library at once."""
        from bankai.web import anime_artwork, anime_layout

        row, plan = await _artwork_target(cid)
        slot = str(req.get("slot") or "")
        slots = {item["slot"] for item in await asyncio.to_thread(anime_artwork.panel, cid, row, plan)}
        if slot not in slots:
            raise HTTPException(status_code=422, detail="no such artwork slot for this show")
        url = str(req.get("url") or "").strip() or None
        if url is not None and (urlparse(url).scheme not in {"http", "https"} or not urlparse(url).hostname):
            raise HTTPException(status_code=422, detail="the picture must be an http(s) URL")
        await asyncio.to_thread(anime_artwork.choose, cid, slot, url)
        # Only the pictures change: the layout writes them into the show's folders.
        result = await anime_layout.relayout({cid}, label="artwork")
        snaps["anime_library"].invalidate()
        return {"ok": True, "pictures": result.get("pictures", 0)}

    async def _relayout_entries(aids: set[int]) -> dict:
        """Entries just matched by hand: into their collections, and their files into place."""
        from bankai.web import anime_collections, anime_layout, library_walk

        await anime_layout.ensure_metadata(aids)

        def regroup() -> set[int]:
            with anime_collections.editing() as store:
                anime_collections.join(sorted(aids), store)
                cids = {store.collection_of(aid).id for aid in aids if store.collection_of(aid)}
                for cid in cids:
                    anime_collections.settle_specials(store.collections[cid])
                return cids

        cids = await asyncio.to_thread(regroup)
        result = await anime_layout.relayout(cids, label="match")
        library_walk.mark_stale()
        snaps["anime_library"].invalidate()
        return result

    @app.post("/api/anime/library/match")
    async def anime_library_match(req: dict) -> dict:
        """The files of an Unmatched card become one AniList entry's episodes, and move into place.

        The folders only pick among the files the library itself shows on an
        Unmatched card; the episode is the number in each file's name.
        """
        from bankai.web.anime_library import match_files

        folders = {str(name) for name in req.get("folders") or [] if str(name).strip()}
        if not folders:
            raise HTTPException(status_code=422, detail="folders and anilist_id are required")
        entry = await _anilist_entry(req.get("anilist_id"))
        listing = await _anime_library_payload(include_entries=True)
        unmatched = {name for row in listing.get("shows") or [] if row.get("unmatched") for name in row["folders"]}
        if not folders <= unmatched:
            raise HTTPException(status_code=422, detail="only the folders of an Unmatched card can be matched")
        from bankai.web import anime_files

        index = await asyncio.to_thread(anime_files.load)
        paths = [
            Path(row["path"])
            for row in listing.get("entries") or []
            if row["series"] in folders and (anime_files.key(row["path"]) or "") not in index
        ]
        result = await asyncio.to_thread(match_files, paths, entry.id)
        layout = await _relayout_entries({entry.id}) if result["matched"] else {}
        return {"ok": True, "anilist_id": entry.id, **result, "moved": layout.get("moved", 0)}

    @app.post("/api/anime/library/verify")
    async def anime_library_verify(req: dict) -> dict:
        """A show's files checked next by the episode check (see anime_verify), whatever they say now."""
        from bankai.web import anime_files, anime_verify

        key = str(req.get("key") or "").strip()
        if not key:
            raise HTTPException(status_code=422, detail="key is required")
        listing = await _anime_library_payload(show=key)
        rels = [
            rel
            for show in listing.get("shows") or []
            for row in show.get("episodes") or []
            if row.get("path") and not row.get("missing") and not row.get("staged")
            and (rel := anime_files.key(row["path"]))
        ]
        if not rels:
            raise HTTPException(status_code=422, detail="this show has no files in the library to check")
        queued = await asyncio.to_thread(anime_verify.ask_first, rels)
        webjobs.soon("anime_verify")
        return {"ok": True, "queued": queued}

    @app.post("/api/anime/library/verify/confirm")
    async def anime_library_verify_confirm(req: dict) -> dict:
        """The user's word on files the episode check doubts: ``right`` (default) they are the episodes
        they are filed as, kept while each file stays as it is; false takes that back."""
        from bankai.web import anime_files, anime_verify

        rels = [rel for raw in req.get("paths") or [] if (rel := anime_files.key(str(raw)))]
        if not rels:
            raise HTTPException(status_code=422, detail="paths: library files of the anime root")
        changed = await asyncio.to_thread(anime_verify.confirm, rels, right=req.get("right", True) is not False)
        return {"ok": True, "changed": changed}

    @app.post("/api/anime/library/rematch")
    async def anime_library_rematch(req: dict) -> dict:
        """Every file of one AniList entry becomes another's, episode for episode, and moves into place."""
        from bankai.web.anime_library import rematch_entry

        source = _picked(req, "from_id")
        entry = await _anilist_entry(req.get("to_id"))
        if entry.id == source:
            raise HTTPException(status_code=422, detail="that is the same entry")
        count = await asyncio.to_thread(rematch_entry, source, entry.id)
        if not count:
            raise HTTPException(status_code=422, detail="that entry has no files to rematch")
        layout = await _relayout_entries({entry.id})
        return {"ok": True, "anilist_id": entry.id, "files": count, "moved": layout.get("moved", 0)}

    @app.get("/api/anime/library", response_model=None)
    async def anime_library(
        request: Request,
        show: str | None = None,
        include_entries: bool = False,
        rescan: bool = False,
    ):
        # The grid everyone opens is the ready answer, and so is each show's
        # drawer, made with it. The raw entries and a Rescan are worked out on
        # the spot, and so is a drawer while the grid waits on a change made
        # through the page, so that change shows in it at once.
        if show is None and not include_entries and not rescan:
            return snapshots_mod.response(await snaps["anime_library"].get(), request)
        if show is not None and not include_entries and not rescan:
            from bankai.web.anime_library import _name

            drawer = _drawers["by_name"].get(_name(show)) if snaps["anime_library"].peek() else None
            if drawer is not None:
                return snapshots_mod.encoded_response(drawer, request)
        result = await _anime_library_payload(
            show=show, include_entries=include_entries, rescan=rescan
        )
        if rescan and show is None:
            snaps["anime_library"].invalidate()
        return result

    # Each show's drawer from the last build of the grid, encoded, by its name
    # (``anime_library._name`` of its key). Replaced whole by each build.
    _drawers: dict[str, dict[str, tuple[bytes, bytes | None, str]]] = {"by_name": {}}

    async def _anime_library_payload(
        *,
        show: str | None = None,
        include_entries: bool = False,
        rescan: bool = False,
        drawers: bool = False,
        episodes: bool = False,
    ) -> dict:
        def scan() -> tuple[Path, list[dict]]:
            root = Path(get_settings().transfer.anime_shows_dir)
            entries: list[dict] = []
            if root.exists():
                from bankai.web import library_walk

                # The held tree, kept current by the scheduler: walking the
                # library over 9p on every page load took 10 s and more.
                for entry in library_walk.files([root], rescan=rescan):
                    entry.pop("root", None)
                    entries.append(
                        {**entry, "staged": False, "stage": "transferred", "transfer_status": "done"}
                    )
            # Staging from the held tree too, unless the page asked for a rescan.
            for entry in media_mod.scan_library(held=not rescan):
                state = review_mod.get_state(entry.path)
                if state.stage == "deleted" or not anime_mod.is_nyaa_url(
                    state.torrent_source_url or ""
                ):
                    continue
                entries.append(
                    {
                        "path": entry.path,
                        "rel_path": entry.rel_path,
                        "name": Path(entry.path).name,
                        "series": entry.series or entry.name,
                        "season": f"Season {entry.season:02d}"
                        if entry.season is not None
                        else None,
                        "size": entry.size,
                        "mtime": entry.mtime,
                        "staged": True,
                        "stage": state.stage,
                        "transfer_status": state.transfer_status,
                    }
                )
            entries.sort(key=lambda item: (item["series"].casefold(), item["rel_path"].casefold()))
            return root, entries

        root, entries = await asyncio.to_thread(scan)
        from bankai.web.anime_library import group_shows

        shows = await group_shows(
            entries,
            root,
            include_episodes=show is not None or drawers or episodes,
            only_key=show,
        )
        erai_mod.mark_blacklisted_shows(shows)
        # A blacklisted show with nothing on disk is just a list of episodes
        # that will never come; the card is kept while any file of it remains --
        # the library shows everything its folders hold, blacklisted or not.
        shows = [
            row
            for row in shows
            if not row.get("blacklisted")
            or row.get("downloaded_count") or row.get("staged_count") or row.get("episode_count") or row.get("size")
        ]
        if drawers:
            # Every episode is worked out for the grid anyway, so each drawer
            # costs only its encoding here, and opening one becomes a lookup.
            from bankai.web.anime_library import _name

            def encode() -> dict[str, tuple[bytes, bytes | None, str]]:
                return {
                    _name(row["key"]): snapshots_mod.encode_plain(
                        {"root": str(root), "entries": [], "shows": [row]}
                    )
                    for row in shows
                }

            _drawers["by_name"] = await asyncio.to_thread(encode)
            shows = [{**row, "episodes": []} for row in shows]
        # One show can span several folders, so its entries are the ones
        # belonging to any folder behind the card rather than to its name.
        folders = {name for row in shows for name in row.get("folders", [])}
        visible_entries = (
            entries
            if include_entries and show is None
            else [row for row in entries if row["series"] in folders]
            if include_entries
            else []
        )
        return {"root": str(root), "entries": visible_entries, "shows": shows}

    def _anime_library_inputs() -> tuple:
        from bankai.web import library_walk

        return (library_walk.generation(), _anime_library_files(), _anilist_stamp())

    _anime_library_files = _anime_state_files(
        "erai_series_policies.json",
        "anime_codecs.json",
        "anime_files.json",
        "anime_collections.json",
        "anime_hevc_checks.json",
        "anime_missing_checks.json",
        "anime_artwork.json",
        "review.json",
    )
    snaps.add(
        "anime_library",
        functools.partial(_anime_library_payload, drawers=True),
        inputs=_anime_library_inputs,
        tags={"anime"},
        # The worker rewrites the release state every few seconds while it
        # runs, and the grid barely depends on it: a new episode may take
        # two minutes to show. Changes made on the page show at once.
        min_interval=120.0,
        max_age=600.0,
    )

    @app.get("/api/update/status")
    async def update_status() -> dict:
        from bankai.web import updates

        updates.trigger_check()
        return updates.status()

    @app.post("/api/update/check")
    async def update_check() -> dict:
        from bankai.web import updates

        return await asyncio.to_thread(updates.check)

    @app.post("/api/update/apply")
    async def update_apply() -> dict:
        from bankai.web import updates

        try:
            return await asyncio.to_thread(updates.start)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.get("/api/vpn/status")
    def vpn_status() -> dict:
        return _vpn_status()

    @app.post("/api/vpn/connect")
    def vpn_connect() -> dict:
        if get_settings().vpn.control_url:
            # gluetun reconnects by itself, so "connect" asks it to bring the
            # tunnel back up now rather than at its next health check.
            try:
                _gluetun_get("/v1/vpn/status", method="PUT", json_body={"status": "running"})
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"VPN reconnect failed: {exc}") from exc
            return _gluetun_vpn_status()
        try:
            result = _laptop_vpn_command("connect", timeout=75)
        except (OSError, subprocess.SubprocessError) as exc:
            raise HTTPException(status_code=502, detail=f"VPN connection failed: {exc}") from exc
        if result.returncode != 0:
            output = (result.stderr or result.stdout or "NordVPN connect failed").strip()
            raise HTTPException(status_code=502, detail=output[:500])
        return _laptop_vpn_status()

    @app.get("/api/anime/detail")
    async def anime_detail(url: str = Query(...)) -> dict:
        try:
            description, magnet, publisher = await anime_mod.detail(url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            log.warning("Nyaa detail lookup failed for %s: %s", url, exc)
            raise HTTPException(
                status_code=502, detail="Nyaa description could not be loaded"
            ) from exc
        return {"description": description, "magnet_uri": magnet, "publisher": publisher}

    @app.post("/api/anime/download")
    async def anime_download(req: AnimeDownloadRequest) -> dict:
        """Download one Nyaa release as the AniList entry picked for it."""
        from bankai.metadata import anilist

        title = req.release_title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="the release title is required")
        if req.kind not in {"show", "movie"}:
            raise HTTPException(status_code=422, detail="kind must be show or movie")
        if req.episode is not None and req.episode < 1:
            raise HTTPException(status_code=422, detail="episode must be positive")
        if req.kind == "movie" and req.episode is not None:
            raise HTTPException(status_code=422, detail="a movie has no episode")
        from bankai.web import avistaz

        from_nekobt = req.source == "nekobt"
        from_animez = req.source == "animez"
        if from_animez:
            if avistaz.site_of(req.torrent_url) != "animez" or avistaz.site_of(req.detail_url) != "animez":
                raise HTTPException(status_code=422, detail="an AnimeZ download needs its AnimeZ links")
        elif not from_nekobt and (not anime_mod.is_nyaa_url(req.torrent_url) or not anime_mod.is_nyaa_url(req.detail_url)):
            raise HTTPException(
                status_code=422, detail="anime downloads only accept nyaa.si sources"
            )
        if not re.fullmatch(r"[0-9a-fA-F]{40}", req.info_hash.strip()):
            raise HTTPException(status_code=422, detail="invalid info hash")
        if not from_animez and not req.magnet_uri.casefold().startswith(
            f"magnet:?xt=urn:btih:{req.info_hash.casefold()}"
        ):
            raise HTTPException(status_code=422, detail="magnet does not match the Nyaa torrent")
        entry = await anilist.anime(req.anilist_id)
        if entry is None:
            raise HTTPException(status_code=422, detail="AniList has no such anime")
        episode = req.episode
        if req.kind == "show" and episode is None:
            # The release's own number, as the automation reads it, when it is
            # this entry's; a batch has none and numbers each file by its name.
            match = anime_mod.anilist_match(
                title, table=await anilist.index(), mappings=await asyncio.to_thread(erai_mod._load_mappings)
            )
            if match and match["anilist_id"] == entry.id:
                episode = match["episode"]
        return await _enqueue_anime_download(
            entry,
            film_home=req.film_home,
            title=title,
            # The CLI takes a magnet alone when both links are empty.
            torrent_url="" if from_nekobt else req.torrent_url.strip(),
            detail_url="" if from_nekobt else req.detail_url.strip(),
            magnet_uri="" if from_animez else req.magnet_uri.strip(),
            info_hash=req.info_hash.casefold(),
            kind=req.kind,
            episode=episode,
            publish=req.publish,
        )

    async def _enqueue_anime_download(entry: Any, **kwargs: Any) -> dict:
        """Queue one Nyaa release as this AniList entry: the drawer's download and the dialog's."""
        from bankai.web import anime_missing

        return await anime_missing.enqueue_download(entry, **kwargs)

    @app.get("/api/torrent-actions/{job_id}")
    def torrent_action_get(job_id: str) -> dict:
        from bankai.torrent import actions as torrent_actions

        request = torrent_actions.get_request(job_id)
        if request is None:
            raise HTTPException(status_code=404, detail="torrent action not found")
        return request

    @app.post("/api/torrent-actions/{job_id}")
    def torrent_action_choose(job_id: str, req: TorrentChoiceRequest) -> dict:
        from bankai.torrent import actions as torrent_actions

        if req.candidate is not None:
            selected = torrent_actions.choose_candidate(
                job_id,
                req.candidate.model_dump(),
            )
        elif req.magnet_uri:
            magnet = req.magnet_uri.strip()
            if not magnet.casefold().startswith("magnet:?xt=urn:btih:"):
                raise HTTPException(
                    status_code=422, detail="a valid BitTorrent magnet link is required"
                )
            selected = torrent_actions.choose_magnet(job_id, magnet_uri=magnet, title=req.title)
        elif req.candidate_id:
            selected = torrent_actions.choose(job_id, req.candidate_id)
        else:
            raise HTTPException(status_code=422, detail="candidate_id or magnet_uri is required")
        if selected is None:
            raise HTTPException(status_code=404, detail="torrent candidate not found")
        return {"selected": selected, "status": "resuming"}

    @app.get("/api/series/episodes")
    async def series_episodes(
        show: str = Query(...),
        season: int = Query(...),
        site: str | None = Query(None),
    ) -> dict:
        from bankai.backend import list_series_episodes

        result = await list_series_episodes(show, season=season, site=site)
        if result is None:
            return {"found": False, "site": None, "episodes": []}
        return {
            "found": True,
            "site": result.site,
            "query": result.query,
            "episodes": [
                {"season": e.season, "episode": e.episode, "title": e.title, "url": e.url}
                for e in sorted(result.episodes, key=lambda e: e.episode)
            ],
        }

    # ------------------------------------------------------------------
    # Queue / jobs
    # ------------------------------------------------------------------
    async def _compute_sidebar_counts() -> dict:
        """Every sidebar badge, counted from the other tabs' ready answers.

        The sidebar is on every page and every open tab polls it, so it must
        stay cheap: it used to re-read the whole release state for three of
        its counts. Each count is guarded on its own, so a provider being
        unreachable dims one badge rather than emptying the row.
        """
        counts: dict[str, int | None] = {}

        def unfinished(rows: list[dict]) -> int:
            return sum(
                1
                for row in rows
                if str(row.get("status") or "") not in {"done", "failed", "cancelled"}
            )

        with suppress(Exception):
            counts["mas_queue"] = unfinished(await asyncio.to_thread(webjobs.snapshot))
        with suppress(Exception):
            counts["anime_queue"] = unfinished((await snaps["anime_queue_rows"].get()).value)
        with suppress(Exception):
            counts["anime_review"] = len((await snaps["anime_review"].get()).value["items"])
        with suppress(Exception):
            from bankai.web import anime_unsorted

            # Files waiting to be matched are review too.
            waiting = len(await asyncio.to_thread(anime_unsorted.load))
            counts["anime_review"] = (counts.get("anime_review") or 0) + waiting
        with suppress(Exception):
            counts["anime_blacklist"] = len((await snaps["anime_blacklist"].get()).value["items"])
        with suppress(Exception):
            counts["qbittorrent"] = len((await snaps["qbittorrent"].get()).value["items"])
        with suppress(Exception):
            from bankai.web import manga_releases

            counts["manga_review"] = await asyncio.to_thread(manga_releases.review_count)
        with suppress(Exception):
            from bankai.web import mas_releases

            counts["mas_review"] = await asyncio.to_thread(mas_releases.review_count)
        with suppress(Exception):
            from bankai.web import anime_german

            counts["anime_german"] = await asyncio.to_thread(anime_german.review_count)
        return {"counts": counts}

    # -- Erai-raws ---------------------------------------------------------

    def _erai_words(text: str) -> str:
        """A name as its words alone: "Kokurasetai: Ultra" and "Kokurasetai - Ultra" match."""
        return " ".join(re.findall(r"[a-z0-9]+", text.casefold()))

    def _erai_site_rows() -> list[dict]:
        """Every release Erai-raws has listed to bankai, newest first, with bankai's status."""
        from bankai.web import erai_site

        releases = erai_site.load()["releases"]
        state = erai_mod._load_state()
        tracked = state["releases"]
        rows = []
        for info_hash, row in releases.items():
            mine = tracked.get(info_hash) or {}
            # Downloaded once, its episodes another release's since: it may be taken again.
            status = "superseded" if erai_mod.superseded(state, info_hash, mine) else mine.get("status")
            subs = list(row.get("subs") or [])
            name = row.get("name") or row.get("title") or info_hash
            rows.append(
                {
                    "info_hash": info_hash,
                    "name": name,
                    # The file name and Erai's own show title: "Kaguya 3 - 01 ~ 13"
                    # is "Kaguya-sama wa Kokurasetai: Ultra Romantic".
                    "words": _erai_words(f"{name} {row.get('title') or ''}"),
                    # One episode, or a batch's first and last: what it can replace.
                    "episodes": erai_mod._release_range(name),
                    # Erai marks HEVC in the name; a release without the mark is AVC.
                    "codec": "hevc"
                    if erai_mod._is_hevc_title(f"{name} {row.get('title') or ''}")
                    else "avc",
                    "title": row.get("title") or "",
                    "subs": subs,
                    "german": erai_site.GERMAN in subs,
                    "resolution": row.get("res") or "",
                    "size": row.get("size") or "",
                    "category": row.get("category") or "",
                    "published": row.get("published") or 0,
                    "page": row.get("page") or "",
                    # The same torrent as on Nyaa: Erai's feed carries its hash.
                    "magnet": anime_mod.magnet_uri(info_hash, name),
                    "status": status,
                    "reason": mine.get("reason"),
                }
            )
        rows.sort(key=lambda row: -float(row["published"] or 0))
        return rows

    def _erai_site_inputs() -> tuple:
        from bankai.web import erai_site

        return (snapshots_mod.file_stamps(lambda: [erai_site._store()])(), _anime_inputs())

    snaps.add(
        "erai_site_rows",
        lambda: asyncio.to_thread(_erai_site_rows),
        inputs=_erai_site_inputs,
        tags={"anime", "review"},
        min_interval=5.0,
        max_age=300.0,
        encode=False,
    )

    @app.get("/api/anime/erai")
    async def anime_erai(
        q: str | None = None,
        german: str = Query("all", pattern="^(all|yes|no)$"),
        res: str = Query("1080p", pattern="^(all|2160p|1080p|720p|SD)$"),
        codec: str = Query("all", pattern="^(all|hevc|avc)$"),
        kind: str = Query("all", pattern="^(all|airing|encoded|batch|special)$"),
        page: int = Query(0, ge=0),
        page_size: int = Query(100, ge=20, le=200),
    ) -> dict:
        """Erai-raws' own listing of releases, with the subtitle languages it names.

        ``kind`` is what Erai's category says a release is (``erai_site.kinds``):
        an airing single, an encode, a batch, a movie or special.

        A search also asks the site's own search, once an hour per term: the
        site-wide feed only reaches back about eighteen months, and a show's
        older seasons come in that way.
        """
        from bankai.web import erai_site

        term = _erai_words(q or "")
        if len(term) >= 3 and await erai_site.search(term):
            snaps["erai_site_rows"].invalidate()
        rows = (await snaps["erai_site_rows"].get()).value
        empty_show = None
        if term:
            rows = [row for row in rows if term in row["words"]]
            if not rows and len(term) >= 3:
                # The site's search misses some shows its own feed has.
                if await erai_site.fill_show(q or ""):
                    snaps["erai_site_rows"].invalidate()
                    rows = [
                        row
                        for row in (await snaps["erai_site_rows"].get()).value
                        if term in row["words"]
                    ]
                if not rows:
                    empty_show = await erai_site.empty_show(q or "")
        if res != "all":
            rows = [row for row in rows if row["resolution"] == res]
        if german != "all":
            rows = [row for row in rows if row["german"] == (german == "yes")]
        if codec != "all":
            rows = [row for row in rows if row["codec"] == codec]
        if kind != "all":
            rows = [row for row in rows if kind in erai_site.kinds(row["category"])]
        start = page * page_size
        return {
            **erai_site.summary(),
            "total": len(rows),
            "page": page,
            "page_size": page_size,
            "languages": erai_site.LANGUAGES,
            # Nothing found, yet the show has a page on the site: it is empty there.
            "empty_show": empty_show,
            "items": rows[start : start + page_size],
        }

    @app.get("/api/anime/erai/suggest")
    async def anime_erai_suggest(q: str = "") -> dict:
        """Erai-raws' show names for the search's suggestions, from what bankai has read of its feeds;
        another name of a show (English, from the anime-offline-database) finds it too."""
        from bankai.web import erai_site

        return {"items": await asyncio.to_thread(erai_site.suggest, q)}

    _erai_refresh: dict[str, asyncio.Task | None] = {"task": None}

    @app.post("/api/anime/erai/refresh")
    async def anime_erai_refresh() -> dict:
        """Read Erai-raws' feeds now, in the background."""
        from bankai.web import erai_site

        task = _erai_refresh["task"]
        if erai_site.configured() and (task is None or task.done()):
            _erai_refresh["task"] = asyncio.create_task(erai_site.refresh())
        from bankai.web import erai_subs

        return {
            **erai_site.summary(),
            "refreshing": erai_site.configured(),
            # The member login's German subtitle lookups: a refused login says so here.
            "member_subtitles": erai_subs.summary(),
        }

    # -- Dashboard ---------------------------------------------------------

    async def _dashboard_recent() -> dict:
        """The latest arrivals in both libraries, with their cards' posters and titles."""
        from bankai.web import dashboard, library_walk

        s = get_settings()

        def cards_by_folder(cards: list[dict]) -> dict[str, dict]:
            return {folder: card for card in cards for folder in card.get("folders") or []}

        anime_cards: dict[str, dict] = {}
        with suppress(Exception):
            anime_cards = cards_by_folder((await snaps["anime_library"].get()).value["shows"])
        mas_movies: dict[str, dict] = {}
        mas_shows: dict[str, dict] = {}
        with suppress(Exception):
            mas = (await snaps["mas_library"].get()).value
            mas_movies = cards_by_folder(mas["movies"])
            mas_shows = cards_by_folder(mas["shows"])

        def gather() -> dict:
            from bankai.web import encode_library, replaced, track_cleanup

            anime = library_walk.files([s.transfer.anime_shows_dir])
            movies = library_walk.files(list(s.web.server_movie_dirs))
            shows = library_walk.files(list(s.web.server_show_dirs))
            # Files encoded again join the arrivals, marked, by when they were encoded.
            times = encode_library.encoded_times()
            # And files tracks were taken out of (written anew, "Remuxed").
            cleaned = track_cleanup.remuxed()
            # And files a magnet link replaced by hand ("Replaced").
            swapped = replaced.load()

            def newest(rows: list[dict], limit: int) -> list[dict]:
                return sorted(rows, key=lambda row: -row["added_at"])[:limit]

            mas_rows = [
                *dashboard.recent_additions(movies, mas_movies, kind="movie", href="/mas/library"),
                *dashboard.recent_additions(shows, mas_shows, kind="show", href="/mas/library"),
                *dashboard.recent_additions(dashboard.encodes(movies, times), mas_movies, kind="movie", href="/mas/library", encoded=True),
                *dashboard.recent_additions(dashboard.encodes(shows, times), mas_shows, kind="show", href="/mas/library", encoded=True),
                *dashboard.recent_additions(dashboard.remuxes(movies, cleaned), mas_movies, kind="movie", href="/mas/library", change="remuxed"),
                *dashboard.recent_additions(dashboard.remuxes(shows, cleaned), mas_shows, kind="show", href="/mas/library", change="remuxed"),
                *dashboard.recent_additions(dashboard.remuxes(movies, swapped), mas_movies, kind="movie", href="/mas/library", change="replaced"),
                *dashboard.recent_additions(dashboard.remuxes(shows, swapped), mas_shows, kind="show", href="/mas/library", change="replaced"),
            ]
            # Movies & Shows one row per episode too (a film is one row either way), for the Episodes view.
            mas_episodes = [
                *dashboard.recent_additions(movies, mas_movies, kind="movie", href="/mas/library"),
                *dashboard.recent_episodes(shows, mas_shows, href="/mas/library"),
                *dashboard.recent_additions(dashboard.encodes(movies, times), mas_movies, kind="movie", href="/mas/library", encoded=True),
                *dashboard.recent_episodes(dashboard.encodes(shows, times), mas_shows, href="/mas/library", encoded=True),
                *dashboard.recent_additions(dashboard.remuxes(movies, cleaned), mas_movies, kind="movie", href="/mas/library", change="remuxed"),
                *dashboard.recent_episodes(dashboard.remuxes(shows, cleaned), mas_shows, href="/mas/library", change="remuxed"),
                *dashboard.recent_additions(dashboard.remuxes(movies, swapped), mas_movies, kind="movie", href="/mas/library", change="replaced"),
                *dashboard.recent_episodes(dashboard.remuxes(shows, swapped), mas_shows, href="/mas/library", change="replaced"),
            ]
            from bankai.web import manga_releases

            anime_encoded = dashboard.encodes(anime, times)
            anime_remuxed = dashboard.remuxes(anime, cleaned)
            anime_replaced = dashboard.remuxes(anime, swapped)
            return {
                "mas": newest(mas_rows, dashboard.RECENT_LIMIT),
                "mas_episodes": newest(mas_episodes, dashboard.RECENT_EPISODES_LIMIT),
                # Manga and light novels filed, one row per download.
                "manga": dashboard.recent_manga(manga_releases.releases().values(), limit=dashboard.RECENT_EPISODES_LIMIT),
                "anime": newest([
                    *dashboard.recent_additions(anime, anime_cards, kind="show", href="/a/library"),
                    *dashboard.recent_additions(anime_encoded, anime_cards, kind="show", href="/a/library", encoded=True),
                    *dashboard.recent_additions(anime_remuxed, anime_cards, kind="show", href="/a/library", change="remuxed"),
                    *dashboard.recent_additions(anime_replaced, anime_cards, kind="show", href="/a/library", change="replaced"),
                ], dashboard.RECENT_LIMIT),
                # The same, one row per episode, for the page's Episodes view.
                "anime_episodes": newest([
                    *dashboard.recent_episodes(anime, anime_cards, href="/a/library"),
                    *dashboard.recent_episodes(anime_encoded, anime_cards, href="/a/library", encoded=True),
                    *dashboard.recent_episodes(anime_remuxed, anime_cards, href="/a/library", change="remuxed"),
                    *dashboard.recent_episodes(anime_replaced, anime_cards, href="/a/library", change="replaced"),
                ], dashboard.RECENT_EPISODES_LIMIT),
            }

        return await asyncio.to_thread(gather)

    snaps.add(
        "dashboard_recent",
        _dashboard_recent,
        inputs=lambda: (*_mas_inputs(), _encode_stamp(), _track_cleanup_stamp(), _manga_releases_stamp()),
        tags={"anime", "mas", "manga"},
        min_interval=10.0,
        max_age=600.0,
        encode=False,
    )

    async def _qbit_preferences() -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        async with QBittorrentClient() as client:
            return await client.preferences()

    snaps.add(
        "qbit_preferences", _qbit_preferences, tags={"qbit"},
        min_interval=60.0, max_age=300.0, encode=False,
    )

    async def _dashboard_payload() -> dict:
        from bankai.web import dashboard, encode_library

        mas_rows = await asyncio.to_thread(webjobs.snapshot)
        anime_rows = (await snaps["anime_queue_rows"].get()).value
        torrents = None
        with suppress(Exception):
            torrents = (await snaps["qbittorrent"].get()).value["items"]
        preferences: dict = {}
        with suppress(Exception):
            preferences = (await snaps["qbit_preferences"].get()).value
        retry_pending = None
        with suppress(Exception):
            retry_pending = (await snaps["anime_automation"].get()).value.get("retry_pending")
        recent: dict = {"mas": [], "anime": [], "anime_episodes": []}
        with suppress(Exception):
            recent = (await snaps["dashboard_recent"].get()).value
        s = get_settings()
        slots = preferences.get("max_active_downloads")
        threshold = preferences.get("slow_torrent_dl_rate_threshold")  # KiB/s
        slow_threshold = (
            float(threshold) * 1024
            if preferences.get("dont_count_slow_torrents") and isinstance(threshold, (int, float))
            else None
        )
        from bankai.web import actions as actions_mod

        from bankai.web import library_moves

        return dashboard.build(
            actions=actions_mod.listing(),
            mas_rows=mas_rows,
            anime_rows=anime_rows,
            operations=await asyncio.to_thread(webjobs.running_operations),
            automation=await asyncio.to_thread(erai_mod.automation_activity),
            passes=webjobs.scheduled_passes(),
            torrents=torrents,
            download_slots=int(slots) if isinstance(slots, int) and slots > 0 else None,
            slow_threshold=slow_threshold,
            pipeline_slots=s.web.max_concurrent_jobs,
            publish_slots=s.anime.max_concurrent_transfers,
            retry_pending=retry_pending,
            recent=recent,
            encoding=encode_library.lane(),
            moves=library_moves.listing(),
        )

    snaps.add(
        "dashboard",
        _dashboard_payload,
        tags={"anime", "qbit", "movies", "mas", "review"},
        min_interval=1.0,
        max_age=3.0,
    )

    @app.get("/api/dashboard", response_model=None)
    async def dashboard_view(request: Request):
        """Workers and what each is doing, what is due, and what arrived lately."""
        return snapshots_mod.response(await snaps["dashboard"].get(), request)

    @app.get("/api/storage")
    def storage_view() -> dict:
        """Where the disk space goes: the last scan, and whether a new one runs."""
        from bankai.web import storage as storage_mod

        return storage_mod.snapshot()

    @app.post("/api/storage/refresh")
    def storage_refresh() -> dict:
        """Walk every area again now."""
        from bankai.web import storage as storage_mod

        return {"started": storage_mod.refresh()}

    # Built from the others, so it can afford to be rebuilt often.
    snaps.add(
        "sidebar_counts",
        _compute_sidebar_counts,
        tags={"anime", "qbit", "movies", "mas", "review"},
        min_interval=3.0,
        max_age=5.0,
    )

    @app.get("/api/sidebar/counts", response_model=None)
    async def sidebar_counts(request: Request):
        """Every sidebar badge in one call; see _compute_sidebar_counts."""
        return snapshots_mod.response(await snaps["sidebar_counts"].get(), request)

    @app.get("/api/queue")
    def queue_list() -> dict:
        return {"jobs": webjobs.snapshot()}

    @app.post("/api/queue/movie")
    async def queue_movie(req: MovieQueueRequest) -> dict:
        from bankai.backend import BatchMovie, build_movie_args

        # The year MUST come from the exact title the user selected (its TMDB
        # entry) or an explicit user prompt. We deliberately do NOT fuzzy-search
        # by name to guess a year -- that once resolved "Obsession 2026" to
        # a different "Obsession (2019)" and downloaded the wrong movie.
        year = req.year
        if year is None:
            raise HTTPException(status_code=422, detail="year_required")
        source_url = normalize_stream_url(req.url) if req.url else None
        site = req.site
        if source_url:
            try:
                site = _stream_site_from_url(source_url)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        if source_url and site == "filmpalast":
            try:
                mirror_count = await _verify_filmpalast_source(source_url)
            except Exception as exc:
                raise HTTPException(
                    status_code=503,
                    detail="The German source could not be checked. Please try again.",
                ) from exc
            if mirror_count == 0:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "This Filmpalast page no longer has a supported German stream mirror. "
                        "Choose another result or paste a direct German mirror link."
                    ),
                )
        movie = BatchMovie(
            title=req.title,
            german_title=req.german,
            url=source_url,
            year=year,
        )
        args = build_movie_args(movie, site=site)
        return webjobs.enqueue(kind="movie", title=f"{req.title} ({year})", args=args)

    @app.post("/api/queue/show")
    async def queue_show(req: ShowQueueRequest) -> dict:
        from bankai.backend import list_series_episodes

        if req.custom_episodes is not None:
            if not req.custom_episodes:
                raise HTTPException(status_code=400, detail="no custom episodes supplied")
            seen: set[int] = set()
            custom: list[tuple[CustomEpisodeRequest, str, str]] = []
            for ep in req.custom_episodes:
                if ep.episode < 1:
                    raise HTTPException(status_code=400, detail="episode numbers must be positive")
                if ep.episode in seen:
                    raise HTTPException(status_code=400, detail=f"duplicate episode {ep.episode}")
                seen.add(ep.episode)
                source_url = normalize_stream_url(ep.url)
                try:
                    site = _stream_site_from_url(source_url)
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
                custom.append((ep, site, source_url))

            queued: list[dict] = []
            torrent_group = uuid.uuid4().hex
            torrent_group_size = len(custom)
            for ep, site, source_url in sorted(custom, key=lambda item: item[0].episode):
                q = f"{req.show.strip()} S{req.season:02d}E{ep.episode:02d}"
                args = [
                    "run",
                    q,
                    "--url",
                    source_url,
                    "--site",
                    site,
                    "--kind",
                    "episode",
                    "--season",
                    str(req.season),
                    "--episode",
                    str(ep.episode),
                    "--series-title",
                    req.show.strip(),
                    "--torrent-group",
                    torrent_group,
                    "--torrent-group-size",
                    str(torrent_group_size),
                    "--torrent-group-member",
                    f"S{req.season:02d}E{ep.episode:02d}",
                    "--auto",
                ]
                if ep.title:
                    args.extend(["--episode-title", ep.title.strip()])
                queued.append(webjobs.enqueue(kind="show", title=q, args=args))
            return {"queued": queued, "count": len(queued)}

        result = await list_series_episodes(req.show, season=req.season, site=req.site)
        if result is None:
            raise HTTPException(status_code=404, detail="no episodes found")
        episodes = sorted(result.episodes, key=lambda e: e.episode)
        if req.episodes:
            wanted = set(req.episodes)
            episodes = [e for e in episodes if e.episode in wanted]
        if not episodes:
            raise HTTPException(status_code=400, detail="no matching episodes")
        queued: list[dict] = []
        torrent_group = uuid.uuid4().hex
        torrent_group_size = len(episodes)
        for ep in episodes:
            q = f"{req.show} S{req.season:02d}E{ep.episode:02d}"
            args = [
                "run",
                q,
                "--url",
                ep.url,
                "--site",
                result.site,
                "--kind",
                "episode",
                "--season",
                str(req.season),
                "--episode",
                str(ep.episode),
                "--series-title",
                req.show,
                "--torrent-group",
                torrent_group,
                "--torrent-group-size",
                str(torrent_group_size),
                "--torrent-group-member",
                f"S{req.season:02d}E{ep.episode:02d}",
                "--auto",
            ]
            if ep.title:
                args.extend(["--episode-title", ep.title])
            queued.append(webjobs.enqueue(kind="show", title=q, args=args))
        return {"queued": queued, "count": len(queued)}

    @app.post("/api/queue/{job_id}/cancel")
    def queue_cancel(job_id: str) -> dict:
        from bankai.cli import bgjobs

        if webjobs.cancel_pending(job_id):
            return {"cancelled": True, "pending": True}
        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        ok = job.cancel()
        return {"cancelled": ok, "pending": False}

    @app.post("/api/queue/{job_id}/stop")
    def queue_stop(job_id: str) -> dict:
        job = webjobs.stop_job(job_id)
        if job is None:
            raise HTTPException(status_code=409, detail="only running jobs can be stopped")
        return {"stopped": True, "id": job.id}

    @app.post("/api/queue/{job_id}/continue")
    def queue_continue(job_id: str) -> dict:
        try:
            job = webjobs.continue_job(job_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(status_code=409, detail="job is not stopped")
        return {"continued": True, "id": job.id, "status": job.status}

    @app.post("/api/queue/{job_id}/force")
    def queue_force(job_id: str) -> dict:
        try:
            job = webjobs.force_start_pending(job_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(status_code=409, detail="job is no longer queued")
        return {"started": True, "id": job.id, "status": job.status}

    @app.post("/api/queue/{job_id}/priority")
    def queue_priority(job_id: str, req: QueuePriorityRequest) -> dict:
        if req.position < 1:
            raise HTTPException(status_code=422, detail="position must be at least 1")
        position = webjobs.reorder_pending(job_id, req.position)
        if position is None:
            raise HTTPException(status_code=409, detail="job is no longer queued")
        return {"id": job_id, "position": position}

    async def _anime_already_handled(args: list[str]) -> str | None:
        """Why an anime retry should not start a download, if it should not.

        A failure is often stale by the time anyone clicks it. The episode may
        have been published since by another release, the release may already
        be moving through the pipeline, and the torrent may still be sitting
        in qBittorrent. Starting a second download in any of those cases is
        how one episode ends up as several rows.
        """
        aid = bgjobs_mod.argument_value(args, "--anilist-id") or ""
        episode = bgjobs_mod.argument_value(args, "--episode") or ""
        if aid.isdigit() and episode.isdigit():
            on_disk = await asyncio.to_thread(erai_mod._episode_on_disk, int(aid), int(episode))
            if on_disk:
                return "The episode is already in the library"

        info_hash = (bgjobs_mod.argument_value(args, "--info-hash") or "").casefold()
        if not info_hash:
            return None

        state = await asyncio.to_thread(erai_mod._load_state)
        release = (state.get("releases") or {}).get(info_hash)
        status = str((release or {}).get("status") or "")
        if status in erai_mod._ACTIVE_RELEASE_STATES:
            return f"The release is already {status}"
        if release is None or status == "failed":
            # Picked by hand, or a release the automation gave up on: no reconciler publishes its
            # torrent, only this job. Fullmetal Alchemist's finished 21 GB batch had its retry
            # dropped as "still in qBittorrent", and nothing else would ever have filed it; so did
            # Dr. STONE New World Part 2's, its release failed after five publishing attempts
            # (Nov 2026). A job for a torrent qBittorrent has follows it.
            return None

        with suppress(Exception):
            from bankai.torrent.qbittorrent import QBittorrentClient

            async with QBittorrentClient() as client:
                torrents = await client.list_torrents()
            if any(str(t.hash).casefold() == info_hash for t in torrents):
                return "The torrent is still in qBittorrent"
        return None

    @app.post("/api/queue/{job_id}/retry")
    async def queue_retry(job_id: str) -> dict:
        """Run a job again in place of its failure, not beside it.

        This used to enqueue a fresh job and leave the failed one in the
        list, so three attempts at one episode left three rows disagreeing
        about what it was doing. The record being retried is dropped once its
        replacement is accepted -- or once we find the work already done or
        already running -- so one episode stays one row.
        """
        job = bgjobs_mod.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")

        args = list(job.args or [])
        if args and args[0] == "anime-download":
            from bankai.web.anilist_migration import anilist_job_args

            # A job from before anime moved to AniList names its episode by
            # AniDB, or by TVDB before that.
            converted = anilist_job_args(args) if "--anilist-id" not in args else args
            if converted is None:
                raise HTTPException(
                    status_code=409,
                    detail="This job names its episode by AniDB or TVDB and AniList cannot place it; "
                    "find the release again from Anime Search",
                )
            args = converted
            handled = await _anime_already_handled(args)
            if handled:
                await asyncio.to_thread(job.delete)
                return {"status": "resolved", "title": job.title, "detail": handled}

        if args and args[0] == "direct-download" and job.torrent_hash and await _in_qbittorrent(job.torrent_hash):
            # The torrent the failed attempt downloaded: taken up as it is, not fetched again.
            args = _set_cli_option(args, "--info-hash", job.torrent_hash)

        result = await asyncio.to_thread(
            webjobs.enqueue, kind=job.kind, title=job.title, args=args, retry_of=[job.id, *job.retry_of]
        )
        # "duplicate" means the same work is already running or pending, which
        # is just as good a reason to stop showing the failure. The record is
        # archived, not deleted: its log says why it failed.
        if result.get("status") in {"running", "queued", "duplicate"}:
            await asyncio.to_thread(bgjobs_mod.archive, job)
        return result

    @app.post("/api/queue/{job_id}/retry-with-source")
    def queue_retry_with_source(job_id: str, req: SourceRetryRequest) -> dict:
        """Retry a failed movie with a user-supplied German mirror URL."""
        from bankai.cli import bgjobs

        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        if job.kind != "movie":
            raise HTTPException(
                status_code=409, detail="source links can only replace movie sources"
            )
        if job.status not in {"failed", "cancelled"}:
            raise HTTPException(
                status_code=409, detail="only failed or cancelled movies can be retried"
            )
        source_url = normalize_stream_url(req.url)
        try:
            site = _stream_site_from_url(source_url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        args = _set_cli_option(list(job.args), "--url", source_url)
        args = _set_cli_option(args, "--site", site)
        return webjobs.enqueue(kind=job.kind, title=job.title, args=args)

    @app.delete("/api/queue/{job_id}")
    async def queue_delete(job_id: str) -> dict:
        from bankai.cli import bgjobs
        from bankai.torrent import actions as torrent_actions
        from bankai.web import torrent_ties

        # A download given up takes its torrent with it (web/torrent_ties): left
        # behind, a torrent no job reads sits in qBittorrent for good.
        queued_args = await asyncio.to_thread(webjobs.pending_args, job_id)
        if await asyncio.to_thread(webjobs.cancel_pending, job_id):
            # A job queued again still has its torrent from the attempt before.
            dropped = await torrent_ties.drop_torrent_of(queued_args or [])
            return {"deleted": True, "pending": True, "torrent_removed": bool(dropped)}
        job = await asyncio.to_thread(bgjobs.get_job, job_id)
        if job is None:
            # The anime queue's waiting rows are releases, not jobs: the
            # release goes, and its torrent with it.
            removed = await erai_mod.remove_release(job_id)
            if removed is not None:
                return {**removed, "pending": True}
            raise HTTPException(status_code=404, detail="job not found")
        # Read before stopping it: a stopped job clears the torrent it was reading.
        active = await asyncio.to_thread(torrent_actions.get_active_torrent, job.id)
        finished = job.status == "done"
        if job.status == "running":
            await asyncio.to_thread(job.cancel)
        ok = await asyncio.to_thread(job.delete)
        if not ok:
            raise HTTPException(status_code=500, detail="job could not be removed from disk")
        # A finished job already decided about its torrent (a torrent that was the user's stays).
        dropped = None if finished else await torrent_ties.drop_torrent_of(list(job.args or []), job_id=job.id, active=active)
        return {"deleted": ok, "pending": False, "torrent_removed": bool(dropped)}

    @app.get("/api/jobs/{job_id}/log")
    def job_log(job_id: str, lines: int = Query(200, ge=1, le=5000)) -> dict:
        from bankai.cli import bgjobs

        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return {"id": job.id, "status": job.status, "log": bgjobs.tail(job, lines=lines)}

    # ------------------------------------------------------------------
    # Library
    # ------------------------------------------------------------------
    @app.get("/api/library")
    def library_list() -> dict:
        entries = media_mod.scan_library()
        transfers = webjobs.transfer_states()
        repacks = webjobs.repack_states()
        out = []
        for e in entries:
            state = review_mod.get_state(e.path)
            if anime_mod.is_nyaa_url(state.torrent_source_url or ""):
                continue
            if state.stage == "repacking" and state.repack_status in {"done", "failed"}:
                state = review_mod.set_repack(
                    e.path,
                    state.repack_status,
                    percent=state.repack_percent,
                    kind=state.repack_kind,
                    note=state.note,
                )
            # Reconcile the detached transfer job into the per-entry status so
            # the library shows transfer progress as a column (not a queue job).
            try:
                tkey = str(Path(e.path).resolve())
            except OSError:
                tkey = e.path
            tinfo = transfers.get(tkey)
            if tinfo and tinfo["status"] != state.transfer_status:
                state = review_mod.set_transfer(
                    e.path, tinfo["status"], percent=tinfo.get("percent")
                )
            rinfo = repacks.get(tkey)
            if rinfo and rinfo["status"] != state.repack_status:
                state = review_mod.set_repack(
                    e.path,
                    rinfo["status"],
                    percent=rinfo.get("percent"),
                    kind=rinfo.get("kind"),
                    note=rinfo.get("reason"),
                )
            out.append(
                {
                    "kind": e.kind,
                    "path": e.path,
                    "rel_path": e.rel_path,
                    "name": e.name,
                    "size": e.size,
                    "mtime": e.mtime,
                    "series": e.series,
                    "season": e.season,
                    "stage": state.stage,
                    "delay_ms": state.delay_ms,
                    "needs_sync_review": state.needs_sync_review,
                    "sync_confidence": state.sync_confidence,
                    "sync_user_approved": state.sync_user_approved,
                    "duration_delta_seconds": state.duration_delta_seconds,
                    "duration_compatible": state.duration_compatible,
                    "auto_delay_ms": state.auto_delay_ms,
                    "transfer_status": state.transfer_status,
                    "transfer_percent": (
                        tinfo.get("percent", state.transfer_percent)
                        if tinfo
                        else state.transfer_percent
                    ),
                    "repack_status": state.repack_status,
                    "repack_percent": (
                        rinfo.get("percent", state.repack_percent)
                        if rinfo
                        else state.repack_percent
                    ),
                    "repack_kind": state.repack_kind,
                    "german_source_url": state.german_source_url,
                    "torrent_source_url": state.torrent_source_url,
                    "torrent_source_title": state.torrent_source_title,
                }
            )
        return {"entries": out, "library": str(get_settings().output.directory)}

    titles_cache_lock = threading.Lock()
    titles_cache_revision: tuple | None = None
    titles_cache_value: dict | None = None

    def _titles_revision(entries: list) -> tuple:
        """Cheap exact-enough revision used to coalesce dashboard refreshes."""

        files: list[Path] = [
            webjobs._pending_path(),
            review_mod._store_path(),
            posters_mod._store(),
        ]
        root = webjobs.bgjobs.jobs_root()
        files.extend(root.glob("*/meta.json"))
        files.extend(root.glob("*/log"))
        count = 0
        total_size = 0
        revision_xor = 0
        for file in files:
            try:
                stat = file.stat()
            except OSError:
                continue
            count += 1
            total_size += stat.st_size
            revision_xor ^= stat.st_mtime_ns ^ stat.st_size
        library = tuple((entry.path, entry.size, entry.mtime) for entry in entries)
        return (library, count, total_size, revision_xor)

    def _build_titles(entries: list) -> dict:
        """Unified one-row-per-title view merging the library and the queue.

        Each movie/episode appears exactly once: a title being downloaded
        shows its job status; once finished it becomes its library row. Extra
        state (sync, transfer, download progress) is carried as columns, never
        as extra rows.
        """
        # All three views share the same reconciled registry snapshot.  This
        # prevents a single request from scanning every historical job four or
        # more times and gives the response a consistent point-in-time view.
        with webjobs.dashboard_read():
            transfers = webjobs.transfer_states()
            repacks = webjobs.repack_states()
            jobs = webjobs.snapshot()  # already excludes transfer jobs
        review_states = review_mod.all_states()
        poster_cache = posters_mod.all_cached()
        # Tombstones for files the user explicitly deleted (stage="deleted"),
        # keyed by resolved path — used to relabel their finished job row.
        deleted_paths = {k for k, st in review_states.items() if st.stage == "deleted"}
        # During the tiny atomic-replacement window a repacked file may be
        # absent from a directory scan. Reserve its path/title so the original
        # pipeline job never flashes up as a separate temporary row.
        repacking_paths = {
            k
            for k, st in review_states.items()
            if st.stage == "repacking" or st.repack_status == "repacking"
        }
        repacking_norms = {_norm_title(_clean_title(Path(k).name)) for k in repacking_paths}
        # Map normalised title -> newest job, so a finished library row can
        # still surface its download log (expandable row) and be re-run.
        job_by_norm: dict[str, dict] = {}
        created_by_norm: dict[str, float] = {}
        for j in jobs:
            nt = _norm_title(j.get("title", ""))
            started_at = float(j.get("started_at") or 0)
            if started_at and (nt not in created_by_norm or started_at < created_by_norm[nt]):
                created_by_norm[nt] = started_at
            cur = job_by_norm.get(nt)
            if cur is None or (j.get("started_at") or 0) >= (cur.get("started_at") or 0):
                job_by_norm[nt] = j
        rows: list[dict] = []
        lib_paths: set[str] = set()
        lib_norms: set[str] = set()
        for e in entries:
            try:
                rp = str(Path(e.path).resolve())
            except OSError:
                rp = e.path
            state = review_states.get(rp, review_mod.ReviewState(path=e.path))
            if anime_mod.is_nyaa_url(state.torrent_source_url or ""):
                continue
            if state.stage == "repacking" and state.repack_status in {"done", "failed"}:
                state = review_mod.set_repack(
                    e.path,
                    state.repack_status,
                    percent=state.repack_percent,
                    kind=state.repack_kind,
                    note=state.note,
                )
            tinfo = transfers.get(rp)
            if tinfo and tinfo["status"] != state.transfer_status:
                state = review_mod.set_transfer(
                    e.path, tinfo["status"], percent=tinfo.get("percent")
                )
            rinfo = repacks.get(rp)
            if rinfo and rinfo["status"] != state.repack_status:
                state = review_mod.set_repack(
                    e.path,
                    rinfo["status"],
                    percent=rinfo.get("percent"),
                    kind=rinfo.get("kind"),
                    note=rinfo.get("reason"),
                )
            lib_paths.add(rp)
            norm = _norm_title(e.name)
            lib_norms.add(norm)
            clean = _clean_title(e.name)
            poster_key = ("show:" if e.kind == "episode" else "movie:") + (
                _norm_title(e.series or clean) if e.kind == "episode" else norm
            )
            posters_mod.ensure(
                poster_key,
                e.series or clean,
                "series" if e.kind == "episode" else "movie",
                known=poster_cache,
            )
            poster_entry = poster_cache.get(poster_key) or {}
            related = job_by_norm.get(norm)
            related_is_newer = bool(
                related and float(related.get("started_at") or 0) > float(e.mtime or 0)
            )
            observed_created_at = min(e.created_at, created_by_norm.get(norm, e.created_at))
            if state.created_at is None:
                state = review_mod.ensure_created_at(e.path, observed_created_at)
            created_at = state.created_at or observed_created_at
            updated_at = max(
                e.mtime,
                state.updated_at or 0,
                (related.get("finished_at") or related.get("started_at") or 0) if related else 0,
            )
            rows.append(
                {
                    "row_kind": "library",
                    "id": e.path,
                    "title": clean,
                    "kind": e.kind,
                    "year": _extract_year(e.name) or poster_entry.get("year"),
                    "poster": poster_entry.get("url"),
                    "created_at": created_at,
                    "updated_at": updated_at,
                    "done_at": updated_at,
                    "path": e.path,
                    "rel_path": e.rel_path,
                    "name": e.name,
                    "size": e.size,
                    "mtime": e.mtime,
                    "series": e.series,
                    "season": e.season,
                    "stage": "review" if state.stage == "deleted" else state.stage,
                    "reason": (
                        rinfo.get("reason")
                        if rinfo and rinfo.get("status") == "failed"
                        else related.get("reason")
                        if related_is_newer and related
                        else None
                    ),
                    "reason_detail": (
                        rinfo.get("reason")
                        if rinfo and rinfo.get("status") == "failed"
                        else related.get("reason_detail")
                        if related_is_newer and related
                        else None
                    ),
                    "delay_ms": state.delay_ms,
                    "needs_sync_review": state.needs_sync_review,
                    "sync_confidence": state.sync_confidence,
                    "sync_user_approved": state.sync_user_approved,
                    "duration_delta_seconds": state.duration_delta_seconds,
                    "duration_compatible": state.duration_compatible,
                    "auto_delay_ms": state.auto_delay_ms,
                    "transfer_status": state.transfer_status,
                    "transfer_percent": (
                        tinfo.get("percent", state.transfer_percent)
                        if tinfo
                        else state.transfer_percent
                    ),
                    "repack_status": state.repack_status,
                    "repack_percent": (
                        rinfo.get("percent", state.repack_percent)
                        if rinfo
                        else state.repack_percent
                    ),
                    "repack_kind": state.repack_kind,
                    "repack_label": rinfo.get("label") if rinfo else None,
                    "job_id": related["id"] if related else None,
                    "job_status": related.get("status") if related_is_newer and related else None,
                    "step_label": related.get("step_label")
                    if related_is_newer and related
                    else None,
                    "overall_percent": related.get("overall_percent")
                    if related_is_newer and related
                    else None,
                    "total_steps": related.get("total_steps")
                    if related_is_newer and related
                    else None,
                    "pending": bool(related.get("pending"))
                    if related_is_newer and related
                    else False,
                    "action_required": bool(related.get("action_required"))
                    if related_is_newer and related
                    else False,
                    "queue_position": related.get("queue_position")
                    if related_is_newer and related
                    else None,
                    "queue_total": related.get("queue_total")
                    if related_is_newer and related
                    else None,
                    "german_source_url": state.german_source_url
                    or (related.get("german_source_url") if related else None),
                    "torrent_source_url": state.torrent_source_url
                    or (related.get("torrent_source_url") if related else None),
                    "torrent_source_title": state.torrent_source_title
                    or (related.get("torrent_source_title") if related else None),
                }
            )
        # Collapse queue jobs that have no finished library file yet into one
        # row per title (prefer the most relevant attempt).
        best_by_norm: dict[str, dict] = {}
        for j in jobs:
            fp = j.get("final_path")
            if fp:
                try:
                    rfp = str(Path(fp).resolve())
                except OSError:
                    rfp = fp
                if rfp in lib_paths or rfp in repacking_paths:
                    continue  # already represented by its library row
            nt = _norm_title(j.get("title", ""))
            if nt in lib_norms or nt in repacking_norms:
                continue  # a library file already covers this title
            cur = best_by_norm.get(nt)
            if cur is None or _job_priority(j) >= _job_priority(cur):
                best_by_norm[nt] = j
        for j in best_by_norm.values():
            clean = _clean_title(j.get("title", ""))
            is_ep = j.get("kind") == "show"
            # A direct download's title is "Name (Year) · German release · <release>": TMDB knows the name alone.
            named = _clean_title(j.get("title", "").split(" · ")[0])
            poster_key = ("show:" if is_ep else "movie:") + _norm_title(named)
            posters_mod.ensure(
                poster_key,
                named,
                "series" if is_ep else "movie",
                known=poster_cache,
            )
            poster_entry = poster_cache.get(poster_key) or {}
            fp = j.get("final_path")
            try:
                is_deleted = bool(fp) and str(Path(fp).resolve()) in deleted_paths
            except OSError:
                is_deleted = fp in deleted_paths
            rows.append(
                {
                    "row_kind": "job",
                    "id": j["id"],
                    "title": clean,
                    "kind": "episode" if is_ep else "movie",
                    "year": _extract_year(j.get("title", "")) or poster_entry.get("year"),
                    "poster": poster_entry.get("url"),
                    "created_at": j.get("started_at"),
                    "updated_at": j.get("updated_at")
                    or j.get("finished_at")
                    or j.get("started_at"),
                    "done_at": j.get("finished_at") or j.get("started_at"),
                    "path": j.get("final_path"),
                    "rel_path": None,
                    "name": j.get("title", ""),
                    "size": None,
                    "mtime": j.get("started_at"),
                    "series": None,
                    "season": None,
                    "stage": "deleted" if is_deleted else None,
                    "reason": j.get("reason"),
                    "reason_code": j.get("reason_code"),
                    "reason_detail": j.get("reason_detail"),
                    "delay_ms": 0,
                    "needs_sync_review": False,
                    "sync_confidence": None,
                    "sync_user_approved": False,
                    "duration_delta_seconds": None,
                    "duration_compatible": None,
                    "auto_delay_ms": 0,
                    "transfer_status": "idle",
                    "transfer_percent": 0.0,
                    "repack_status": "idle",
                    "repack_percent": 0.0,
                    "repack_kind": None,
                    "repack_label": None,
                    "job_id": j["id"],
                    "job_status": "deleted" if is_deleted else j.get("status"),
                    "step_label": j.get("step_label"),
                    "overall_percent": j.get("overall_percent"),
                    "total_steps": j.get("total_steps"),
                    "pending": j.get("pending", False),
                    "action_required": j.get("action_required", False),
                    "queue_position": j.get("queue_position"),
                    "queue_total": j.get("queue_total"),
                    "german_source_url": j.get("german_source_url"),
                    "torrent_source_url": j.get("torrent_source_url"),
                    "torrent_source_title": j.get("torrent_source_title"),
                }
            )
        return {"rows": rows, "library": str(get_settings().output.directory)}

    def _titles_inputs() -> tuple:
        from bankai.web import library_walk

        return (library_walk.generation(), _titles_files(), _jobs_stamp())

    _titles_files = _anime_state_files("review.json", "web_pending.json")
    snaps.add(
        "titles",
        lambda: asyncio.to_thread(_titles_payload),
        inputs=_titles_inputs,
        tags={"movies"},
        min_interval=1.0,
        max_age=30.0,
    )

    @app.get("/api/titles", response_model=None)
    async def titles_list(request: Request):
        return snapshots_mod.response(await snaps["titles"].get(), request)

    def _titles_payload() -> dict:
        nonlocal titles_cache_revision, titles_cache_value

        entries = media_mod.scan_library()
        revision = _titles_revision(entries)
        with titles_cache_lock:
            if titles_cache_value is not None and revision == titles_cache_revision:
                return titles_cache_value
            value = _build_titles(entries)
            titles_cache_revision = revision
            titles_cache_value = value
            return value

    @app.post("/api/titles/redo")
    def titles_redo(req: PathRequest) -> dict:
        """Re-run the pipeline for a title, reusing its original source args.

        ``req.path`` may be a library file path OR a plain title. We find the
        most recent movie/show job with a matching normalised title and
        re-enqueue its exact args (same german title + hoster URL).
        """
        from bankai.cli import bgjobs

        raw = req.path
        # A queue row sends its job's id: a download from the Torrents page or the review is no
        # pipeline run to start over, and its title ("Name · German release · ...") found none --
        # Redo answered 404/409 and did nothing. Such a job runs again with its own args.
        same = bgjobs.get_job(raw) if raw and "/" not in raw and "\\" not in raw else None
        if same is not None and same.args and same.args[0] != "run":
            job = webjobs.enqueue(kind=same.kind, title=same.title, args=list(same.args))
            if job.get("status") in {"running", "queued", "duplicate"}:
                same.delete()
            return {"redo": job, "title": same.title, "fresh": False, "stages": []}
        if same is not None:
            raw = same.title
        want = _norm_title(Path(raw).name if ("/" in raw or "\\" in raw) else raw)
        best = None
        for j in bgjobs.list_jobs():
            if j.kind not in ("movie", "show"):
                continue
            if _norm_title(j.title) != want:
                continue
            if best is None or (j.started_at or 0) >= (best.started_at or 0):
                best = j
        if best is None or not best.args:
            raise HTTPException(status_code=404, detail="no previous run found to redo")
        args = list(best.args)
        if not args or args[0] != "run":
            raise HTTPException(
                status_code=409,
                detail="the previous run cannot be restarted as a full pipeline",
            )
        # A Redo is always a fresh end-to-end pipeline.  Older or manually
        # created job metadata may contain experimental resume/skip flags;
        # never carry those into a user-requested full restart.
        shortcut_flags = {
            "--resume",
            "--reuse-extract",
            "--reuse-torrent",
            "--skip-extract",
            "--skip-torrent",
            "--skip-sync",
        }
        shortcut_options = {"--from-stage", "--start-at"}
        fresh_args: list[str] = []
        skip_value = False
        for arg in args:
            if skip_value:
                skip_value = False
                continue
            if arg in shortcut_flags:
                continue
            if arg in shortcut_options:
                skip_value = True
                continue
            if any(arg.startswith(f"{option}=") for option in shortcut_options):
                continue
            fresh_args.append(arg)
        args = fresh_args
        output: Path | None = None
        if "/" in raw or "\\" in raw:
            output = _safe_library_output(raw)
        elif best.final_path:
            output = _safe_library_output(best.final_path)
        if output is not None:
            # An explicit output bypasses the pipeline's normal
            # skip-existing guard. RemuxWorker writes and verifies a sibling
            # working file, then atomically replaces this path only on success.
            args = _set_cli_option(args, "--out", str(output))
        job = webjobs.enqueue(kind=best.kind, title=best.title, args=args)
        return {
            "redo": job,
            "title": best.title,
            "fresh": True,
            "stages": ["extract", "torrent", "sync", "remux"],
        }

    @app.get("/api/qbittorrent/torrents", response_model=None)
    async def qbittorrent_torrents(request: Request):
        """Every torrent visible to the configured qBittorrent user, at most ~2 s old."""
        try:
            snapshot = await snaps["qbittorrent"].get()
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail="qBittorrent could not be reached. Check its connection settings.",
            ) from exc
        return snapshots_mod.response(snapshot, request)

    async def _qbittorrent_payload() -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        try:
            async with QBittorrentClient(timeout=8.0) as client:
                torrents = await client.list_torrents()
        except Exception as exc:
            log.warning("qBittorrent listing failed: %r", exc)
            raise
        return {
            "items": [
                {
                    "hash": torrent.hash,
                    "name": torrent.name,
                    "state": torrent.state,
                    "progress": torrent.progress,
                    "size_bytes": torrent.size_bytes,
                    "seeds": torrent.seeds,
                    "peers": torrent.peers,
                    "seeds_total": torrent.seeds_total,
                    "peers_total": torrent.peers_total,
                    "dlspeed": torrent.dlspeed,
                    "upspeed": torrent.upspeed,
                    "eta": torrent.eta,
                    "added_on": torrent.added_on,
                }
                for torrent in torrents
            ]
        }

    snaps.add(
        "qbittorrent",
        _qbittorrent_payload,
        tags={"qbit"},
        min_interval=1.0,
        max_age=3.0,
        # A last list older than this is not passed off as current.
        max_stale=15.0,
    )

    def _qbittorrent_hash(raw: str) -> str:
        torrent_hash = raw.strip().casefold()
        if not re.fullmatch(r"[0-9a-f]{40,64}", torrent_hash):
            raise HTTPException(status_code=422, detail="invalid torrent hash")
        return torrent_hash

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/start")
    async def qbittorrent_start(torrent_hash: str) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.resume(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent start failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not start the torrent."
            ) from exc
        return {"ok": True, "hash": normalized_hash, "action": "start"}

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/retry")
    async def qbittorrent_retry(torrent_hash: str) -> dict:
        """An errored torrent run again: its pieces checked on disk (a file gone or cut short is found
        missing and fetched again), then started. qBittorrent leaves an errored torrent stopped until then."""
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.recheck(normalized_hash)
                await client.resume(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent retry failed for %s: %s", normalized_hash, exc)
            raise HTTPException(status_code=502, detail="qBittorrent could not run the torrent again.") from exc
        return {"ok": True, "hash": normalized_hash, "action": "retry"}

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/stop")
    async def qbittorrent_stop(torrent_hash: str) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.pause(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent stop failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not stop the torrent."
            ) from exc
        return {"ok": True, "hash": normalized_hash, "action": "stop"}

    @app.delete("/api/qbittorrent/torrents/{torrent_hash}")
    async def qbittorrent_remove(
        torrent_hash: str,
        delete_files: bool = Query(False),
    ) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                # Asked for by hand: removed even while a private tracker's seeding is not done.
                await client.remove(normalized_hash, delete_files=delete_files, force=True)
        except Exception as exc:
            log.warning("qBittorrent remove failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not remove the torrent."
            ) from exc
        return {
            "ok": True,
            "hash": normalized_hash,
            "action": "remove",
            "delete_files": delete_files,
        }

    @app.get("/api/media/info")
    def media_info(path: str = Query(...)) -> dict:
        p = _safe_path(path)
        info = media_mod.probe(p)
        if info is None:
            raise HTTPException(status_code=422, detail="could not probe file")
        state = review_mod.get_state(str(p))
        from bankai.web import review_audio

        # Opening a large file in the studio starts its one read of the audio (review_audio).
        audio_cache = review_audio.ensure(p) if review_audio.wanted(p) else None
        return {
            "audio_cache": audio_cache,
            "path": info.path,
            "size": info.size,
            "duration": info.duration,
            "video_codec": info.video_codec,
            "width": info.width,
            "height": info.height,
            "video_fps": info.video_fps,
            "has_german": info.has_german,
            "browser_playable": info.browser_playable,
            "stage": state.stage,
            "delay_ms": state.delay_ms,
            "needs_sync_review": state.needs_sync_review,
            "sync_confidence": state.sync_confidence,
            "sync_user_approved": state.sync_user_approved,
            "duration_delta_seconds": state.duration_delta_seconds,
            "duration_compatible": state.duration_compatible,
            "auto_delay_ms": state.auto_delay_ms,
            "source_fps": state.source_fps,
            "source_video_fps": state.source_video_fps,
            "reference_fps": state.reference_fps,
            "drift_ratio": state.drift_ratio,
            "german_source_url": state.german_source_url,
            "torrent_source_url": state.torrent_source_url,
            "torrent_source_title": state.torrent_source_title,
            "audio_tracks": [
                {
                    "index": t.index,
                    "order": t.order,
                    "language": t.language,
                    "title": t.title,
                    "codec": t.codec,
                    "channels": t.channels,
                    "default": t.default,
                    "is_german": t.is_german,
                    "sample_rate": t.sample_rate,
                    "duration": t.duration,
                }
                for t in info.audio_tracks
            ],
        }

    @app.delete("/api/library/file")
    def library_delete(req: PathRequest) -> dict:
        p = _safe_path(req.path)
        try:
            p.unlink()
        except OSError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        # Keep a tombstone (stage="deleted") so the title shows as "Deleted"
        # rather than reverting to its finished job's "Done" row.
        review_mod.set_stage(str(p), "deleted")
        # Remove the now-empty movie/show folder(s) left behind, up to (but not
        # including) the library root, so no dead folders linger.
        try:
            root = _library_root().resolve()
            cur = p.parent.resolve()
            while cur != root and root in cur.parents and not any(cur.iterdir()):
                cur.rmdir()
                cur = cur.parent
        except OSError:
            pass
        return {"deleted": True, "path": str(p)}

    # ------------------------------------------------------------------
    # Streaming + transcode preview
    # ------------------------------------------------------------------
    @app.get("/api/media/stream")
    def media_stream(request: Request, path: str = Query(...)) -> Response:
        p = _safe_path(path)
        file_size = p.stat().st_size
        content_type = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        range_header = request.headers.get("range")
        if range_header is None:
            return FileResponse(p, media_type=content_type)
        start, end = _parse_range(range_header, file_size)
        length = end - start + 1

        def iter_file():
            with p.open("rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(1024 * 256, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(length),
        }
        return StreamingResponse(
            iter_file(), status_code=206, headers=headers, media_type=content_type
        )

    @app.get("/api/media/transcode")
    def media_transcode(
        path: str = Query(...),
        t: float = Query(0.0, ge=0.0),
        audio: int = Query(0, ge=0),
    ) -> Response:
        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
        ]
        if t > 0:
            cmd += ["-ss", str(t)]
        cmd += [
            "-i",
            str(p),
            "-map",
            "0:v:0",
            "-map",
            f"0:a:{audio}?",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            "pipe:1",
        ]
        import subprocess

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

        def stream():
            try:
                assert proc.stdout is not None
                while True:
                    chunk = proc.stdout.read(1024 * 256)
                    if not chunk:
                        break
                    yield chunk
            finally:
                proc.kill()

        return StreamingResponse(stream(), media_type="video/mp4")

    # ------------------------------------------------------------------
    # Audio alignment (waveform review)
    # ------------------------------------------------------------------
    @app.get("/api/media/waveform")
    def media_waveform(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(30.0, gt=0.0, le=1800.0),
        bins: int = Query(1000, ge=50, le=4000),
    ) -> dict:
        """Adaptive loudness envelope for one audio-track window.

        Only the requested ``[start, start+dur]`` slice is decoded, so this
        stays fast even on weak hardware (a full-movie decode would take
        minutes). Close zoom levels use full-band PCM RMS for millisecond-scale
        detail. Wide navigation overviews use aggressively downsampled PCM so
        an entire movie does not require an expensive real-time loudness pass.
        Returns base64 uint8 peaks; the client maps pixels to peaks using
        ``start``/``dur``.
        """
        import base64
        import subprocess

        p = _safe_path(path)
        try:
            st = p.stat()
        except OSError as exc:
            raise HTTPException(status_code=404, detail="not found") from exc
        detailed = dur <= 180.0
        key = ("adaptive-v4", str(p), st.st_mtime_ns, stream, round(start, 2), round(dur, 2), bins)
        hit = _waveform_cache_get(key)
        if hit is not None:
            return hit
        from bankai.web import review_audio

        # A large file's audio is read once into a small copy (review_audio); until it is,
        # the studio is told how far that is instead of a decode that cannot finish.
        if review_audio.wanted(p):
            cached = review_audio.samples(p, stream, start, dur, detailed=detailed) if review_audio.ready(p) else None
            if cached is None:
                return {"preparing": True, **review_audio.ensure(p)}
            peaks = _waveform_envelope(cached, bins, smoothing_radius=0 if detailed else 1)
            out = {
                "start": start,
                "dur": dur,
                "bins": len(peaks),
                "peaks": base64.b64encode(bytes(peaks)).decode("ascii"),
                "detail": "pcm" if detailed else "pcm-overview",
            }
            _waveform_cache_put(key, out)
            return out
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        sample_rate = 48000 if detailed else 200
        cmd = [
            ffmpeg,
            "-v",
            "error",
            "-nostats",
            "-ss",
            str(start),
            "-t",
            str(dur),
            "-i",
            str(p),
            "-map",
            f"0:{stream}",
            "-vn",
            *([] if detailed else ["-af", "aformat=channel_layouts=mono,aeval=abs(val(0))"]),
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "-f",
            "s16le",
            "pipe:1",
        ]
        try:
            with _ffmpeg_slot():
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    timeout=60,
                )
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(status_code=504, detail="waveform decode timed out") from exc
        if proc.returncode != 0:
            raise HTTPException(status_code=422, detail="could not decode audio track")
        samples = array("h")
        samples.frombytes(proc.stdout[: len(proc.stdout) - (len(proc.stdout) % 2)])
        if sys.byteorder != "little":  # ffmpeg's s16le output is fixed
            samples.byteswap()
        peaks = _waveform_envelope(
            samples,
            bins,
            smoothing_radius=0 if detailed else 1,
        )
        out = {
            "start": start,
            "dur": dur,
            "bins": len(peaks),
            "peaks": base64.b64encode(bytes(peaks)).decode("ascii"),
            "detail": "pcm" if detailed else "pcm-overview",
        }
        _waveform_cache_put(key, out)
        return out

    @app.get("/api/media/audioclip")
    def media_audioclip(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(10.0, gt=0.0, le=120.0),
        lead: float = Query(0.0, ge=0.0, le=120.0),
        rate: float = Query(1.0, ge=0.5, le=2.0),
    ) -> Response:
        """Return a drift-aware, disk-cached MP3 clip for exact A/B playback."""
        import subprocess

        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        st = p.stat()

        from bankai.web import review_audio

        # A large file's track is cut from its small listening copy once there is one.
        listening = review_audio.listening_copy(p, stream) if review_audio.wanted(p) and review_audio.ready(p) else None
        if review_audio.wanted(p) and listening is None:
            review_audio.ensure(p)

        def build(out: Path) -> None:
            audible = max(0.05, dur - lead)
            source_dur = audible * rate + 0.25
            filters: list[str] = []
            if abs(rate - 1.0) > 1e-5:
                filters.append(f"atempo={rate:.8f}")
            if lead > 1e-4:
                filters.append(f"adelay={round(lead * 1000)}:all=1")
            filters.append(f"apad=whole_dur={dur:.6f}")
            with _ffmpeg_slot():
                subprocess.run(
                    [
                        ffmpeg,
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-ss",
                        str(start),
                        "-t",
                        str(source_dur),
                        "-i",
                        str(listening or p),
                        "-map",
                        "0:a:0" if listening else f"0:{stream}",
                        "-ac",
                        "2",
                        "-af",
                        ",".join(filters),
                        "-t",
                        str(dur),
                        "-c:a",
                        "libmp3lame",
                        "-b:a",
                        "128k",
                        "-f",
                        "mp3",
                        "-y",
                        str(out),
                    ],
                    timeout=120,
                    check=False,
                )

        key = _audio_clip_cache_key(
            p,
            mtime_ns=st.st_mtime_ns,
            stream=stream,
            start=start,
            dur=dur,
            lead=lead,
            rate=rate,
        )
        clip = _cached_clip(key, "mp3", build)
        return FileResponse(clip, media_type="audio/mpeg")

    @app.get("/api/media/audioclip/cache")
    def media_audioclip_cache(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        segment: float = Query(30.0, ge=1.0, le=60.0),
        delay_ms: int = Query(0),
        rate: float = Query(1.0, ge=0.5, le=2.0),
    ) -> dict:
        """Return reference-time ranges whose German preview is disk-cached.

        The review player aligns German preview clips to the same reusable
        reference-time segment grid as video. This read-only inspection uses
        that exact affine delay/rate mapping and never starts ffmpeg.
        """
        p = _safe_path(path)
        info = media_mod.probe(p)
        if info is None or info.duration is None or info.duration <= 0:
            return {"ranges": []}
        total_duration = float(info.duration)
        st = p.stat()
        delay = delay_ms / 1000.0
        ranges: list[dict[str, float]] = []
        segment_count = max(1, math.ceil(total_duration / segment))
        for index in range(segment_count):
            reference_start = index * segment
            span = max(
                1.0,
                min(120.0, total_duration - reference_start, segment * 2),
            )
            source_start = (reference_start - delay) * rate
            lead = min(span, -source_start / rate) if source_start < 0 else 0.0
            key = _audio_clip_cache_key(
                p,
                mtime_ns=st.st_mtime_ns,
                stream=stream,
                start=max(0.0, source_start),
                dur=span,
                lead=lead,
                rate=rate,
            )
            cached = _clip_cache_path(key, "mp3")
            if cached.exists() and cached.stat().st_size > 0:
                ranges.append(
                    {
                        "start": reference_start,
                        "end": reference_start + span,
                    }
                )
        return {"ranges": ranges}

    @app.get("/api/media/videoclip/cache")
    def media_videoclip_cache(
        path: str = Query(...),
        segment: float = Query(30.0, ge=1.0, le=60.0),
        height: int = Query(480, ge=180, le=1080),
        audio: int | None = Query(None, ge=0),
    ) -> dict:
        """Return the reference-time ranges already cached on disk.

        This is a read-only cache inspection: it never starts ffmpeg. The
        segment grid mirrors the review player's preview URL construction so
        every returned range can play without waiting for a new transcode.
        """
        p = _safe_path(path)
        info = media_mod.probe(p)
        if info is None or info.duration is None or info.duration <= 0:
            return {"ranges": []}
        total_duration = float(info.duration)
        st = p.stat()
        ranges: list[dict[str, float]] = []
        segment_count = max(1, math.ceil(total_duration / segment))
        for index in range(segment_count):
            start = index * segment
            span = max(
                1.0,
                min(120.0, total_duration - start, segment * 2),
            )
            key = _video_clip_cache_key(
                p,
                mtime_ns=st.st_mtime_ns,
                start=start,
                dur=span,
                height=height,
                audio=audio,
            )
            cached = _clip_cache_path(key, "mp4")
            if cached.exists() and cached.stat().st_size > 0:
                ranges.append({"start": start, "end": start + span})
        return {"ranges": ranges}

    @app.get("/api/media/videoclip")
    def media_videoclip(
        path: str = Query(...),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(30.0, gt=0.0, le=120.0),
        height: int = Query(480, ge=180, le=1080),
        audio: int | None = Query(None, ge=0),
    ) -> Response:
        """Return a short, disk-cached H.264 video clip of the visible window.

        The reference audio is muxed into this same clip when requested, so
        the browser plays the HQ picture and English track from one media
        clock. This avoids false sync offsets caused by separately starting an
        audio element and a video element.
        """
        import subprocess

        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        st = p.stat()

        from bankai.web import review_audio

        # The reference track from the file's small listening copy when it has one (review_audio):
        # read from the file, its audio cost more than its picture.
        listening = (
            review_audio.listening_copy(p, audio)
            if audio is not None and review_audio.wanted(p) and review_audio.ready(p) else None
        )

        def command(out: Path, *, gpu: bool) -> list[str]:
            inputs = ["-ss", str(start), "-t", str(dur), "-i", str(p)]
            if listening is not None:
                inputs += ["-ss", str(start), "-t", str(dur), "-i", str(listening)]
            audio_args = (
                ["-map", "1:a:0" if listening is not None else f"0:{audio}", "-c:a", "aac", "-b:a", "128k"]
                if audio is not None
                else ["-an"]
            )
            if gpu:
                # A 4K HDR picture decoded on the CPU ran at a few frames a second: 46 s for a
                # 10 s preview of The Odyssey; on the GPU, 8 s (most of it reading the file).
                return [
                    ffmpeg, "-hide_banner", "-loglevel", "error",
                    "-hwaccel", "cuda", "-hwaccel_output_format", "cuda",
                    *inputs, "-map", "0:v:0", *audio_args,
                    "-vf", f"scale_cuda=-2:{height}:format=yuv420p",
                    "-c:v", "h264_nvenc", "-preset", "p2", "-cq", "30",
                    "-movflags", "+faststart", "-f", "mp4", "-y", str(out),
                ]
            return [
                ffmpeg, "-hide_banner", "-loglevel", "error",
                *inputs, "-map", "0:v:0", *audio_args,
                "-vf", f"scale=-2:{height}",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "30",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", "-y", str(out),
            ]

        def build(out: Path) -> None:
            with _ffmpeg_slot():
                if _GPU_PREVIEW.get("ok", True):
                    done = subprocess.run(command(out, gpu=True), timeout=300, check=False, capture_output=True)
                    if done.returncode == 0 and out.exists() and out.stat().st_size > 0:
                        return
                    log.info("GPU preview failed, the CPU makes it: %s", (done.stderr or b"")[-200:].decode("utf-8", "replace"))
                    # No GPU at all (tests, another machine): not tried again.
                    if b"cuda" in (done.stderr or b"").lower() and b"cannot" in (done.stderr or b"").lower():
                        _GPU_PREVIEW["ok"] = False
                subprocess.run(command(out, gpu=False), timeout=300, check=False)

        key = _video_clip_cache_key(
            p,
            mtime_ns=st.st_mtime_ns,
            start=start,
            dur=dur,
            height=height,
            audio=audio,
        )
        clip = _cached_clip(key, "mp4", build)
        return FileResponse(clip, media_type="video/mp4")

    # ------------------------------------------------------------------
    # Review / approval workflow
    # ------------------------------------------------------------------
    @app.post("/api/review/delay")
    def review_delay(req: DelayRequest) -> dict:
        p = _safe_path(req.path)
        state = review_mod.set_delay(str(p), req.delay_ms)
        return review_mod.to_dict(state)

    @app.post("/api/review/repack")
    def review_repack(req: DelayRequest) -> dict:
        p = _safe_path(req.path)
        if req.atempo is not None and abs(req.atempo - 1.0) > 1e-4:
            result = media_mod.repack_audio_drift(
                p,
                delay_ms=req.delay_ms,
                atempo=req.atempo,
                track_index=req.track_index,
            )
        else:
            result = media_mod.repack_audio_delay(p, delay_ms=req.delay_ms)
        if not result.ok:
            raise HTTPException(status_code=422, detail=result.message)
        review_mod.set_delay(str(p), req.delay_ms)
        return {"ok": True, "message": result.message, "delay_ms": result.delay_ms}

    @app.post("/api/review/approve")
    def review_approve(req: ApproveRequest) -> dict:
        p = _safe_path(req.path)
        current = review_mod.get_state(str(p))
        delay_ms = current.delay_ms if req.delay_ms is None else req.delay_ms
        needs_repack = delay_ms != current.delay_ms or (
            req.atempo is not None and abs(req.atempo - 1.0) > 1e-4
        )
        if needs_repack:
            args = ["review-repack", str(p), "--delay-ms", str(delay_ms)]
            if req.atempo is not None:
                args.extend(["--atempo", str(req.atempo)])
            if req.track_index is not None:
                args.extend(["--track-index", str(req.track_index)])
            job = webjobs.enqueue(kind="repack", title=f"Repack {p.name}", args=args)
            review_mod.set_sync_user_approved(str(p))
            state = review_mod.set_repack(str(p), "repacking", percent=0.0, kind="audio")
            return {**review_mod.to_dict(state), "background": True, "job": job}
        review_mod.set_sync_user_approved(str(p))
        state = review_mod.set_stage(str(p), "approved")
        return {**review_mod.to_dict(state), "background": False}

    @app.post("/api/review/replace-torrent")
    def review_replace_torrent(req: ReplaceTorrentRequest) -> dict:
        p = _safe_path(req.path)
        query = req.query.strip()
        if not query:
            raise HTTPException(status_code=422, detail="torrent query required")
        if req.kind not in {"movie", "episode"}:
            raise HTTPException(status_code=422, detail="kind must be movie or episode")
        args = ["review-replace-torrent", str(p), "--query", query]
        args.extend(["--kind", req.kind])
        if req.series_title:
            args.extend(["--series-title", req.series_title.strip()])
        if req.season is not None:
            args.extend(["--season", str(req.season)])
        if req.episode is not None:
            args.extend(["--episode", str(req.episode)])
        if req.target_runtime_seconds is not None:
            args.extend(["--target-runtime-seconds", str(req.target_runtime_seconds)])
        candidate = req.candidate
        if req.magnet_uri:
            magnet = req.magnet_uri.strip()
            if not magnet.casefold().startswith("magnet:?xt=urn:btih:"):
                raise HTTPException(
                    status_code=422, detail="a valid BitTorrent magnet link is required"
                )
            candidate = TorrentCandidateRequest(
                title=query,
                indexer="Manual magnet",
                download_url=magnet,
                magnet_uri=magnet,
            )
        if candidate is not None:
            args.extend(["--candidate-json", candidate.model_dump_json()])
        job = webjobs.enqueue(
            kind="torrent_replace",
            title=f"Replace torrent {p.name}",
            args=args,
        )
        review_mod.set_sync_user_approved(str(p), False)
        state = review_mod.set_repack(str(p), "repacking", percent=0.0, kind="torrent")
        return {**review_mod.to_dict(state), "background": True, "job": job}

    @app.post("/api/review/approve-batch")
    def review_approve_batch(req: PathsRequest) -> dict:
        approved: list[dict] = []
        errors: list[dict] = []
        for raw in req.paths:
            try:
                p = _safe_path(raw)
            except HTTPException as exc:
                errors.append({"path": raw, "detail": str(exc.detail)})
                continue
            review_mod.set_sync_user_approved(str(p))
            state = review_mod.set_stage(str(p), "approved")
            approved.append(review_mod.to_dict(state))
        return {"approved": approved, "count": len(approved), "errors": errors}

    @app.post("/api/review/transfer")
    def review_transfer(req: PathRequest) -> dict:
        p = _safe_path(req.path)
        state = review_mod.get_state(str(p))
        if state.stage not in {"approved", "transferred"}:
            raise HTTPException(status_code=409, detail="file must be approved before transfer")
        kind = _review_transfer_kind(p, state)
        args = ["transfer-run", str(p), "--kind", kind]
        job = webjobs.enqueue(kind="transfer", title=f"Transfer {p.name}", args=args)
        review_mod.set_transfer(str(p), "transferring", percent=0.0)
        return {"transfer": job}

    @app.post("/api/review/transfer-batch")
    def review_transfer_batch(req: PathsRequest) -> dict:
        """Transfer every approved path (or all approved files when omitted)."""
        targets: list[Path] = []
        errors: list[dict] = []
        if req.paths:
            for raw in req.paths:
                try:
                    targets.append(_safe_path(raw))
                except HTTPException as exc:
                    errors.append({"path": raw, "detail": str(exc.detail)})
        else:
            for path_str, state in review_mod.all_states().items():
                if state.stage == "approved":
                    try:
                        targets.append(_safe_path(path_str))
                    except HTTPException:
                        continue
        jobs: list[dict] = []
        skipped: list[dict] = []
        for p in targets:
            state = review_mod.get_state(str(p))
            if state.stage not in {"approved", "transferred"}:
                skipped.append({"path": str(p), "stage": state.stage})
                continue
            kind = _review_transfer_kind(p, state)
            args = ["transfer-run", str(p), "--kind", kind]
            jobs.append(webjobs.enqueue(kind="transfer", title=f"Transfer {p.name}", args=args))
            review_mod.set_transfer(str(p), "transferring", percent=0.0)
        return {"transferred": jobs, "count": len(jobs), "skipped": skipped, "errors": errors}

    # ------------------------------------------------------------------
    # Server page (media-server contents)
    # ------------------------------------------------------------------
    async def _mas_library_payload(*, include_episodes: bool = True, rescan: bool = False) -> dict:
        from bankai.web import mas_library as mas

        s = get_settings()
        return await mas.library(
            list(s.web.server_movie_dirs),
            list(s.web.server_show_dirs),
            include_episodes=include_episodes,
            rescan=rescan,
        )

    def _encode_stamp() -> int:
        from bankai.web import encode_library

        return encode_library.state_stamp()

    def _manga_releases_stamp() -> int:
        from bankai.web import manga_releases

        with suppress(OSError):
            return manga_releases._path().stat().st_mtime_ns
        return 0

    def _track_cleanup_stamp() -> int:
        from bankai.web import replaced, track_cleanup

        stamps = 0
        for path in (track_cleanup._path("track_cleanup.json"), replaced._path()):
            with suppress(OSError):
                stamps += path.stat().st_mtime_ns
        return stamps

    def _mas_inputs() -> tuple:
        from bankai.web import library_walk

        return (library_walk.generation(),)

    # The page asks with its episodes, so that is the answer kept ready.
    snaps.add(
        "mas_library",
        _mas_library_payload,
        inputs=_mas_inputs,
        tags={"mas"},
        min_interval=10.0,
        max_age=600.0,
    )

    @app.get("/api/mas/library", response_model=None)
    async def mas_library(request: Request, include_episodes: bool = False, rescan: bool = False):
        """The Movies & Shows library, as cards, over the configured roots.

        Its own roots, not the anime ones: the server library below it scans
        all three, this one deliberately scans two.
        """
        if include_episodes and not rescan:
            return snapshots_mod.response(await snaps["mas_library"].get(), request)
        result = await _mas_library_payload(include_episodes=include_episodes, rescan=rescan)
        if rescan:
            snaps["mas_library"].invalidate()
        return result

    @app.get("/api/anime/publishers")
    def anime_publishers() -> dict:
        """The release groups Discover's publisher filter offers (anime settings)."""
        anime = get_settings().anime
        from bankai.web import avistaz

        return {
            "publishers": list(anime.publishers),
            "nekobt_languages": list(anime.nekobt_languages),
            "animez": avistaz.configured("animez"),
        }

    async def _anime_targets(paths: list[str], missing: list[dict], files: list[dict]) -> dict:
        """What the Replace dialog lets a torrent file be picked for: every episode of the ticked
        episodes' seasons (on disk or not), and each file's automatic pick among them (``target``)."""
        from bankai.web import anime_files

        aids = {int(pair[0]) for raw in paths for pair in await asyncio.to_thread(anime_files.of, raw)}
        aids |= {int(row["anilist_id"]) for row in missing if str(row.get("anilist_id") or "").isdigit()}
        if not aids:
            return {}
        listing = await _anime_library_payload()
        key = next((show["key"] for show in listing.get("shows") or [] if aids & set(show.get("anilist_ids") or [])), None)
        if key is None:
            return {}
        detail = await _anime_library_payload(show=key)
        episodes = [row for show in detail.get("shows") or [] for row in show.get("episodes") or []]
        ticked_names = {Path(raw).name for raw in paths}
        seasons = {row.get("season_number") for row in episodes if row.get("path") and Path(row["path"]).name in ticked_names}
        seasons |= {int(row["season_number"]) for row in missing if str(row.get("season_number") or "").isdigit()}
        targets = [
            {
                "key": f"{row['anilist_id']}:{row['anilist_episode']}",
                "anilist_id": row["anilist_id"],
                "anilist_episode": row["anilist_episode"],
                "label": f"S{int(row['season_number']):02d}E{int(row['episode']):02d}",
                "title": row.get("episode_title"),
                "file": Path(row["path"]).name if row.get("path") and not row.get("missing") else None,
                "german": bool(row.get("german_dub")),
            }
            for row in episodes
            if row.get("season_number") in seasons and row.get("anilist_id") and row.get("anilist_episode")
            and row.get("season_number") is not None and row.get("episode") is not None and not row.get("tba")
        ]
        by_file = {target["file"]: target["key"] for target in targets if target["file"]}
        by_label = {target["label"]: target["key"] for target in targets}
        for row in files:
            if row.get("replaces"):
                row["target"] = by_label.get(row["replaces"]) if row.get("fills") else by_file.get(row["replaces"])
        return {"targets": targets}

    @app.post("/api/magnet/preview")
    async def magnet_preview(req: dict) -> dict:
        """What a magnet link is before it replaces anything: name, size, files from the swarm (nothing is
        downloaded), what bankai knows of it, and which ticked file each of its files would replace.
        ``pending`` while the swarm has not answered: ask again."""
        from bankai.web import magnet_preview as preview_mod

        scope = str(req.get("scope") or "anime")
        if scope not in {"anime", "show", "movie"}:
            raise HTTPException(status_code=422, detail="scope must be anime, show or movie")
        paths = [str(path) for path in req.get("paths") or [] if path]
        try:
            missing = [row for row in req.get("missing") or [] if isinstance(row, dict)]
            result = await preview_mod.preview(str(req.get("magnet") or ""), paths, scope, missing)
            if scope == "anime" and not result.get("pending"):
                result.update(await _anime_targets(paths, missing, result.get("files") or []))
            return result
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:  # qBittorrent unreachable or refusing: said, not a 500
            raise HTTPException(status_code=502, detail=f"qBittorrent could not read the magnet: {exc}") from exc

    @app.post("/api/anime/replace-magnet")
    async def anime_replace_magnet(req: dict) -> dict:
        """Replace the ticked episodes of the anime library with a magnet link's torrent."""
        paths = [str(path) for path in req.get("paths") or [] if path]
        missing = [row for row in req.get("missing") or [] if isinstance(row, dict)]
        if not paths and not missing and not req.get("assignments"):
            raise HTTPException(status_code=422, detail="tick the episodes to replace or download")
        try:
            return await erai_mod.replace_from_magnet(
                paths, str(req.get("magnet") or ""), lose_german=bool(req.get("lose_german")), missing=missing,
                assignments=[row for row in req.get("assignments") or [] if isinstance(row, dict)] or None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/mas/uploaders")
    def mas_uploaders() -> dict:
        """Uploaders followed for German audio their release names do not say (web.uploaders)."""
        from bankai.web import uploaders

        return {**uploaders.listing(), "sites": [{"id": key, "label": label} for key, label in uploaders.LABEL.items()]}

    @app.post("/api/mas/uploaders")
    def mas_uploaders_follow(req: dict) -> dict:
        from bankai.web import uploaders

        try:
            return uploaders.follow(str(req.get("site") or ""), str(req.get("name") or ""))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.delete("/api/mas/uploaders/{site}/{name}")
    def mas_uploaders_unfollow(site: str, name: str) -> dict:
        from bankai.web import uploaders

        return uploaders.unfollow(site, name)

    @app.post("/api/mas/replace-magnet")
    async def mas_replace_magnet(req: dict) -> dict:
        """Replace the ticked episodes (or the film) of the Movies & Shows library with a magnet link's torrent.

        The torrent's files go by their audio into the German or English folder the title is in, as a
        followed show's do; each replaces the ticked file of its episode, whatever language that is.
        """
        from bankai.web import direct, mas_follow

        kind, key = str(req.get("kind") or ""), str(req.get("key") or "")
        if kind not in {"show", "movie"}:
            raise HTTPException(status_code=422, detail="kind must be show or movie")
        try:
            info_hash, name = erai_mod.magnet_parts(str(req.get("magnet") or ""))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        value = (await snaps["mas_library"].get()).value
        card = next((row for row in value.get("shows" if kind == "show" else "movies") or [] if row.get("key") == key), None)
        if card is None:
            raise HTTPException(status_code=404, detail="no such title in the library")
        files = card.get("episodes" if kind == "show" else "files") or []
        known = {str(row.get("path")): row for row in files if row.get("path")}
        paths = [str(path) for path in req.get("paths") or [] if str(path) in known]
        # Ticked episodes with no file (a show's aired missing ones): downloaded from the same torrent.
        missing = sorted({
            f"S{int(row['season_number']):02d}E{int(row['episode']):02d}"
            for row in req.get("missing") or []
            if kind == "show" and isinstance(row, dict) and str(row.get("season_number", "")).isdigit() and str(row.get("episode", "")).isdigit()
        })
        if not paths and not missing:
            raise HTTPException(status_code=422, detail="tick the files to replace or the episodes to download")
        followed = mas_follow.get(int(card["tmdb_id"])) if kind == "show" and card.get("tmdb_id") else None
        roots = dict((followed or {}).get("roots") or {})
        # Else the folders the title is in, by language; a language it is in nowhere, the first root of it.
        for row in files:
            if row.get("root"):
                roots.setdefault("English" if str(row["root"]).rstrip("/").endswith("_en") else "German", str(row["root"]))
        for language, root in (await asyncio.to_thread(direct.default_roots, kind)).items():
            roots.setdefault(language, root)
        if not roots.get("German") or not roots.get("English"):
            raise HTTPException(status_code=422, detail="a German and an English folder are needed")
        folder = str((card.get("folders") or [card["title"]])[0])
        dated = re.match(r"^(.*?)\s*\(((?:19|20)\d\d)\)\s*$", folder)
        title, year = (dated.group(1), int(dated.group(2))) if dated else (folder, card.get("year"))
        args = ["direct-download", "--release-title", name, "--kind", kind, "--title", title,
                "--root-german", roots["German"], "--root-english", roots["English"],
                "--magnet-uri", str(req["magnet"]).strip(), "--info-hash", info_hash]
        if year:
            args += ["--year", str(year)]
        if kind == "show":
            codes = sorted({
                f"S{numbers[0]:02d}E{episode:02d}"
                for path in paths if (numbers := direct.file_episode(Path(path).name))
                for episode in range(numbers[1], (numbers[2] or numbers[1]) + 1)
            } | set(missing))
            if not codes:
                raise HTTPException(status_code=422, detail="the ticked files name no episode (SxxEyy)")
            args += ["--episodes", ",".join(codes)]
            seasons = {code[1:3] for code in codes}
            if len(seasons) == 1:
                args += ["--season", str(int(next(iter(seasons))))]
            if followed:
                args += ["--follow", str(card["tmdb_id"])]
        for other in card.get("folders") or []:
            if other != folder:
                args += ["--also-named", other]
        for path in paths:
            args += ["--replace-path", path]
        return await asyncio.to_thread(
            webjobs.enqueue,
            kind=kind,
            title=f"{card['title']} · " + " + ".join(
                part for part in (f"replace {len(paths)}" if paths else "", f"add {len(missing)}" if missing else "") if part
            ) + f" · {name}",
            args=args,
        )

    @app.post("/api/scheduler/passes/{name}/interval")
    def scheduler_pass_interval(name: str, req: dict) -> dict:
        """How often a scheduled pass runs (the Dashboard's Up next); ``seconds: null`` is its default."""
        seconds = req.get("seconds")
        try:
            every = webjobs.set_interval(name, None if seconds is None else float(seconds))
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="no such pass") from exc
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail=f"the interval must be {exc}") from exc
        return {"name": name, "every_seconds": every, "default_seconds": webjobs.default_interval(name)}

    @app.get("/api/system/usage")
    async def system_usage() -> dict:
        """CPU, memory, GPU and network now, for the Dashboard."""
        from bankai.web import system_usage as usage

        return await asyncio.to_thread(usage.sample)

    @app.post("/api/mas/library/delete")
    async def mas_library_delete(req: dict) -> dict:
        """Delete a Movies & Shows title from disk: the folders its files are in (``library_moves.delete_title``)."""
        from bankai.web import library_moves

        kind, key = str(req.get("kind") or ""), str(req.get("key") or "")
        if kind not in {"show", "movie"}:
            raise HTTPException(status_code=422, detail="kind must be show or movie")
        value = (await snaps["mas_library"].get()).value
        card = next((row for row in value.get("shows" if kind == "show" else "movies") or [] if row.get("key") == key), None)
        if card is None:
            raise HTTPException(status_code=404, detail="no such title in the library")
        paths = [str(row["path"]) for row in card.get("episodes" if kind == "show" else "files") or [] if row.get("path")]
        if not paths:
            raise HTTPException(status_code=422, detail="it has no files on disk")
        try:
            return await asyncio.to_thread(library_moves.delete_title, paths, kind)
        except library_moves.MoveError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/mas/library/match")
    async def mas_library_match(req: LibraryMatchRequest) -> dict:
        """Match a library folder to a TMDB title by hand (or undo that)."""
        from bankai.web import mas_library as mas

        item = None
        if req.tmdb_id is not None:
            item = {"tmdb_id": req.tmdb_id, "english_title": req.name, "year": req.year,
                    "poster_url": req.poster_url, "status": req.status}
        # The title's folders, before the match regroups them.
        value = (await snaps["mas_library"].get()).value
        card = next((row for row in value.get("shows" if req.kind == "show" else "movies") or [] if row.get("key") == req.key), None)
        try:
            await asyncio.to_thread(mas.set_match, req.key, req.kind, item)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        renamed: dict = {}
        if item is not None and card is not None and req.name:
            renamed = await _mas_rename_to_match(req.kind, card, req.name, req.year, item)
        snaps["mas_library"].invalidate()
        return {"ok": True, **renamed}

    async def _mas_rename_to_match(kind: str, card: dict, title: str, year: int | None, item: dict) -> dict:
        """The matched title's folders and files take its name, as a download of it would (web/mas_rename.py);
        the match follows the folder to its new name."""
        from bankai.web import mas_library as mas
        from bankai.web import mas_rename

        settings = get_settings()
        roots = [Path(root) for root in (settings.web.server_movie_dirs if kind == "movie" else settings.web.server_show_dirs)]
        folders = set(card.get("folders") or [card.get("key")])
        walked = await asyncio.to_thread(mas._walk, roots)
        sources = [Path(row["path"]) for row in walked if row.get("series") in folders]
        if not sources:
            return {"renamed": {"moved": 0, "files": 0, "skipped": [], "left": ["no files of it on disk"], "folders": []}}
        try:
            result = await asyncio.to_thread(mas_rename.apply, kind, sources, roots, title, year)
        except ValueError as exc:
            return {"renamed": {"moved": 0, "files": 0, "skipped": [str(exc)], "left": [], "folders": []}}
        for folder in result["folders"]:
            await asyncio.to_thread(mas.set_match, folder, kind, item)
        return {"renamed": result}

    @app.post("/api/mas/library/rename/undo")
    async def mas_library_rename_undo(req: dict) -> dict:
        """Put back the last rename a match made (or the one named, ``journal``), last rename first."""
        from bankai.web import mas_rename

        runs = await asyncio.to_thread(mas_rename.journals)
        wanted = str(req.get("journal") or "")
        run = next((path for path in runs if path.name == Path(wanted).name), None) if wanted else (runs[-1] if runs else None)
        if run is None:
            raise HTTPException(status_code=404, detail="no rename to put back")
        settings = get_settings()
        roots = [Path(root) for root in [*settings.web.server_movie_dirs, *settings.web.server_show_dirs]]
        result = await asyncio.to_thread(mas_rename.undo, run, roots)
        snaps["mas_library"].invalidate()
        return result

    async def _mas_card(kind: str, key: str) -> dict:
        """A Movies & Shows library card by its key, with its files; a 404 when there is none."""
        if kind not in {"show", "movie"}:
            raise HTTPException(status_code=400, detail="kind must be show or movie")
        value = (await snaps["mas_library"].get()).value
        for card in value.get("shows" if kind == "show" else "movies") or []:
            if card.get("key") == key:
                if not card.get("tmdb_id"):
                    raise HTTPException(status_code=409, detail="match this title to TMDB first")
                return card
        raise HTTPException(status_code=404, detail="no such title in the library")

    @app.get("/api/mas/artwork")
    async def mas_artwork_panel(kind: str, key: str, refresh: bool = False) -> dict:
        """Each artwork slot of a film or show: the picture chosen here (else Jellyfin's own, as
        Jellyfin shows it now) and TMDB's choice."""
        from bankai.metadata import tmdb
        from bankai.web import mas_artwork

        card = await _mas_card(kind, key)
        seasons = mas_artwork.seasons(card) if kind == "show" else set()
        if tmdb.configured():
            await tmdb.ensure(*mas_artwork.ref(kind, card["tmdb_id"]), seasons, force=refresh)
        slots = await asyncio.to_thread(mas_artwork.panel, kind, int(card["tmdb_id"]), seasons)
        return {
            "tmdb": tmdb.configured(),
            "tmdb_error": dict(tmdb.last_error) or None,
            "slots": await mas_artwork.with_jellyfin(slots, kind, card),
        }

    @app.post("/api/mas/artwork")
    async def mas_artwork_choose(req: dict) -> dict:
        """Choose a slot's picture (``url``), or ``null`` to give it back to Jellyfin; written at once."""
        from bankai.web import mas_artwork

        kind, key, slot = str(req.get("kind") or ""), str(req.get("key") or ""), str(req.get("slot") or "")
        card = await _mas_card(kind, key)
        if slot not in mas_artwork.slot_names(kind, mas_artwork.seasons(card) if kind == "show" else set()):
            raise HTTPException(status_code=422, detail="no such artwork slot for this title")
        url = req.get("url")
        if url is not None and not str(url).startswith(("http://", "https://")):
            raise HTTPException(status_code=422, detail="the picture must be an http(s) address")
        await asyncio.to_thread(mas_artwork.choose, kind, int(card["tmdb_id"]), slot, url)
        pictures = await mas_artwork.apply(kind, int(card["tmdb_id"]), card)
        return {"ok": True, "pictures": pictures}

    @app.get("/api/server/contents")
    def server_contents(rescan: bool = Query(False)) -> dict:
        """Every title straight under each library root -- one row each, a title in two roots twice, so
        each can be dragged to another root -- and manga beside the three video libraries."""
        from bankai.web import library_moves, library_walk

        if rescan:
            media_mod.invalidate_server_cache()

        def listed(root: Path, *, held: bool) -> list[dict]:
            if held:
                top = library_walk.directories(root, rescan=rescan).get(str(root))
                if top is None:
                    return []
                entries = [(name, True) for name in top["subdirs"]] + [(name, False) for name, _size, _mtime in top["files"]]
            else:
                # Manga lives on D:, outside the held tree; one listing of its root.
                try:
                    entries = [(item.name, item.is_dir()) for item in os.scandir(root)]
                except OSError:
                    return []
            return [
                {
                    "name": name if is_dir else Path(name).stem,
                    "present": True,
                    "location": str(root / name),
                    "directory": str(root),
                    "folder": is_dir,
                }
                for name, is_dir in sorted(entries, key=lambda item: item[0].casefold())
                if not name.startswith(".") and name.lower() not in {"desktop.ini", "thumbs.db"}
            ]

        out: dict[str, list[dict]] = {}
        for kind, key in (("movie", "movies"), ("show", "shows"), ("anime", "anime"), ("manga", "manga")):
            out[key] = [row for root in library_moves.roots()[kind] for row in listed(root, held=kind != "manga")]
        return out

    @app.get("/api/library/moves")
    def library_moves_list() -> dict:
        from bankai.web import library_moves

        return {"moves": library_moves.listing()}

    @app.post("/api/library/moves/plan")
    def library_moves_plan(req: LibraryMoveRequest) -> dict:
        from bankai.web import library_moves

        try:
            return library_moves.plan(req.source, req.target_root)
        except library_moves.MoveError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post("/api/library/moves")
    def library_moves_start(req: LibraryMoveRequest) -> dict:
        from bankai.web import library_moves

        try:
            return library_moves.start(req.source, req.target_root)
        except library_moves.MoveError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.get("/api/server/show")
    def server_show(path: str = Query(...)) -> dict:
        s = get_settings()
        target = Path(path).resolve()
        # Anime series drill down into seasons the same way, so their roots
        # have to pass this check too or the rows would not open.
        allowed = [
            Path(d).resolve() for d in [*s.web.server_show_dirs, *s.web.server_anime_dirs]
        ]
        if not any(target == a or a in target.parents for a in allowed):
            raise HTTPException(status_code=403, detail="path not under a configured show dir")
        if not target.is_dir():
            raise HTTPException(status_code=404, detail="not a directory")
        seasons = media_mod.scan_server_show(target)
        return {
            "path": str(target),
            "seasons": [
                {
                    "name": se.name,
                    "season": se.season,
                    "episodes": [
                        {"name": e.name, "path": e.path, "size": e.size} for e in se.episodes
                    ],
                }
                for se in seasons
            ],
        }

    @app.post("/api/server/rename")
    def server_rename(req: ServerRenameRequest) -> dict:
        """Rename a media-server movie or one episode within configured roots."""
        if req.kind not in {"movie", "episode"}:
            raise HTTPException(status_code=422, detail="kind must be movie or episode")
        try:
            title = _validate_media_title(req.title)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        settings = get_settings()
        roots = (
            settings.web.server_movie_dirs if req.kind == "movie" else settings.web.server_show_dirs
        )
        allowed = [Path(root).resolve() for root in roots]
        target = Path(req.path).resolve()
        if not any(root in target.parents for root in allowed):
            raise HTTPException(
                status_code=403, detail="path is outside configured server directories"
            )
        if not target.exists():
            raise HTTPException(status_code=404, detail="server item not found")

        renamed_pairs: list[tuple[Path, Path]] = []
        folder_moved = False
        old_folder = target if target.is_dir() else None
        final_path = target
        try:
            if req.kind == "episode":
                if not target.is_file():
                    raise HTTPException(status_code=422, detail="episode path is not a file")
                destination = target.with_name(f"{title}{target.suffix}")
                if destination.exists() and destination != target:
                    raise HTTPException(
                        status_code=409, detail="an episode with that title already exists"
                    )
                if destination != target:
                    target.rename(destination)
                    renamed_pairs.append((target, destination))
                final_path = destination
            elif target.is_file():
                destination = target.with_name(f"{title}{target.suffix}")
                if destination.exists() and destination != target:
                    raise HTTPException(
                        status_code=409, detail="a movie with that title already exists"
                    )
                if destination != target:
                    target.rename(destination)
                    renamed_pairs.append((target, destination))
                final_path = destination
            else:
                destination = target.parent / title
                if destination.exists() and destination != target:
                    raise HTTPException(
                        status_code=409, detail="a movie folder with that title already exists"
                    )
                # Rename matching video/sidecar basenames before the folder so
                # the movie directory and its contents stay consistently named.
                for child in list(target.iterdir()):
                    if not child.is_file() or child.stem != target.name:
                        continue
                    renamed = child.with_name(f"{title}{child.suffix}")
                    if renamed.exists() and renamed != child:
                        raise HTTPException(
                            status_code=409, detail=f"{renamed.name} already exists"
                        )
                    if renamed != child:
                        child.rename(renamed)
                        renamed_pairs.append((child, renamed))
                if destination != target:
                    target.rename(destination)
                    folder_moved = True
                final_path = destination
        except HTTPException:
            for original, renamed in reversed(renamed_pairs):
                if renamed.exists() and not original.exists():
                    renamed.rename(original)
            raise
        except OSError as exc:
            try:
                if folder_moved and old_folder is not None and final_path.exists():
                    final_path.rename(old_folder)
                for original, renamed in reversed(renamed_pairs):
                    current = old_folder / renamed.name if old_folder is not None else renamed
                    if current.exists() and not original.exists():
                        current.rename(original)
            except OSError:
                log.exception("Could not roll back server rename %s", target)
            raise HTTPException(status_code=500, detail=str(exc)) from exc

        media_mod.invalidate_server_cache()
        return {
            "renamed": final_path != target,
            "kind": req.kind,
            "path": str(final_path),
            "name": title,
            "folder_renamed": folder_moved,
        }

    def _dir_setting(kind: str) -> str:
        key = _SERVER_DIR_KEYS.get(kind)
        if key is None:
            raise HTTPException(
                status_code=400, detail="kind must be movie, show or anime"
            )
        return key

    def _write_dirs(kind: str, dirs: list[str]) -> dict:
        from bankai.cli.main import _set_config_value

        _set_config_value(_dir_setting(kind), dirs)
        reset_settings_cache()
        media_mod.invalidate_server_cache()
        return {"kind": kind, "dirs": dirs}

    @app.get("/api/server/dirs")
    def server_dirs() -> dict:
        s = get_settings()
        return {
            "movie_dirs": [str(p) for p in s.web.server_movie_dirs],
            "show_dirs": [str(p) for p in s.web.server_show_dirs],
            "anime_dirs": [str(p) for p in s.web.server_anime_dirs],
            # Manga's roots are its settings' (Manga -> Settings), shown here, not edited.
            "manga_dirs": [str(s.manga.library_dir), str(s.manga.novels_dir)],
        }

    @app.post("/api/server/dirs")
    def server_dirs_add(req: ServerDirRequest) -> dict:
        _dir_setting(req.kind)
        path = req.path.strip()
        if not path:
            raise HTTPException(status_code=400, detail="path required")
        current = [str(p) for p in media_mod.server_roots(req.kind)]
        if path not in current:
            current.append(path)
        return _write_dirs(req.kind, current)

    @app.delete("/api/server/dirs")
    def server_dirs_remove(req: ServerDirRequest) -> dict:
        _dir_setting(req.kind)
        target = req.path.strip()
        current = [str(p) for p in media_mod.server_roots(req.kind) if str(p) != target]
        return _write_dirs(req.kind, current)

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------
    @app.get("/api/settings")
    def settings_get() -> dict:
        s = get_settings()
        data = s.model_dump(mode="json")
        out: list[dict] = []
        for key in sorted(SAFE_SETTING_KEYS):
            parts = key.split(".")
            cur: Any = data
            for part in parts:
                cur = cur.get(part) if isinstance(cur, dict) else None
            secret = _is_secret_key(key)
            out.append(
                {
                    "key": key,
                    "value": cur,
                    "secret": secret,
                    "is_set": bool(cur),
                }
            )
        return {"settings": out}

    @app.post("/api/settings")
    def settings_set(req: SettingRequest) -> dict:
        if req.key not in SAFE_SETTING_KEYS:
            raise HTTPException(status_code=403, detail="key not editable via web")
        from bankai.cli.main import _set_config_value

        try:
            value = _validate_setting_value(req.key, req.value)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        path, _written = _set_config_value(req.key, value)
        reset_settings_cache()
        if req.key.startswith(("anime.animez_", "avistaz.")):
            from bankai.web import avistaz

            avistaz.forget_token("animez" if req.key.startswith("anime.") else "avistaz")
        if req.key in {"anime.erai_username", "anime.erai_password"}:
            from bankai.web import erai_subs

            # New credentials are tried at once, not after a failed login's pause.
            erai_subs.reset()
        return {"key": req.key, "saved": True, "path": str(path)}

    # ------------------------------------------------------------------
    # WebSocket: live queue + job log stream
    # ------------------------------------------------------------------
    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        await ws.accept()
        from bankai.cli import bgjobs

        follow_job: str | None = None
        try:
            while True:
                # Non-blocking receive for control messages (e.g. follow a job).
                try:
                    msg = await asyncio.wait_for(ws.receive_json(), timeout=0.01)
                    if isinstance(msg, dict) and "follow" in msg:
                        follow_job = msg.get("follow") or None
                except (TimeoutError, ValueError):
                    pass
                payload: dict[str, Any] = {"type": "queue", "jobs": webjobs.snapshot()}
                if follow_job:
                    job = bgjobs.get_job(follow_job)
                    if job is not None:
                        payload["log"] = {"id": job.id, "tail": bgjobs.tail(job, lines=200)}
                await ws.send_json(payload)
                await asyncio.sleep(1.5)
        except WebSocketDisconnect:
            return
        except Exception as exc:  # pragma: no cover - defensive
            log.debug("websocket closed: %s", exc)
            return

    # ------------------------------------------------------------------
    # Static frontend (prebuilt React) — mounted last so /api wins.
    # ------------------------------------------------------------------
    if STATIC_DIR.is_dir() and (STATIC_DIR / "index.html").exists():
        assets = STATIC_DIR / "assets"
        if assets.is_dir():
            from bankai.web.static_assets import AssetFiles

            # Hash-named: cached for good, gzipped (web.static_assets).
            app.mount("/assets", AssetFiles(directory=assets), name="assets")

        # The page names the hash-named bundles, so the page itself must never
        # be served from the browser's cache: a deploy then showed the old
        # build until a hard refresh. The bundles can be cached for good.
        def page() -> Any:
            return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})

        @app.get("/")
        def index() -> Any:
            return page()

        @app.get("/{full_path:path}")
        def spa_fallback(full_path: str) -> Any:
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="not found")
            candidate = STATIC_DIR / full_path
            if candidate.is_file() and candidate.name != "index.html":
                return FileResponse(candidate)
            return page()
    else:

        @app.get("/")
        def placeholder() -> Any:
            return HTMLResponse(
                f"<h1>bankai web</h1><p>Frontend assets not built yet. Run the Vite build and place output in <code>{STATIC_DIR}</code>.</p>"
            )

    return app


def _parse_range(range_header: str, file_size: int) -> tuple[int, int]:
    """Parse a single ``bytes=start-end`` range header."""
    try:
        units, _, rng = range_header.partition("=")
        if units.strip() != "bytes":
            return 0, file_size - 1
        start_s, _, end_s = rng.partition("-")
        start = int(start_s) if start_s else 0
        end = int(end_s) if end_s else file_size - 1
        start = max(0, start)
        end = min(end, file_size - 1)
        if start > end:
            start, end = 0, file_size - 1
        return start, end
    except (ValueError, AttributeError):
        return 0, file_size - 1

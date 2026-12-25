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
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from array import array
from collections.abc import Awaitable, Callable
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from fastapi import HTTPException, Request
from pydantic import BaseModel, ValidationError

from bankai import __version__, net
from bankai.cli import bgjobs as bgjobs_mod
from bankai.config import (
    AnimeAutomationSettings,
    MangaSettings,
    SelectorSettings,
    get_settings,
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


# The VPN's state, asked of gluetun (or the laptop) at most every 10 s: every page's sidebar asks it, and each
# ask took 150 ms, now and then seconds. Connecting or disconnecting through bankai forgets it at once.
_VPN_KEEP_SECONDS = 10.0
_VPN_SEEN: dict[str, Any] = {"at": 0.0, "value": None}


def _vpn_status() -> dict:
    now = time.monotonic()
    source = get_settings().vpn.control_url or ""
    if _VPN_SEEN["value"] is not None and _VPN_SEEN.get("source") == source and now - _VPN_SEEN["at"] < _VPN_KEEP_SECONDS:
        return _VPN_SEEN["value"]
    value = _gluetun_vpn_status() if source else _laptop_vpn_status()
    _VPN_SEEN.update(at=time.monotonic(), value=value, source=source)
    return value


def _forget_vpn_status() -> None:
    _VPN_SEEN.update(at=0.0, value=None, source=None)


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
    # "animez" -- by its .torrent alone (a private tracker: no magnet) --, or "anirena" (its magnet asked at download).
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
    "cinemaz.username",
    "cinemaz.password",
    "cinemaz.pid",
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
    "web.max_direct_downloads",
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

    @asynccontextmanager
    async def _lifespan(_app: Any):
        # Sync endpoints (media probing/transcoding, library scans) run in the
        # anyio threadpool. Give it headroom so a burst of review clips or many
        # open tabs can't starve lightweight endpoints like /api/health.
        migration_task: asyncio.Task | None = None
        erai_task: asyncio.Task | None = None
        queue_task: asyncio.Task | None = None
        snapshot_task: asyncio.Task | None = None
        artwork_task: asyncio.Task | None = None
        index_task: asyncio.Task | None = None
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
                    # The Dashboard is where one lands after a restart: built first, with the sidebar's counts.
                    await registry.warm(first=("dashboard_recent", "dashboard", "sidebar_counts"))
                    await registry.refresher()

                snapshot_task = asyncio.create_task(keep_ready())

                # Once a day the Movies & Shows posters and thumbs: clean art with the title (mas_artwork.keep).
                async def artwork_cards() -> dict:
                    return (await registry["mas_library"].get()).value

                from bankai.web import mas_artwork

                artwork_task = asyncio.create_task(mas_artwork.keep(artwork_cards))

                # Every 15 minutes the library index ZonTV reads (library.db): web.library_index.
                from bankai.web import library_index

                index_task = asyncio.create_task(library_index.keep(artwork_cards))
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
            if artwork_task is not None:
                # A pass running in its thread finishes the title it is on; nothing waits for it.
                artwork_task.cancel()
            if index_task is not None:
                index_task.cancel()
            # The Dashboard's drive reader (a PowerShell on the Windows side).
            from bankai.web import disk_load

            disk_load.stop()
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
    # UI settings kept for every device: web/routes/ui_prefs.py.
    from bankai.web.routes import ui_prefs as _routes_ui_prefs

    _routes_ui_prefs.register(app, locals())

    # ------------------------------------------------------------------
    # Health / meta
    # ------------------------------------------------------------------
    # Health: web/routes/health.py.
    from bankai.web.routes import health as _routes_health

    _routes_health.register(app, locals())

    # ------------------------------------------------------------------
    # Discover
    # ------------------------------------------------------------------
    # Discover: TMDB lists, people, posters and what the library has of them. web/routes/discover.py.
    from bankai.web.routes import discover as _routes_discover

    _exported = _routes_discover.register(app, locals())
    _mark_filmpalast_library = _exported["_mark_filmpalast_library"]

    # The streaming sites and the torrent search. web/routes/sources.py.
    from bankai.web.routes import sources as _routes_sources

    _routes_sources.register(app, locals())

    from bankai.web.routes import direct as _routes_direct

    _routes_direct.register(app, locals())

    # -- Movies & Shows review: German-dubbed releases found by the pass (web/mas_releases.py) ----------

    # Movies & Shows review: German-dubbed releases found by the pass: web/routes/mas_review.py.
    from bankai.web.routes import mas_review as _routes_mas_review

    _routes_mas_review.register(app, locals())

    # Every download kept for good, and its backup: web/routes/archive.py.
    from bankai.web.routes import archive as _routes_archive

    _routes_archive.register(app, locals())

    @app.post("/api/swarm/check")
    async def swarm_check(req: dict) -> dict:
        """Ask the swarms of these review releases now (``{review: "mas" | "anime", ids}``), or of
        torrents in qBittorrent (``{review: "qbittorrent", ids: hashes}``)."""
        from bankai.torrent import swarm
        from bankai.web import anime_german, mas_releases

        module = {"mas": mas_releases, "anime": anime_german}.get(str(req.get("review") or ""))
        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        downloads = req.get("review") == "qbittorrent"
        if (module is None and not downloads) or not ids:
            raise HTTPException(status_code=422, detail="review (mas, anime or qbittorrent) and ids are required")
        if downloads:
            stored = {row["id"]: row for row in await swarm.downloads()}
        else:
            stored = (await asyncio.to_thread(module.load))["releases"]
        try:
            return await swarm.check([stored[ident] for ident in ids[:swarm.PER_PASS] if ident in stored])
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    # -- Anime German dubs: releases with German audio the anime library lacks (web/anime_german.py) -----

    async def _anime_german_payload() -> dict:
        from bankai.web import anime_german

        # The Movies & Shows library: anime films it has in German and its own titles are left out.
        try:
            mas = (await snaps["mas_library"].get()).value or {}
        except Exception as exc:
            log.info("German dub review: no Movies & Shows library: %r", exc)
            mas = None
        return await asyncio.to_thread(anime_german.review, mas)

    # 1-2 s a build, reading the library's folders on G: (which can stall for minutes while qBittorrent
    # writes): kept built, rebuilt as the review, the file index or the track inventory change.
    snaps.add(
        "anime_german",
        _anime_german_payload,
        inputs=snapshots_mod.file_stamps(
            lambda: [bgjobs_mod.jobs_root().parent / name for name in ("anime_german.json", "anime_files.json", "track_inventory.json", "swarm.json")]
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

    @app.post("/api/anime/german/reject")
    async def anime_german_reject(req: dict) -> dict:
        """These releases are not the anime they were matched to, nor are later ones of their name."""
        from bankai.web import anime_german

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        return {"rejected": await asyncio.to_thread(anime_german.reject, ids)}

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
        except Exception as exc:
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
        from bankai.web import anime_german

        row = await asyncio.to_thread(anime_german.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        if not row.get("anilist_id"):
            raise HTTPException(status_code=422, detail="link the release to its anime first")
        aid = int(row["anilist_id"])
        from bankai.web import torrent_files

        # Its files read now if the review's pass has not yet (nekobt's API or its .torrent: a second; a
        # bare magnet waits on the swarm): the preview that follows then answers at once.
        await torrent_files.fetch(row)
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
    # Followed shows, and films from torrents. web/routes/mas_follow.py.
    from bankai.web.routes import mas_follow as _routes_mas_follow

    _routes_mas_follow.register(app, locals())

    # Anime search: nyaa, nekobt, AniRena, AnimeZ. web/routes/anime_search.py.
    from bankai.web.routes import anime_search as _routes_anime_search

    _exported = _routes_anime_search.register(app, locals())
    _kept_listing = _exported["_kept_listing"]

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

    _thumb_previews: dict[tuple, tuple[float, bytes]] = {}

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

        # The settings page asks the same frame on every visit: kept (a few), as long as the file is unchanged.
        try:
            stat = await asyncio.to_thread(video.stat)
            cache_key = (str(video), stat.st_mtime_ns, mode, percent, time_seconds, width)
        except OSError:
            cache_key = None
        kept = _thumb_previews.get(cache_key) if cache_key else None
        if kept is not None:
            at, data = kept
        else:
            at, data = await asyncio.to_thread(grab)
            if at is not None and cache_key:
                _thumb_previews[cache_key] = (at, data)
                while len(_thumb_previews) > 8:
                    _thumb_previews.pop(next(iter(_thumb_previews)))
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

    # bankai's curated genres (web.genres, web.genre_sync): web/routes/genres.py.
    from bankai.web.routes import genres as _routes_genres

    _exported = _routes_genres.register(app, locals())
    _state_files = _exported["_state_files"]

    # -- German age ratings (FSK) of anime and shows --------------------------

    # German age ratings (FSK) of anime and shows: web/routes/age_ratings.py.
    from bankai.web.routes import age_ratings as _routes_age_ratings

    _routes_age_ratings.register(app, locals())

    # -- Audio and subtitle tracks taken out of the libraries' videos ---------

    # Audio and subtitle tracks taken out of the libraries' videos: web/routes/tracks.py.
    from bankai.web.routes import tracks as _routes_tracks

    _routes_tracks.register(app, locals())

    # -- Oversized videos encoded again on the GPU ------------------------------

    # Oversized videos encoded again on the GPU: web/routes/encode.py.
    from bankai.web.routes import encode as _routes_encode

    _routes_encode.register(app, locals())

    # -- Manga and light novels: found on nyaa, matched, downloaded once approved --

    # Manga and light novels: found on nyaa, matched, downloaded once approved: web/routes/manga.py.
    from bankai.web.routes import manga as _routes_manga

    _routes_manga.register(app, locals())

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

    # The anime review and the blacklist. web/routes/anime_review.py.
    from bankai.web.routes import anime_review as _routes_anime_review

    _exported = _routes_anime_review.register(app, locals())
    _label = _exported["_label"]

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

    # The anime queue. web/routes/anime_queue.py.
    from bankai.web.routes import anime_queue as _routes_anime_queue

    _routes_anime_queue.register(app, locals())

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

        # The library's kept snapshot holds every show's episodes (its drawers): read from it, not built anew
        # (2 s), and "Download all available" listed in 13-16 s with the per-show re-reads below.
        await snaps["anime_library"].get()
        drawers = dict(_drawers.get("by_name") or {})
        if drawers:
            def unpack() -> dict:
                return {"shows": [show for raw, _gz, _tag in drawers.values() for show in json.loads(raw)["shows"]]}

            listing = await asyncio.to_thread(unpack)
        else:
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
        "anime_artwork_text.json",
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

    # Updates and the VPN. web/routes/system.py.
    from bankai.web.routes import system as _routes_system

    _routes_system.register(app, locals())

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
        if req.source == "anirena":
            # AniRena's rows carry no info hash: its magnet link (a redirect) gives it, asked now.
            from bankai.web import anirena

            ident = anirena.torrent_id(req.detail_url)
            if ident is None or anirena.torrent_id(req.torrent_url) != ident:
                raise HTTPException(status_code=422, detail="an AniRena download needs its AniRena links")
            try:
                magnet, info_hash = await anirena.magnet(ident)
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"AniRena gave no magnet: {exc}") from exc
            req = req.model_copy(update={"magnet_uri": magnet, "info_hash": info_hash})
            from_nekobt = True  # by its magnet alone, as nekobt's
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

        # Asked of the streaming site each time (0.5 s): kept like the search listings.
        result = await _kept_listing(("series", show, season, site), lambda: list_series_episodes(show, season=season, site=site))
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

            # Built once after a restart: until then every release waiting would count, shown or not.
            await snaps["anime_german"].get()
            counts["anime_german"] = await asyncio.to_thread(anime_german.review_count)
        return {"counts": counts}

    # -- Erai-raws ---------------------------------------------------------

    # The Erai-raws page. web/routes/anime_erai.py.
    from bankai.web.routes import anime_erai as _routes_anime_erai

    _routes_anime_erai.register(app, locals())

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

    # The job queue. web/routes/queue.py.
    from bankai.web.routes import queue as _routes_queue

    _routes_queue.register(app, locals())

    # The Movies & Shows queue table: jobs and files as titles. web/routes/titles.py.
    from bankai.web.routes import titles as _routes_titles

    _routes_titles.register(app, locals())

    # qBittorrent's torrents. web/routes/qbittorrent.py.
    from bankai.web.routes import qbittorrent as _routes_qbittorrent

    _routes_qbittorrent.register(app, locals())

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
    # Media streaming for the review studio: web/routes/media_stream.py.
    from bankai.web.routes import media_stream as _routes_media_stream

    _routes_media_stream.register(app, locals())

    # ------------------------------------------------------------------
    # Audio alignment (waveform review)
    # ------------------------------------------------------------------
    # Waveforms and clips for the review studio. web/routes/media_clips.py.
    from bankai.web.routes import media_clips as _routes_media_clips

    _routes_media_clips.register(app, locals())

    from bankai.web.routes import review as _routes_review

    _routes_review.register(app, locals())

    # ------------------------------------------------------------------
    # Server page (media-server contents)
    # ------------------------------------------------------------------
    # The Movies & Shows library, its titles and its moves: web/routes/mas_library.py.
    from bankai.web.routes import mas_library as _routes_mas_library

    _exported = _routes_mas_library.register(app, locals())
    # The artwork lab: how the automatic artwork is decided, tried with other numbers.
    from bankai.web.routes import artwork_lab as _routes_artwork_lab

    _routes_artwork_lab.register(app, locals())

    # -- the pictures and facts titles are drawn with (web/title_art.py) --
    from bankai.web.routes import title_art as _routes_title_art

    _routes_title_art.register(app, locals())
    _encode_stamp = _exported["_encode_stamp"]
    _manga_releases_stamp = _exported["_manga_releases_stamp"]
    _mas_inputs = _exported["_mas_inputs"]
    _track_cleanup_stamp = _exported["_track_cleanup_stamp"]
    magnet_preview = _exported["magnet_preview"]

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------
    # Settings: web/routes/settings.py.
    from bankai.web.routes import settings as _routes_settings

    _routes_settings.register(app, locals())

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

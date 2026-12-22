"""German subtitles for German-dubbed films and shows that have none (Movies & Shows).

A file with German audio but no German subtitle track and no ``.de.srt`` beside it gets one: German subtitles
are looked up by the title's IMDb id on OpenSubtitles (no account: its REST search, about 30 downloads a day
before a "not a bot" page) and, for an episode, on Gestdown (Addic7ed, no limit). Nothing is written unless it
is shown to fit the file: the German track's speech is read (ffmpeg's silencedetect, once per file, kept) and
the subtitle's cues must line up with it at one clear offset (and maybe a 25/23.976 speed change) -- the same
offset in each quarter of the file, well above how they line up anywhere else. A cut that differs, a broadcast
timing or another film is left out. The fitted subtitle is written shifted to the file, as ``<name>.de.srt``
(``.de.forced.srt`` for the foreign-parts-only one of the same release), and Jellyfin is told.

Anime has no such gap: every German-dubbed anime file carries German subtitles already (Dec 2026).
"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import re
import statistics
import subprocess
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx

from bankai import net
from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.web.state_lock import StateLock

log = get_logger(__name__)

_LOCK = StateLock("mas_subs.json")
OPENSUBTITLES = "https://rest.opensubtitles.org/search"
GESTDOWN = "https://api.gestdown.info"
_HEADERS = {"X-User-Agent": "TemporaryUserAgent", "User-Agent": "TemporaryUserAgent"}

# Downloads from OpenSubtitles in any 24 hours: it shows its bot check after about 30.
DAILY_DOWNLOADS = 20
# Per pass: the pass runs hourly, so a day's budget is spread out, and so are the audio reads (a whole file each).
PASS_DOWNLOADS = 4
PASS_READS = 2
# Searches per pass: a file waiting for the next day's downloads is looked up again each pass.
PASS_SEARCHES = 40
SEARCH_PAUSE = 1.0
# Subtitles tried per file before it is given up on (until RETRY_DAYS later: new ones are uploaded).
TRIES = 3
RETRY_DAYS = 30
# After OpenSubtitles refuses (its bot check, 429): leave it alone this long.
BLOCKED_HOURS = 12

# The fit (see fit()): 50 ms steps, offsets up to a minute either way.
STEP = 0.05
REACH = 60.0
SCALES = (1.0, 25 / 23.976, 23.976 / 25)
# How far the best offset must stand above the others -- in standard deviations of every offset's score, since a
# film of constant talk lines up fairly well anywhere -- and how far apart each quarter's own best may be. Measured
# (Dec 2026): Blade Runner 2049, a BluRay subtitle 14.5 s off, and 12 Angry Men (speech 58% of the time), 13 s off:
# each quarter at the same offset, the next best 3+ s away at least 0.045 lower; another cut or film fails.
MIN_Z = 4.0
MIN_MARGIN = 0.03
QUARTER_SLACK = 1.0

_AD = re.compile(r"https?://|www\.|\.(?:app|com|org|net)\b|opensubtitles|osdb|subtitles? by|untertitel von", re.I)
# Releases cut from the same picture as the library's files (BluRay and web, not DVD or TV): tried first.
_HD = re.compile(r"blu-?ray|bdrip|brrip|bdremux|web-?(?:dl|rip)?\b|amzn|nf\b|dsnp|\b(?:720|1080|2160)p", re.I)
_TIME = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)")


# -- state --------------------------------------------------------------------


def _path() -> Path:
    return bgjobs.jobs_root().parent / "mas_subs.json"


def _speech_dir() -> Path:
    return bgjobs.jobs_root().parent / "mas_subs_speech"


def _cache_path(candidate: dict[str, Any]) -> Path:
    """A subtitle downloaded once is kept: judged again (a better rule, the file replaced) without a download."""
    name = re.sub(r"[^\w.-]", "_", f"{candidate['source']}-{candidate['id']}")[:120]
    return bgjobs.jobs_root().parent / "mas_subs_cache" / f"{name}.srt"


def cached(candidate: dict[str, Any]) -> str | None:
    try:
        return _cache_path(candidate).read_text(encoding="utf-8")
    except OSError:
        return None


def _keep(candidate: dict[str, Any], text: str) -> None:
    path = _cache_path(candidate)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _load() -> dict[str, Any]:
    try:
        raw = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    raw.setdefault("files", {})
    raw.setdefault("downloads", [])
    raw.setdefault("imdb", {})
    return raw


def _save(state: dict[str, Any]) -> None:
    write_json(_path(), state, ensure_ascii=False, separators=(",", ":"))


def _update(fn) -> Any:
    with _LOCK:
        state = _load()
        out = fn(state)
        _save(state)
        return out


def overview() -> dict[str, Any]:
    """What the pass has done, for the Dashboard."""
    state = _load()
    rows = state["files"]
    count = lambda status: sum(row.get("status") == status for row in rows.values())  # noqa: E731
    now = time.time()
    return {
        "added": count("done"),
        "none": count("none"),
        "unfit": count("unfit"),
        "downloads_today": sum(now - float(at) < 86400 for at in state["downloads"]),
        "blocked_until": state.get("blocked_until") if float(state.get("blocked_until") or 0) > now else None,
        "recent": sorted(
            ({"path": path, **row} for path, row in rows.items() if row.get("status") == "done"),
            key=lambda row: -float(row.get("at") or 0),
        )[:20],
    }


# -- subtitles as text ---------------------------------------------------------


def decode(data: bytes, hint: str | None = None) -> str:
    for encoding in ("utf-8-sig", hint, "cp1252"):
        if not encoding:
            continue
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("latin-1")


def parse_srt(text: str) -> list[tuple[float, float, str]]:
    """(start, end, text) per cue; the site's own ads ("www…", "….app", "opensubtitles") left out."""
    out = []
    for block in re.split(r"\n\s*\n", text.replace("\r\n", "\n").replace("\r", "\n")):
        match = _TIME.search(block)
        if not match:
            continue
        body = block[match.end():].strip()
        if not body or _AD.search(body):
            continue
        g = [int(x) for x in match.groups()]
        start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
        end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
        if end > start:
            out.append((start, end, body))
    return out


def _stamp(seconds: float) -> str:
    ms = max(0, round(seconds * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def write_srt(cues: list[tuple[float, float, str]], offset: float = 0.0, scale: float = 1.0) -> str:
    """The cues moved onto the file's time (t * scale + offset); any before its start dropped."""
    blocks = []
    for start, end, body in cues:
        a, b = start * scale + offset, end * scale + offset
        if b <= 0:
            continue
        blocks.append(f"{len(blocks) + 1}\n{_stamp(max(a, 0.0))} --> {_stamp(b)}\n{body}\n")
    return "\n".join(blocks)


# -- the fit -------------------------------------------------------------------


def silences(text: str) -> tuple[list[tuple[float, float]], float]:
    """silencedetect's report: the silent stretches and how long the audio is."""
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", text)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", text)]
    clock = re.findall(r"time=(\d+):(\d+):([\d.]+)", text)
    total = int(clock[-1][0]) * 3600 + int(clock[-1][1]) * 60 + float(clock[-1][2]) if clock else max(ends or [0.0]) + 1
    return list(zip(starts, ends + [total] * (len(starts) - len(ends)))), total


def _prefix(quiet: list[tuple[float, float]], total: float) -> list[int]:
    """Speech so far at each step: a running count of the steps not silent."""
    n = int(total / STEP) + 2
    speech = bytearray(b"\x01") * n
    for start, end in quiet:
        a, b = max(0, int(start / STEP)), min(n, int(end / STEP))
        if b > a:
            speech[a:b] = bytes(b - a)
    acc = [0] * (n + 1)
    running = 0
    for i, value in enumerate(speech):
        running += value
        acc[i + 1] = running
    return acc


def _score(acc: list[int], times: list[tuple[float, float]], offset: float, scale: float) -> float:
    """The share of the cues' time that falls on speech."""
    n = len(acc) - 1
    hit = length = 0
    for start, end in times:
        a, b = int((start * scale + offset) / STEP), int((end * scale + offset) / STEP)
        length += max(0, b - a)
        a, b = max(0, min(n, a)), max(0, min(n, b))
        hit += acc[b] - acc[a]
    return hit / length if length else 0.0


def _grid(acc: list[int], times: list[tuple[float, float]], scale: float) -> list[tuple[float, float]]:
    steps = int(REACH * 2)
    return [(_score(acc, times, o / 2, scale), o / 2) for o in range(-steps, steps + 1)]


def fit(quiet: list[tuple[float, float]], total: float, cues: list[tuple[float, float, str]]) -> dict[str, Any]:
    """Where the cues line up with the speech, and whether that is sure: {ok, offset, scale, score, lift, why}."""
    times = [(start, end) for start, end, _ in cues]
    if len(times) < 40:
        return {"ok": False, "why": f"only {len(times)} cues"}
    acc = _prefix(quiet, total)
    tried = []
    for scale in SCALES:
        grid = _grid(acc, times, scale)
        best = max(grid)
        scores = [s for s, _ in grid]
        tried.append((best[0], best[1], scale, statistics.median(scores), statistics.pstdev(scores) or 1.0))
    score, coarse, scale, median, spread = max(tried)
    score, offset = max((_score(acc, times, coarse + d * STEP, scale), coarse + d * STEP) for d in range(-10, 11))
    z = (score - median) / spread
    result = {"offset": round(offset, 3), "scale": scale, "score": round(score, 3), "lift": round(score - median, 3),
              "z": round(z, 1)}
    if z < MIN_Z:
        return {**result, "ok": False, "why": "no offset lines up clearly"}
    k = len(times) // 4
    for i in range(4):
        part = times[i * k:(i + 1) * k]
        grid = _grid(acc, part, scale)
        top, at = max(grid)
        runner = max((s for s, o in grid if abs(o - at) >= 3), default=0.0)
        if abs(at - offset) > QUARTER_SLACK:
            return {**result, "ok": False, "why": f"quarter {i + 1} lines up {at - offset:+.1f} s apart (another cut)"}
        if top - runner < MIN_MARGIN:
            return {**result, "ok": False, "why": f"quarter {i + 1} has no clear offset"}
    return {**result, "ok": True, "why": ""}


def _audio_index(tracks: list[dict]) -> tuple[int, int] | None:
    """The German audio track: its number among the audio tracks, and its channels."""
    audio = [track for track in tracks if track.get("kind") == "audio"]
    for index, track in enumerate(audio):
        if track.get("lang") == "ger":
            return index, int(track.get("channels") or 2)
    return None


def read_speech(path: Path, tracks: list[dict]) -> tuple[list[tuple[float, float]], float] | None:
    """The German track's silences, read once per file (the whole file is read: minutes) and kept."""
    found = _audio_index(tracks)
    if found is None:
        return None
    try:
        stat = path.stat()
    except OSError:
        return None
    key = hashlib.sha1(f"{path}|{stat.st_size}|{int(stat.st_mtime)}".encode()).hexdigest()
    kept = _speech_dir() / f"{key}.json"
    try:
        raw = json.loads(kept.read_text(encoding="utf-8"))
        return [tuple(pair) for pair in raw["quiet"]], float(raw["total"])
    except (OSError, ValueError, KeyError, TypeError):
        pass
    index, channels = found
    # The centre channel carries the dialogue in 5.1 and up; anything less is mixed down.
    mono = "pan=mono|c0=FC," if channels >= 6 else "aformat=channel_layouts=mono,"
    run = subprocess.run(
        ["nice", "-n", "10", "ffmpeg", "-nostdin", "-hide_banner", "-i", str(path), "-map", f"0:a:{index}",
         "-vn", "-sn", "-dn", "-af", f"{mono}silencedetect=n=-30dB:d=0.25", "-f", "null", "-"],
        capture_output=True, text=True, errors="replace", check=False,
    )
    if run.returncode != 0:
        log.warning("German subtitles: could not read the audio of %s: %s", path, run.stderr[-300:])
        return None
    quiet, total = silences(run.stderr)
    _speech_dir().mkdir(parents=True, exist_ok=True)
    write_json(kept, {"path": str(path), "quiet": quiet, "total": total}, separators=(",", ":"))
    return quiet, total


# -- which files ---------------------------------------------------------------


def sidecars(path: Path) -> list[Path]:
    stem = path.with_suffix("")
    return [Path(f"{stem}.{tag}.srt") for tag in ("de", "ger", "deu", "de.forced", "ger.forced")]


def wanted(entry: dict) -> bool:
    """German audio, no German subtitle track."""
    tracks = entry.get("tracks") or []
    return any(t.get("kind") == "audio" and t.get("lang") == "ger" for t in tracks) and not any(
        t.get("kind") == "subtitles" and t.get("lang") == "ger" for t in tracks
    )


def targets(library: dict[str, Any], inventory: dict[str, dict]) -> list[dict[str, Any]]:
    """Films first, then episodes: {path, kind, tmdb_id, title, season, episode} for every file wanted."""
    out = []
    for card in library.get("movies") or []:
        if not card.get("tmdb_id"):
            continue
        for row in card.get("files") or []:
            entry = inventory.get(str(row.get("path")))
            if entry and wanted(entry):
                out.append({"path": str(row["path"]), "kind": "movie", "tmdb_id": int(card["tmdb_id"]),
                            "title": card.get("title") or card.get("key")})
                break  # the film itself: extras are not given subtitles
    for card in library.get("shows") or []:
        if not card.get("tmdb_id"):
            continue
        for row in card.get("episodes") or []:
            path = row.get("path")
            entry = inventory.get(str(path)) if path else None
            if entry and wanted(entry) and row.get("season_number") is not None and row.get("episode") is not None:
                out.append({"path": str(path), "kind": "show", "tmdb_id": int(card["tmdb_id"]),
                            "title": card.get("title") or card.get("key"),
                            "season": int(row["season_number"]), "episode": int(row["episode"])})
    return out


def _settled(row: dict | None, now: float) -> bool:
    """Done, or given up on recently enough to leave alone."""
    if not row:
        return False
    if row.get("status") == "done":
        return True
    if row.get("status") in {"none", "unfit"}:
        return now - float(row.get("at") or 0) < RETRY_DAYS * 86400
    return False


# -- sources -------------------------------------------------------------------


async def imdb_id(http: httpx.AsyncClient, kind: str, tmdb_id: int) -> str | None:
    key = f"{kind}:{tmdb_id}"
    known = await asyncio.to_thread(lambda: _load()["imdb"].get(key))
    if known is not None:
        return known or None
    from bankai.metadata import tmdb_titles

    if not tmdb_titles.configured():
        return None
    details = await tmdb_titles.details(kind, tmdb_id)
    if details is None:
        return None
    found = str(((details.get("external_ids") or {}).get("imdb_id")) or details.get("imdb_id") or "")
    digits = found.removeprefix("tt") if re.fullmatch(r"tt\d+", found) else ""

    def keep(state: dict) -> None:
        state["imdb"][key] = digits
    await asyncio.to_thread(_update, keep)
    return digits or None


def _candidate(row: dict) -> dict[str, Any] | None:
    link = row.get("SubDownloadLink")
    if not link or str(row.get("SubFormat") or "srt").casefold() != "srt":
        return None
    return {
        "source": "opensubtitles",
        "id": str(row.get("IDSubtitleFile") or link),
        "link": link,
        "release": str(row.get("MovieReleaseName") or "").strip(),
        "forced": str(row.get("SubForeignPartsOnly")) == "1",
        "encoding": row.get("SubEncoding") or None,
        "downloads": int(row.get("SubDownloadsCnt") or 0),
    }


async def search_opensubtitles(http: httpx.AsyncClient, imdb: str, season: int | None = None,
                               episode: int | None = None) -> list[dict[str, Any]]:
    part = f"/episode-{episode}/imdbid-{imdb.zfill(7)}/season-{season}" if season is not None else f"/imdbid-{imdb.zfill(7)}"
    response = await http.get(f"{OPENSUBTITLES}{part}/sublanguageid-ger", headers=_HEADERS, follow_redirects=True)
    response.raise_for_status()
    rows = response.json() if response.content.strip() else []
    found = [c for c in (_candidate(row) for row in rows if isinstance(row, dict)) if c]
    return sorted(found, key=lambda c: (c["forced"], not _HD.search(c["release"]), -c["downloads"]))


async def search_gestdown(http: httpx.AsyncClient, title: str, tmdb_id: int, season: int,
                          episode: int) -> list[dict[str, Any]]:
    response = await http.get(f"{GESTDOWN}/shows/search/{urllib.parse.quote(title, safe='')}")
    if response.status_code != 200:
        return []
    shows = [row for row in (response.json() or {}).get("shows") or [] if row.get("tmdbId") == tmdb_id]
    if not shows:
        return []
    response = await http.get(f"{GESTDOWN}/subtitles/get/{shows[0]['id']}/{season}/{episode}/German")
    if response.status_code != 200:
        return []
    out = []
    for row in (response.json() or {}).get("matchingSubtitles") or []:
        if row.get("completed") is False or not row.get("downloadUri"):
            continue
        out.append({"source": "gestdown", "id": str(row.get("subtitleId") or row["downloadUri"]),
                    "link": GESTDOWN + str(row["downloadUri"]), "release": str(row.get("version") or ""),
                    "forced": False, "encoding": None, "downloads": int(row.get("downloadCount") or 0)})
    return out


class Blocked(Exception):
    """OpenSubtitles stopped handing out downloads (its bot check, or too many)."""


async def download(http: httpx.AsyncClient, candidate: dict[str, Any]) -> str:
    text = await asyncio.to_thread(cached, candidate)
    if text is not None:
        return text
    response = await http.get(candidate["link"], headers=_HEADERS, follow_redirects=True)
    if candidate["source"] == "opensubtitles" and response.status_code in {401, 403, 429}:
        raise Blocked(f"HTTP {response.status_code}")
    response.raise_for_status()
    data = response.content
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    elif candidate["source"] == "opensubtitles" and b"<html" in data[:500].lower():
        raise Blocked("a web page instead of a subtitle")
    text = decode(data, candidate.get("encoding"))
    await asyncio.to_thread(_keep, candidate, text)
    return text


# -- the pass ------------------------------------------------------------------


def _budget(state: dict[str, Any], now: float) -> int:
    if float(state.get("blocked_until") or 0) > now:
        return 0
    state["downloads"] = [at for at in state["downloads"] if now - float(at) < 86400]
    return max(0, DAILY_DOWNLOADS - len(state["downloads"]))


def _write_sidecar(path: Path, text: str, forced: bool) -> Path:
    target = Path(f"{path.with_suffix('')}.de{'.forced' if forced else ''}.srt")
    target.write_text(text, encoding="utf-8")
    return target


async def run(library: dict[str, Any] | None = None) -> dict[str, Any]:
    """One pass: a few files given German subtitles that fit, within the day's downloads."""
    from bankai.web import jellyfin, track_cleanup

    if library is None:
        from bankai.config import get_settings
        from bankai.web import mas_library

        settings = get_settings()
        library = await mas_library.library(list(settings.web.server_movie_dirs), list(settings.web.server_show_dirs),
                                            include_episodes=True)
    inventory = await asyncio.to_thread(track_cleanup.load_inventory)
    files = targets(library, inventory)
    now = time.time()
    state = await asyncio.to_thread(_load)
    todo = [item for item in files if not _settled(state["files"].get(item["path"]), now)]
    result = {"wanted": len(files), "waiting": len(todo), "added": 0, "searched": 0, "downloaded": 0,
              "read": 0, "none": 0, "unfit": 0, "error": None}
    downloads = min(PASS_DOWNLOADS, _budget(state, now))
    reads = PASS_READS

    def note(path: str, **row: Any) -> None:
        def apply(st: dict) -> None:
            st["files"][path] = {**st["files"].get(path, {}), **row, "at": time.time()}
        _update(apply)

    def spent() -> None:
        def apply(st: dict) -> None:
            st["downloads"].append(time.time())
        _update(apply)

    async with net.async_client(timeout=30.0) as http:
        for item in todo:
            if reads <= 0 or result["searched"] >= PASS_SEARCHES:
                break
            path = Path(item["path"])
            if any(await asyncio.to_thread(lambda: [side.exists() for side in sidecars(path)])):  # noqa: B023
                await asyncio.to_thread(note, item["path"], status="done", source="already beside it")
                continue
            imdb = await imdb_id(http, item["kind"], item["tmdb_id"])
            found: list[dict[str, Any]] = []
            try:
                if imdb:
                    found += await search_opensubtitles(http, imdb, item.get("season"), item.get("episode"))
                if item["kind"] == "show":
                    found += await search_gestdown(http, item["title"], item["tmdb_id"], item["season"], item["episode"])
            except (httpx.HTTPError, ValueError) as exc:
                result["error"] = f"search failed: {exc}"
                break
            result["searched"] += 1
            await asyncio.sleep(SEARCH_PAUSE)
            row = state["files"].get(item["path"]) or {}
            tried = set(row.get("tried") or [])
            full = [c for c in found if not c["forced"] and c["id"] not in tried]
            if not full or len(tried) >= TRIES:
                status = "none" if not found else "unfit"
                result[status] += 1
                await asyncio.to_thread(note, item["path"], status=status, found=len(found), tried=sorted(tried))
                continue
            if downloads <= 0:
                full = [c for c in full if c["source"] != "opensubtitles" or _cache_path(c).exists()]
                if not full:
                    continue  # tomorrow's downloads
            entry = inventory.get(item["path"]) or {}
            speech = await asyncio.to_thread(read_speech, path, entry.get("tracks") or [])
            reads -= 1
            result["read"] += 1
            if speech is None:
                await asyncio.to_thread(note, item["path"], status="unfit", why="its German audio could not be read")
                result["unfit"] += 1
                continue
            accepted = None
            for candidate in full[: TRIES - len(tried)]:
                if candidate["source"] == "opensubtitles" and not await asyncio.to_thread(_cache_path(candidate).exists):
                    if downloads <= 0:
                        break
                    downloads -= 1
                    await asyncio.to_thread(spent)
                try:
                    text = await download(http, candidate)
                except Blocked as exc:
                    def block(st: dict) -> None:
                        st["blocked_until"] = time.time() + BLOCKED_HOURS * 3600
                    await asyncio.to_thread(_update, block)
                    result["error"] = f"OpenSubtitles refused downloads ({exc}); trying again in {BLOCKED_HOURS} h"
                    downloads = 0
                    break
                except (httpx.HTTPError, OSError, EOFError) as exc:
                    log.info("German subtitles: %s did not download: %s", candidate["link"], exc)
                    tried.add(candidate["id"])
                    continue
                result["downloaded"] += 1
                tried.add(candidate["id"])
                cues = parse_srt(text)
                verdict = await asyncio.to_thread(fit, speech[0], speech[1], cues)
                log.info("German subtitles for %s from %s: %s", path.name, candidate["release"] or candidate["id"], verdict)
                if verdict["ok"]:
                    accepted = (candidate, cues, verdict)
                    break
            if accepted is None:
                left = [c for c in full if c["id"] not in tried]
                status = "unfit" if not left or len(tried) >= TRIES else "trying"
                if status == "unfit":
                    result["unfit"] += 1
                await asyncio.to_thread(note, item["path"], status=status, found=len(found), tried=sorted(tried))
                if result["error"]:
                    break
                continue
            candidate, cues, verdict = accepted
            written = [await asyncio.to_thread(_write_sidecar, path, write_srt(cues, verdict["offset"], verdict["scale"]), False)]
            # The same release's foreign-parts-only subtitle: on the same times, so the same shift.
            forced = next((c for c in found if c["forced"] and c["release"] and c["release"] == candidate["release"]), None)
            fresh = forced is not None and forced["source"] == "opensubtitles" and not _cache_path(forced).exists()
            if forced and (not fresh or downloads > 0):
                if fresh:
                    downloads -= 1
                    await asyncio.to_thread(spent)
                try:
                    forced_cues = parse_srt(await download(http, forced))
                    if forced_cues:
                        written.append(await asyncio.to_thread(
                            _write_sidecar, path, write_srt(forced_cues, verdict["offset"], verdict["scale"]), True))
                except (Blocked, httpx.HTTPError, OSError, EOFError) as exc:
                    log.info("German subtitles: the forced one for %s did not download: %s", path.name, exc)
            await asyncio.to_thread(
                note, item["path"], status="done", source=candidate["source"], release=candidate["release"],
                offset=verdict["offset"], scale=verdict["scale"], score=verdict["score"], lift=verdict["lift"],
                sidecars=[str(p) for p in written], tried=sorted(tried), title=item["title"],
            )
            await asyncio.to_thread(jellyfin.queue, [path])
            result["added"] += 1
    result["downloads_today"] = (await asyncio.to_thread(overview))["downloads_today"]
    return result

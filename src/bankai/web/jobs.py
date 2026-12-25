"""Web job scheduler: concurrency-limited wrapper around bgjobs.

The web UI enqueues pipeline runs (movies / show episodes) which are
executed by the existing detached background-job supervisor
(:mod:`bankai.cli.bgjobs`). To avoid overloading the box, only
``web.max_concurrent_jobs`` movie/show pipelines run at once; the rest wait in
a persisted pending queue and start as slots free up. Transfers use a separate
unrestricted lane so copying an approved file never waits for a download.
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from bankai import net
from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.torrent.qbittorrent import login_succeeded
from bankai.web import reasons, updates

log = get_logger(__name__)
_LOCK = threading.RLock()
_OPERATION_KINDS = {"transfer", "repack", "torrent_replace"}
_OPERATION_COMMANDS = {"transfer-run", "review-repack", "review-replace-torrent"}
# A running job says nothing about what it is actually doing: waiting on a
# torrent and copying into the library are both "running". The stage key the
# worker already logs distinguishes them, so surface it as the row's phase.
_PHASE_BY_STEP = {
    "torrent": "downloading",
    # Organising and transferring are two copies -- pulling the file off the
    # download host, then writing it into the library -- but they are one
    # state to anyone reading the queue, and the step label still says which
    # half is running.
    "organize": "transferring",
    "transfer": "transferring",
    "repack": "repacking",
    "replace": "replacing",
}
_STREAM_FAILURE_THRESHOLD = 2
_STREAM_FAILURE_WINDOW_SECONDS = 10 * 60
_STREAM_FAILURE_COOLDOWN_SECONDS = 15 * 60
_READ_CONTEXT = threading.local()
_ROW_CACHE_LOCK = threading.Lock()
# Completed jobs never change again.  Cache their parsed log/progress row by
# metadata + log revision so the queue does not re-read hundreds of historical
# logs on every poll.  Running jobs naturally miss whenever their log grows.
_ROW_CACHE: dict[str, tuple[str, dict]] = {}  # job id -> (its revision as JSON text, the row)
# The rows kept on disk too (``job_rows.json``): held in memory alone, the first Dashboard after a restart read
# all 500 jobs' logs again -- 9-15 s before it showed (Dec 2026).
_ROWS_STATE: dict[str, Any] = {"loaded": None, "dirty": False, "saved_at": 0.0}
_ROWS_SAVE_SECONDS = 30.0


def _rows_store() -> Path:
    return bgjobs.jobs_root().parent / "job_rows.json"


def _load_rows() -> None:
    """The kept rows into the cache, once per state folder."""
    path = _rows_store()
    if _ROWS_STATE["loaded"] == path:
        return
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    with _ROW_CACHE_LOCK:
        if _ROWS_STATE["loaded"] != path:
            _ROW_CACHE.clear()
        for job_id, (revision, row) in (raw.items() if isinstance(raw, dict) else []):
            _ROW_CACHE.setdefault(str(job_id), (str(revision), row))
        _ROWS_STATE["loaded"] = path


def _revision_text(revision: tuple[object, ...]) -> str:
    """A revision as kept: JSON text, the same read back from disk as worked out now."""
    return json.dumps(list(revision), default=str)


def _save_rows(*, force: bool = False) -> None:
    """The cache to disk when it changed, at most every 30 s."""
    if not _ROWS_STATE["dirty"] or (not force and time.monotonic() - _ROWS_STATE["saved_at"] < _ROWS_SAVE_SECONDS):
        return
    with _ROW_CACHE_LOCK:
        rows = {job_id: [revision, row] for job_id, (revision, row) in _ROW_CACHE.items()}
        _ROWS_STATE.update(dirty=False, saved_at=time.monotonic())
    try:
        path = _rows_store()
        write_json(path, rows, ensure_ascii=False, separators=(",", ":"), default=str)
    except OSError as exc:
        log.info("job rows not kept: %s", exc)
_ANIME_STORAGE_CACHE_SECONDS = 15.0
_ANIME_STORAGE_STALE_SECONDS = 120.0
_ANIME_CACHE_LOCK = threading.Lock()
_QBIT_COMPLETED_CACHE: tuple[float, frozenset[str]] = (0.0, frozenset())
_QBIT_COMPLETED_REFRESHING = False
_QBIT_COMPLETED_LAST_ATTEMPT = 0.0
_QBIT_STATUS_CLIENT = None
_QBIT_STATUS_SIGNATURE: tuple[str, str, str] | None = None
_ANIME_RESERVE_CACHE: tuple[float, bool] = (0.0, False)


def _is_operation(kind: str | None, args: list[str] | None = None) -> bool:
    """Recognise hidden row-level work, including jobs made by older builds."""
    return bool(kind in _OPERATION_KINDS or (args and args[0] in _OPERATION_COMMANDS))


def _is_anime_job(args: list[str] | None) -> bool:
    return bool(args and args[0] == "anime-download")


def _is_direct_job(args: list[str] | None) -> bool:
    """A movie or show downloaded as it is (Movies & Shows -> Torrents): it only waits on
    qBittorrent, so it takes no pipeline slot; ``_direct_room`` says how many run at once."""
    return bool(args and args[0] == "direct-download")


def _completed_anime_hashes() -> frozenset[str]:
    """Return cached hashes and refresh qBittorrent outside request/queue locks."""

    global _QBIT_COMPLETED_LAST_ATTEMPT, _QBIT_COMPLETED_REFRESHING
    now = time.monotonic()
    with _ANIME_CACHE_LOCK:
        updated_at, hashes = _QBIT_COMPLETED_CACHE
        if now - updated_at < _ANIME_STORAGE_CACHE_SECONDS:
            return hashes
        if (
            not _QBIT_COMPLETED_REFRESHING
            and now - _QBIT_COMPLETED_LAST_ATTEMPT >= _ANIME_STORAGE_CACHE_SECONDS
        ):
            _QBIT_COMPLETED_REFRESHING = True
            _QBIT_COMPLETED_LAST_ATTEMPT = now
            threading.Thread(
                target=_refresh_completed_anime_hashes,
                name="bankai-qbit-completed",
                daemon=True,
            ).start()
        return hashes if now - updated_at <= _ANIME_STORAGE_STALE_SECONDS else frozenset()


def _fetch_completed_anime_hashes() -> frozenset[str]:
    """Fetch completed hashes with a reusable authenticated HTTP session."""

    global _QBIT_STATUS_CLIENT, _QBIT_STATUS_SIGNATURE
    import httpx

    settings = get_settings().qbittorrent
    signature = (settings.url.rstrip("/"), settings.username, settings.password)
    if _QBIT_STATUS_CLIENT is None or signature != _QBIT_STATUS_SIGNATURE:
        if _QBIT_STATUS_CLIENT is not None:
            with suppress(Exception):
                _QBIT_STATUS_CLIENT.close()
        _QBIT_STATUS_CLIENT = net.client(
            base_url=signature[0],
            timeout=httpx.Timeout(60.0, connect=10.0),
            follow_redirects=True,
        )
        _QBIT_STATUS_SIGNATURE = signature
        login = _QBIT_STATUS_CLIENT.post(
            "/api/v2/auth/login",
            data={"username": signature[1], "password": signature[2]},
            headers={"Referer": settings.url},
        )
        if not login_succeeded(login):
            raise RuntimeError(f"qBittorrent login failed ({login.status_code})")

    response = _QBIT_STATUS_CLIENT.get(
        "/api/v2/torrents/info",
        params={"category": settings.category, "filter": "completed"},
    )
    if response.status_code in {401, 403}:
        login = _QBIT_STATUS_CLIENT.post(
            "/api/v2/auth/login",
            data={"username": signature[1], "password": signature[2]},
            headers={"Referer": settings.url},
        )
        if not login_succeeded(login):
            raise RuntimeError(f"qBittorrent login failed ({login.status_code})")
        response = _QBIT_STATUS_CLIENT.get(
            "/api/v2/torrents/info",
            params={"category": settings.category, "filter": "completed"},
        )
    response.raise_for_status()
    from bankai.torrent.qbittorrent import bankai_hash

    return frozenset(
        bankai_hash(row).casefold()
        for row in response.json()
        if row.get("hash") and float(row.get("progress", 0)) >= 1.0
    )


def _refresh_completed_anime_hashes() -> None:
    global _QBIT_COMPLETED_CACHE, _QBIT_COMPLETED_REFRESHING
    try:
        hashes = _fetch_completed_anime_hashes()
        with _ANIME_CACHE_LOCK:
            _QBIT_COMPLETED_CACHE = (time.monotonic(), hashes)
    except Exception as exc:
        log.warning("could not inspect completed Anime torrents: %s", exc)
    finally:
        with _ANIME_CACHE_LOCK:
            _QBIT_COMPLETED_REFRESHING = False


def _anime_reserve_available() -> bool:
    global _ANIME_RESERVE_CACHE
    now = time.monotonic()
    with _ANIME_CACHE_LOCK:
        if now - _ANIME_RESERVE_CACHE[0] < _ANIME_STORAGE_CACHE_SECONDS:
            return _ANIME_RESERVE_CACHE[1]
    from bankai.web.erai import download_free_space_gib, free_space_gib

    free = free_space_gib()
    download_free = download_free_space_gib()
    reserve = get_settings().anime.min_free_space_gib
    ready = free is not None and free > reserve and (
        download_free is None or download_free > reserve
    )
    with _ANIME_CACHE_LOCK:
        _ANIME_RESERVE_CACHE = (now, ready)
    return ready


def _anime_storage_ready(args: list[str] | None) -> bool:
    if not _is_anime_job(args) or "--require-german-subtitles" not in (args or []):
        return True
    info_hash = (bgjobs.argument_value(args, "--info-hash") or "").casefold()
    # A finished torrent needs no additional download space. Let its worker
    # organize and transfer it even while new/incomplete downloads remain held
    # behind the configured reserve.
    if info_hash and info_hash in _completed_anime_hashes():
        return True
    return _anime_reserve_available()


def _pending_path() -> Path:
    return bgjobs.jobs_root().parent / "web_pending.json"


@dataclass
class PendingJob:
    id: str
    kind: str  # "movie" | "show" | "transfer"
    title: str
    args: list[str]
    created_at: float = field(default_factory=time.time)
    retry_of: list[str] = field(default_factory=list)  # bgjobs.BgJob.retry_of


def _load_pending() -> list[PendingJob]:
    p = _pending_path()
    if not p.exists():
        return []
    try:
        return [PendingJob(**row) for row in json.loads(p.read_text() or "[]")]
    except (OSError, json.JSONDecodeError, TypeError):
        return []


def _save_pending(items: list[PendingJob]) -> None:
    p = _pending_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    write_json(p, [asdict(i) for i in items], indent=2)


def _context_jobs() -> list | None:
    return getattr(_READ_CONTEXT, "jobs", None)


def _context_pending() -> list[PendingJob] | None:
    return getattr(_READ_CONTEXT, "pending", None)


def _call_with_jobs(function, jobs: list):
    """Call a no-argument helper against ``jobs`` via the read context."""

    previous_jobs = _context_jobs()
    _READ_CONTEXT.jobs = jobs
    try:
        return function()
    finally:
        if previous_jobs is None:
            with suppress(AttributeError):
                del _READ_CONTEXT.jobs
        else:
            _READ_CONTEXT.jobs = previous_jobs


@contextmanager
def dashboard_read() -> Iterator[None]:
    """Share one reconciled filesystem snapshot across a dashboard request.

    ``/api/titles`` needs pipeline, transfer and repack views.  Previously each
    helper reconciled and scanned the complete job registry independently.
    Keeping the snapshot thread-local preserves the public helper APIs (and
    their tests) while collapsing that repeated work into one pass.
    """

    reconcile()
    previous_jobs = _context_jobs()
    previous_pending = _context_pending()
    _READ_CONTEXT.jobs = bgjobs.list_jobs()
    _READ_CONTEXT.pending = _load_pending()
    try:
        yield
    finally:
        if previous_jobs is None:
            with suppress(AttributeError):
                del _READ_CONTEXT.jobs
        else:
            _READ_CONTEXT.jobs = previous_jobs
        if previous_pending is None:
            with suppress(AttributeError):
                del _READ_CONTEXT.pending
        else:
            _READ_CONTEXT.pending = previous_pending


def _running_count(jobs: list | None = None) -> int:
    """Count active or stopped pipelines against the worker-slot limit.

    A stopped job reserves its slot; otherwise stopping every active job would
    immediately promote queued work and defeat the user's request to halt it.
    """
    return sum(
        1
        for job in (
            jobs
            if jobs is not None
            else (_context_jobs() if _context_jobs() is not None else bgjobs.list_jobs())
        )
        if job.status in {"running", "stopped"}
        and not _is_operation(job.kind, getattr(job, "args", None))
        # Anime publishing is governed by anime.max_concurrent_transfers and is
        # spawned by the release reconciler, not from this queue. Counting it
        # here would let a couple of episode copies stall every movie pipeline.
        and not _is_anime_job(getattr(job, "args", None))
        and not _is_direct_job(getattr(job, "args", None))
    )


def _running_anime_count(jobs: list | None = None) -> int:
    """Anime jobs running now, automatic and by hand: hand-queued ones wait while
    ``anime.max_concurrent_downloads`` run."""
    return sum(
        1
        for job in (jobs if jobs is not None else (_context_jobs() if _context_jobs() is not None else bgjobs.list_jobs()))
        if job.status in {"running", "stopped"} and _is_anime_job(getattr(job, "args", None))
    )


# A direct download that has been given this long and receives nothing leaves its place to the next.
_DIRECT_CHANCE_SECONDS = 15 * 60.0
_PROGRESS_LINE = re.compile(r"BANKAI_PROGRESS stage=(\w+) pct=([\d.]+)(?: speed=(\d+))?")


def _direct_moving(job: bgjobs.BgJob) -> bool:
    """Whether a direct download takes up the line and the disk: a new one, one being sent data, one being filed."""
    if time.time() - (job.started_at or 0) < _DIRECT_CHANCE_SECONDS:
        return True
    try:
        with job.log_path.open("rb") as handle:
            handle.seek(0, 2)
            handle.seek(max(0, handle.tell() - 6000))
            tail = re.sub(r"\x1b\[[0-9;]*m", "", handle.read().decode("utf-8", "replace"))
    except OSError:
        return False
    lines = _PROGRESS_LINE.findall(tail)
    if not lines:
        return False
    stage, _percent, speed = lines[-1]
    return stage != "torrent" or int(speed or 0) > 0


def _direct_room(jobs: list | None = None) -> int:
    """How many more direct downloads may start: fifty at once, each of tens of gigabytes, stopped qBittorrent and G:
    for an hour (Dec 24 2026)."""
    limit = max(1, get_settings().web.max_direct_downloads)
    running = [
        job for job in (jobs if jobs is not None else (_context_jobs() if _context_jobs() is not None else bgjobs.list_jobs()))
        if job.status == "running" and _is_direct_job(getattr(job, "args", None))
    ]
    return limit - sum(1 for job in running if _direct_moving(job))


def _norm_job_title(title: str) -> str:
    import re

    t = title.lower()
    t = re.sub(r"\(\d{4}\)", "", t)
    t = re.sub(r"[^a-z0-9]+", "", t)
    return t


def _running_titles(jobs: list | None = None) -> set[str]:
    """Normalised titles of all running jobs, including transfers.

    Transfer titles are prefixed with ``Transfer`` and therefore cannot clash
    with pipeline titles, but including them prevents a double-click from
    starting two copies of the same approved file.
    """
    return {
        _norm_job_title(job.title)
        for job in (
            jobs
            if jobs is not None
            else (_context_jobs() if _context_jobs() is not None else bgjobs.list_jobs())
        )
        if job.status in {"running", "stopped"}
    }


def enqueue(*, kind: str, title: str, args: list[str], retry_of: list[str] | None = None) -> dict:
    """Queue a job. Transfers start immediately; pipelines obey the limit.

    Refuses to queue a duplicate of something already running or already
    pending (same title) — two copies would race on the same extract dir and
    one would fail with no obvious reason.
    """
    with _LOCK:
        settings = get_settings()
        limit = max(1, settings.web.max_concurrent_jobs)
        nt = _norm_job_title(title)
        pending = _load_pending()
        if nt and (nt in _running_titles() or any(_norm_job_title(p.title) == nt for p in pending)):
            return {"status": "duplicate", "title": title}
        paused = updates.maintenance_active()
        if not paused and kind in _OPERATION_KINDS:
            job = bgjobs.spawn(kind=kind, title=title, args=args, retry_of=retry_of)
            return {"status": "running", "id": job.id, "title": title}
        # An anime job counts against the anime limit, not the pipelines' (which it never
        # counted against): without one, "Download all" started every episode at once.
        room = (
            _running_anime_count() < max(1, settings.anime.max_concurrent_downloads)
            if _is_anime_job(args)
            else _direct_room() > 0 if _is_direct_job(args) else _running_count() < limit
        )
        if not paused and room and _anime_storage_ready(args):
            job = bgjobs.spawn(kind=kind, title=title, args=args, retry_of=retry_of)
            return {"status": "running", "id": job.id, "title": title}
        item = PendingJob(id=uuid.uuid4().hex[:8], kind=kind, title=title, args=args, retry_of=list(retry_of or []))
        pending.append(item)
        _save_pending(pending)
        return {"status": "queued", "id": item.id, "title": title}


def reconcile() -> int:
    """Promote pending jobs, bypassing pipeline slots for transfers."""
    with _LOCK:
        if updates.maintenance_active():
            return 0
        pending = _load_pending()
        if not pending:
            return 0
        settings = get_settings()
        limit = max(1, settings.web.max_concurrent_jobs)
        jobs = bgjobs.list_jobs()
        # Keep these no-argument calls compatible with existing scheduler
        # hooks/tests while they consume the shared context internally.
        running_titles = _call_with_jobs(_running_titles, jobs)
        running_count = _call_with_jobs(_running_count, jobs)
        anime_running = _running_anime_count(jobs)
        direct_room = _direct_room(jobs) if any(_is_direct_job(item.args) for item in pending) else 0
        anime_limit = max(1, settings.anime.max_concurrent_downloads)
        started = 0

        # Migrate transfers queued by older releases immediately, even when a
        # movie/show pipeline currently occupies every configured slot.
        transfer_items = [item for item in pending if item.kind in _OPERATION_KINDS]
        pending = [item for item in pending if item.kind not in _OPERATION_KINDS]
        for item in transfer_items:
            nt = _norm_job_title(item.title)
            if nt and nt in running_titles:
                continue
            try:
                bgjobs.spawn(
                    kind=item.kind,
                    title=item.title,
                    args=item.args,
                    created_at=item.created_at,
                    retry_of=item.retry_of,
                )
                running_titles.add(nt)
                if not _is_operation(item.kind, item.args):
                    running_count += 1
                started += 1
            except Exception as exc:  # pragma: no cover - spawn failure
                log.warning("failed to start pending job %s: %s", item.id, exc)

        # A cluster of stream-extraction failures generally means the shared
        # hoster/browser path is unhealthy, not that every queued title is
        # invalid. Keep the remaining queue intact until the source has had a
        # chance to recover. Explicit Force start remains available as a
        # deliberate canary and operations above are never held back.
        cooldown_until = _call_with_jobs(_stream_failure_cooldown_until, jobs)
        if pending and cooldown_until is not None:
            log.warning("stream source circuit open; non-Anime pipelines are paused")

        while pending:
            # Each kind by its own limit: an anime job by the anime limit, the rest by the
            # pipelines'; one waiting for room does not hold back the other kind.
            index = next(
                (
                    i
                    for i, item in enumerate(pending)
                    if (cooldown_until is None or _is_anime_job(item.args) or _is_direct_job(item.args))
                    and _anime_storage_ready(item.args)
                    and (
                        anime_running < anime_limit
                        if _is_anime_job(item.args)
                        else direct_room > 0 if _is_direct_job(item.args) else running_count < limit
                    )
                ),
                None,
            )
            if index is None:
                break
            item = pending.pop(index)
            nt = _norm_job_title(item.title)
            if nt and nt in running_titles:
                continue  # already running -> drop the duplicate instead of colliding
            try:
                bgjobs.spawn(
                    kind=item.kind,
                    title=item.title,
                    args=item.args,
                    created_at=item.created_at,
                    retry_of=item.retry_of,
                )
                running_titles.add(nt)
                if _is_anime_job(item.args):
                    anime_running += 1
                elif _is_direct_job(item.args):
                    direct_room -= 1
                else:
                    running_count += 1
                started += 1
            except Exception as exc:  # pragma: no cover - spawn failure
                log.warning("failed to start pending job %s: %s", item.id, exc)
        _save_pending(pending)
        return started


# Reconciling releases means talking to qBittorrent about every tracked
# torrent, which is far heavier than promoting a pending job and does not need
# to happen on every tick.
_RELEASE_RECONCILE_SECONDS = 20.0
# Identifying every episode's encode is a one-off crawl of the whole library.
# It runs in slices so it never competes for long with publishing, and reads
# the held library tree, so a pass with nothing left to probe costs nothing.
_CODEC_SWEEP_SECONDS = 60.0
_CODEC_SWEEP_BATCH = 40
# Each episode's picture for Jellyfin, where the settings say (see anime_thumbs): the
# same kind of one-off crawl, a frame each, a slice a minute.
_THUMB_SWEEP_SECONDS = 60.0
_THUMB_SWEEP_BATCH = 20
# Telling Jellyfin which episodes, seasons and shows bankai changed (see jellyfin).
_JELLYFIN_SECONDS = 60.0
# Looking, without downloading, whether HEVC upgrades exist, for the library's
# tags (see erai.check_hevc_upgrades): a few AniList entries a pass, each a
# handful of Nyaa searches.
_HEVC_CHECK_SECONDS = 600.0
_HEVC_CHECK_ENTRIES = 3
# The same for the library's missing episodes (see anime_missing): releases
# with German looked for, a few AniList entries a pass, none downloaded.
_MISSING_CHECK_SECONDS = 600.0
_MISSING_CHECK_ENTRIES = 3
# Whether each anime episode is the episode it is filed as (see anime_verify):
# a file's keyframes against TMDB's stills, a few minutes of files a pass.
_VERIFY_SECONDS = 120.0
_VERIFY_BUDGET = 240.0
# German subtitles Erai-raws uploaded later, fetched for library episodes
# without German (see erai_subs): a few lookups a pass, with the member login.
_GERMAN_SUBS_SECONDS = 900.0
_GERMAN_SUBS_EPISODES = 5
# How often the held library tree is checked against the disk: the delay
# before a newly published episode shows in the libraries.
_LIBRARY_WALK_SECONDS = 60.0
_WALK_TOOK = [0.0]
# Superseded and month-old finished jobs are moved out of the jobs directory,
# which every snapshot visits; see bgjobs.archive_finished_jobs.
_JOB_ARCHIVE_SECONDS = 3600.0
# How often the anime library's AniList data and layout are brought up to
# date, a little at a time; see anime_maintenance.
_ANIME_METADATA_SECONDS = 300.0
# How often Erai-raws' feeds are read for new releases and their subtitles.
_ERAI_SITE_SECONDS = 600.0
# The library's audio and subtitle tracks, read a slice a minute, and the
# tracks the user switched off taken out, one file at a time (see track_cleanup).
_TRACK_READ_SECONDS = 60.0
_TRACK_CLEAN_SECONDS = 60.0
_BROWSER_AUDIO_SECONDS = 60.0
# The libraries' oversized videos encoded again on the GPU, one at a time (see encode_library).
_ENCODE_SECONDS = 60.0
# Manga and light novels (see manga_releases): nyaa's newest literature uploads
# and a few followed series searched, every manga.poll_interval_seconds (this
# is only what the dashboard says); approved ones followed in qBittorrent.
_MANGA_DISCOVER_SECONDS = 900.0
_MANGA_RECONCILE_SECONDS = 30.0
_GENRE_SYNC_SECONDS = 3600.0
# Shows followed in English (see mas_follow): their missing episodes looked for, a few searches a pass.
_MAS_FOLLOW_SECONDS = 600.0
# German-dubbed films and shows on the indexers (see mas_releases), kept for review.
_MAS_REVIEW_SECONDS = 1800.0
# German releases whose download ended are settled this often (web.anime_german.settle).
GERMAN_SETTLE_SECONDS = 300.0
# German-dubbed anime the library lacks (web.anime_german): every source read, for review.
_ANIME_GERMAN_SECONDS = 1800.0


# The scheduler's periodic passes as the dashboard shows them: what each does,
# when it is next due and whether one is running right now.
# AvistaZ / AnimeZ torrents held to seed (torrent.seeding): their time is counted in hours.
_PRIVATE_SEEDING_SECONDS = 30 * 60.0
# Uploaders followed for German audio their names do not say (web.uploaders): a slice of their uploads read.
_UPLOADERS_SECONDS = 15 * 60.0
# German-dubbed films and shows without German subtitles (web.mas_subs): a few fitted each hour.
_MAS_SUBS_SECONDS = 3600.0
# Every download kept for good (web.archive): finished ones taken in, the weekly backup; their seeds asked for, a few
# an hour; and a release looked for where the library's own torrent is not known.
_ARCHIVE_SECONDS = 5 * 60.0
_ARCHIVE_CHECK_SECONDS = 3600.0
_ARCHIVE_SUBSTITUTES_SECONDS = 15 * 60.0
# Library files without a fingerprint of their content (web.fingerprints): a slice each turn, in a thread.
_FINGERPRINTS_SECONDS = 5 * 60.0
# Files waiting for review with their audio not read once yet (web.review_audio): queued.
_REVIEW_AUDIO_SECONDS = 10 * 60.0
# The reviews' releases, their swarms asked (torrent.swarm): the due ones each turn.
_SWARM_CHECK_SECONDS = 10 * 60.0
_PASS_LABELS: dict[str, tuple[str, float]] = {
    "release_reconcile": ("Publish finished downloads", _RELEASE_RECONCILE_SECONDS),
    "library_walk": ("Check the libraries for changes", _LIBRARY_WALK_SECONDS),
    "codec_sweep": ("Identify episode encodes", _CODEC_SWEEP_SECONDS),
    "thumb_sweep": ("Take episode pictures", _THUMB_SWEEP_SECONDS),
    "jellyfin_refresh": ("Tell Jellyfin what changed", _JELLYFIN_SECONDS),
    "hevc_check": ("Look for HEVC upgrades", _HEVC_CHECK_SECONDS),
    "missing_check": ("Look for missing episodes", _MISSING_CHECK_SECONDS),
    "anime_verify": ("Check episodes are the ones they are filed as", _VERIFY_SECONDS),
    "german_subs": ("Add German subtitles from Erai-raws", _GERMAN_SUBS_SECONDS),
    "anime_metadata": ("Keep anime metadata and layout current", _ANIME_METADATA_SECONDS),
    "job_archive": ("Archive old jobs, tidy failed anime downloads", _JOB_ARCHIVE_SECONDS),
    "erai_site": ("Read Erai-raws' subtitle lists", _ERAI_SITE_SECONDS),
    "track_read": ("Read the libraries' audio and subtitle tracks", _TRACK_READ_SECONDS),
    "track_clean": ("Take out the tracks switched off", _TRACK_CLEAN_SECONDS),
    "browser_audio": ("Make Dolby and DTS audio AAC", _BROWSER_AUDIO_SECONDS),
    "manga_discover": ("Look for manga and light novels", _MANGA_DISCOVER_SECONDS),
    "manga_reconcile": ("Download approved manga", _MANGA_RECONCILE_SECONDS),
    "genre_sync": ("Write curated genres to Jellyfin", _GENRE_SYNC_SECONDS),
    "mas_follow": ("Download followed shows", _MAS_FOLLOW_SECONDS),
    "mas_review": ("Look for German-dubbed films and shows", _MAS_REVIEW_SECONDS),
    "anime_german": ("Look for German-dubbed anime", _ANIME_GERMAN_SECONDS),
    "swarm_check": ("Ask whether waiting releases are really seeded", _SWARM_CHECK_SECONDS),
    "private_seeding": ("Remove private torrents once seeded", _PRIVATE_SEEDING_SECONDS),
    "review_audio": ("Read large files' audio for review", _REVIEW_AUDIO_SECONDS),
    "uploaders": ("Read releases' descriptions for German audio", _UPLOADERS_SECONDS),
    "mas_subs": ("Add German subtitles to German-dubbed films and shows", _MAS_SUBS_SECONDS),
    "fingerprints": ("Fingerprint library files by their picture", _FINGERPRINTS_SECONDS),
    "archive": ("Keep the archive of downloads, and its backup", _ARCHIVE_SECONDS),
    "archive_check": ("Ask whether archived torrents are still seeded", _ARCHIVE_CHECK_SECONDS),
    "archive_substitutes": ("Find torrents for what the archive lacks", _ARCHIVE_SUBSTITUTES_SECONDS),
}
_PASSES: dict[str, dict] = {}

# Intervals changed on the Dashboard (Up next -> a pass's row), by pass name,
# in pass_intervals.json; a pass not in it keeps its default above.
_INTERVAL_LOCK = threading.Lock()
MIN_INTERVAL_SECONDS = 10.0
MAX_INTERVAL_SECONDS = 7 * 86400.0
# A pass whose interval was shortened runs at its last run + the new interval,
# not after the old one is up: monotonic time it is due, by pass name.
_SOONER: dict[str, float] = {}


def _intervals_path() -> Path:
    return bgjobs.jobs_root().parent / "pass_intervals.json"


def _interval_overrides() -> dict[str, float]:
    try:
        raw = json.loads(_intervals_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(k): float(v) for k, v in raw.items() if isinstance(v, (int, float))} if isinstance(raw, dict) else {}


def default_interval(name: str) -> float:
    if name == "manga_discover":
        return float(get_settings().manga.poll_interval_seconds)
    return float(_PASS_LABELS[name][1])


def interval(name: str) -> float:
    """How often a pass runs: as changed on the Dashboard, else its default."""
    return _interval_overrides().get(name) or default_interval(name)


def set_interval(name: str, seconds: float | None) -> float:
    """Change how often a pass runs (None: back to its default). Returns the interval now."""
    if name not in _PASS_LABELS:
        raise KeyError(name)
    if seconds is not None and not MIN_INTERVAL_SECONDS <= float(seconds) <= MAX_INTERVAL_SECONDS:
        raise ValueError(f"between {MIN_INTERVAL_SECONDS:g} seconds and {MAX_INTERVAL_SECONDS / 86400:g} days")
    with _INTERVAL_LOCK:
        overrides = _interval_overrides()
        if seconds is None or float(seconds) == default_interval(name):
            overrides.pop(name, None)
        else:
            overrides[name] = float(seconds)
        path = _intervals_path()
        write_json(path, overrides, indent=1)
    every = interval(name)
    row = _PASSES.get(name) or {}
    if row.get("due_at") and row.get("last_run"):
        # Due sooner now: from its last run, not from when the old interval ends.
        due_wall = float(row["last_run"]) + every
        if due_wall < float(row["due_at"]):
            _SOONER[name] = time.monotonic() + max(0.0, due_wall - time.time())
            row["due_at"] = max(time.time(), due_wall)
    return every


def soon(name: str) -> None:
    """A pass due at the scheduler's next turn (one running carries on; it is due again after)."""
    _SOONER[name] = time.monotonic()


def _due(name: str, next_at: float) -> bool:
    """Is a pass due: its time has come, or a shorter interval brought it forward."""
    now = time.monotonic()
    if now >= next_at:
        _SOONER.pop(name, None)
        return True
    sooner = _SOONER.get(name)
    if sooner is not None and now >= sooner:
        _SOONER.pop(name, None)
        return True
    return False


def _pass_due(name: str, next_monotonic: float) -> None:
    row = _PASSES.setdefault(name, {"running": False, "last_run": None, "task": None})
    row["due_at"] = time.time() + max(0.0, next_monotonic - time.monotonic())


@contextmanager
def _pass_running(name: str) -> Iterator[None]:
    row = _PASSES.setdefault(name, {"running": False, "last_run": None, "task": None})
    row["running"] = True
    row["last_run"] = time.time()
    try:
        yield
        row["error"] = None
    except Exception as exc:
        # Kept for the dashboard; the caller logs it and carries on.
        row["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        row["running"] = False


def _pass_task(name: str, task: asyncio.Future) -> None:
    row = _PASSES.setdefault(name, {"running": False, "last_run": None, "task": None})
    row["task"] = task
    row["last_run"] = time.time()


def _pass_result(name: str, result: object) -> None:
    """What a pass did, kept to say on the dashboard after it is done."""
    _PASSES.setdefault(name, {"running": False, "last_run": None, "task": None})["result"] = result


def _plural(count: int, one: str, many: str | None = None) -> str:
    return f"{count} {one if count == 1 else (many or one + 's')}"


def _service_error(name: str, result: object) -> str | None:
    """A service a pass depends on that refused it -- AniList, Jikan -- in words, since when."""
    if name == "german_subs" and isinstance(result, dict):
        return result.get("error") or None  # Erai-raws refusing the login
    if name != "anime_metadata" or not isinstance(result, dict):
        return None
    out = []
    for service, key in (("AniList", "anilist_error"), ("MyAnimeList (Jikan)", "jikan_error")):
        error = result.get(key)
        if isinstance(error, dict) and error.get("message"):
            since = time.strftime("%H:%M", time.localtime(float(error.get("since") or error.get("at") or 0)))
            out.append(f"{service} unreachable since {since}: {error['message']}")
    return " · ".join(out) or None


def _pass_summary(name: str, result: object) -> str | None:
    """A pass's last result in words, for the dashboard."""
    if not isinstance(result, dict):
        return None
    number = lambda key: int(result.get(key) or 0)  # noqa: E731
    if name == "anime_metadata":
        if result.get("skipped"):
            return str(result["skipped"])
        bits = [
            text
            for count, text in (
                (number("laid_out"), _plural(number("laid_out"), "collection") + " laid out"),
                (number("pictures"), _plural(number("pictures"), "poster or artwork", "posters & artwork") + " downloaded"),
                (number("moved"), _plural(number("moved"), "file") + " moved into place"),
                (number("nfo_written"), _plural(number("nfo_written"), "NFO file") + " written"),
                (number("fetched"), _plural(number("fetched"), "AniList record") + " refreshed"),
                (number("episode_titles"), _plural(number("episode_titles"), "show") + " given MyAnimeList episode titles"),
                (number("collections_grown"), _plural(number("collections_grown"), "collection") + " grown"),
            )
            if count
        ]
        if bits:
            return ", ".join(bits)
        return None if _service_error(name, result) else "Everything already current"
    if name == "release_reconcile":
        words = {
            "transferring": "publishing",
            "complete": "finished, waiting to publish",
            "downloading": "downloading",
            "queued": "waiting in qBittorrent",
            "held": "held",
            "deleting": "removing their torrent",
            "waiting_for_automation": "waiting for automation",
            "adopted": "taken up to be filed (no job had them)",
            "leftover_removed": "leftover torrents removed",
            "unowned": "in qBittorrent with no job (left for a look)",
        }
        bits = [f"{number(key)} {text}" for key, text in words.items() if number(key)]
        return " · ".join(bits) or "No releases in flight"
    if name == "codec_sweep":
        return f"{_plural(number('probed'), 'encode')} identified, {number('remaining')} to go"
    if name == "hevc_check":
        return (
            f"{_plural(number('checked'), 'entry', 'entries')} checked, "
            f"{_plural(number('upgrades_found'), 'upgrade')} found, {number('remaining')} to go"
        )
    if name == "mas_review":
        return f"{_plural(number('added'), 'new release')} for review, {number('found')} German releases looked at"
    if name == "anime_german":
        return (
            f"{_plural(number('added'), 'new release')} for review, {number('found')} German anime releases looked at, "
            f"{_plural(number('descriptions'), 'description')} read"
        )
    if name == "missing_check":
        return (
            f"{_plural(number('checked'), 'entry', 'entries')} checked, "
            f"{_plural(number('episodes_found'), 'episode')} found, {number('remaining')} to go"
        )
    if name == "german_subs":
        if result.get("skipped"):
            return str(result["skipped"])
        unknown = (
            f", {_plural(number('unidentified'), 'episode')} without a known release"
            if number("unidentified")
            else ""
        )
        return (
            f"{_plural(number('checked'), 'episode')} checked, "
            f"{_plural(number('added'), 'German subtitle')} added, {number('remaining')} to go{unknown}"
        )
    if name == "jellyfin_refresh":
        if number("failed"):
            from bankai.web import jellyfin

            return "Jellyfin could not be asked: " + str(jellyfin.last_error.get("message") or "no answer")
        return f"{_plural(number('refreshed'), 'item')} refreshed in Jellyfin, {number('remaining')} to go"
    if name == "track_read":
        if not number("read") and not number("remaining"):
            return f"All {number('files')} files read"
        return f"{_plural(number('read'), 'file')} read, {number('remaining')} to go"
    if name == "track_clean":
        if result.get("error"):
            return f"{Path(str(result.get('path') or '')).name}: {result['error']}"
        if result.get("idle"):
            return str(result["idle"])
        saved = int(result.get("saved") or 0) / 2**20
        return f"{Path(str(result.get('path') or '')).name}: {saved:.0f} MiB freed"
    if name == "browser_audio":
        if result.get("error"):
            return f"{Path(str(result.get('path') or '')).name}: {result['error']}"
        if result.get("idle") or result.get("skipped"):
            return str(result.get("idle") or result.get("skipped"))
        return (
            f"{Path(str(result.get('path') or '')).name}: {number('replaced')} made AAC, {number('added')} added"
        )
    if name == "manga_discover":
        if result.get("skipped"):
            return "Off in the manga settings"
        if result.get("error"):
            return f"nyaa could not be read: {result['error']}"
        return (
            f"{_plural(number('found'), 'new release')} to review; "
            f"{_plural(number('searched'), 'series', 'series')} searched of {number('followed')} followed"
        )
    if name == "genre_sync":
        if result.get("idle"):
            return str(result["idle"])
        failed = f", {number('failed')} failed" if result.get("failed") else ""
        return f"{_plural(number('written'), 'title')} written{failed}, {number('remaining')} to go"
    if name == "mas_follow":
        if result.get("error"):
            return f"Prowlarr could not be searched: {result['error']}"
        if not number("followed"):
            return "No show followed"
        held = "; held: a drive is short on room" if result.get("held_for_space") else ""
        return (
            f"{_plural(number('searched'), 'search', 'searches')}, {_plural(number('queued'), 'download')} started, "
            f"{number('found_nothing')} found nothing ({_plural(number('followed'), 'show')} followed){held}"
        )
    if name == "uploaders":
        waiting = f", {number('waiting')} to read" if number("waiting") else ""
        return f"{_plural(number('read'), 'description')} read, {number('german')} with German audio{waiting}"
    if name == "archive":
        return f"{number('total'):,} downloads kept, {number('added')} new" + (", backup saved" if number("saved") else "")
    if name == "archive_check":
        return f"{_plural(number('checked'), 'torrent')} asked, {number('alive')} seeded"
    if name == "archive_substitutes":
        return f"{_plural(number('looked'), 'title')} looked up, {number('found')} found, {number('remaining')} to go"
    if name == "fingerprints":
        moved = f", {_plural(number('moved'), 'file')} found moved" if number("moved") else ""
        failed = f", {number('failed')} unreadable" if number("failed") else ""
        if not number("remaining") and not number("taken"):
            return f"Every library file fingerprinted ({number('known')})"
        return f"{_plural(number('taken'), 'file')} fingerprinted{failed}{moved}, {number('remaining')} to go"
    if name == "mas_subs":
        if not number("waiting"):
            return f"Every German-dubbed file has German subtitles or none to be found ({number('wanted')} without)"
        added = f"{_plural(number('added'), 'file')} given German subtitles, " if number("added") else ""
        return (
            f"{added}{number('searched')} looked up, {number('unfit')} with none that fit, {number('none')} with none at all; "
            f"{number('waiting')} waiting, {number('downloads_today')} of 20 downloads used today"
        )
    if name == "review_audio":
        return f"{_plural(number('queued'), 'file')} queued" if number("queued") else "Every large file waiting for review is read"
    if name == "swarm_check":
        if result.get("skipped"):
            return str(result["skipped"])
        return (
            f"{_plural(number('checked'), 'swarm')} asked, {number('alive')} with a seed that answered; "
            f"{number('dead')} dead in all, {number('remaining')} to go"
        )
    if name == "private_seeding":
        removed = f"{_plural(number('removed'), 'torrent')} done seeding removed, " if number("removed") else ""
        return f"{removed}{_plural(number('held'), 'private torrent')} still seeding"
    if name == "manga_reconcile":
        if result.get("idle"):
            return str(result["idle"])
        return f"{number('active')} downloading, {number('filed')} filed"
    if name == "anime_verify":
        wrong = f", {number('wrong')} not what they are filed as" if number("wrong") else ""
        return f"{_plural(number('checked'), 'episode')} checked{wrong}, {number('remaining')} to go"
    if name == "thumb_sweep":
        if number("held_for_space"):
            return "Held: the library disk is short on room"
        failed = f", {number('failed')} failed" if number("failed") else ""
        return f"{_plural(number('made'), 'picture')} written{failed}, {number('remaining')} to go"
    return None


def _pass_progress(name: str) -> dict | None:
    """What a running pass is at, for the passes that say: the layout, the HEVC search."""
    if name == "anime_metadata":
        from bankai.web import anime_layout

        return dict(anime_layout.progress)
    if name == "hevc_check":
        from bankai.web import erai as erai_mod

        return dict(erai_mod.hevc_progress) or None
    if name == "anime_verify":
        from bankai.web import anime_verify

        return dict(anime_verify.progress) or None
    if name == "missing_check":
        from bankai.web import anime_missing

        return dict(anime_missing.progress) or None
    if name == "mas_review":
        from bankai.web import mas_releases

        return dict(mas_releases.progress) or None
    if name == "anime_german":
        from bankai.web import anime_german

        return dict(anime_german.progress) or None
    if name == "swarm_check":
        from bankai.torrent import swarm

        return dict(swarm.progress) or None
    if name == "mas_follow":
        from bankai.web import mas_follow

        current = dict(mas_follow.progress)
        return {"step": f"Searching {current['query']}"} if current.get("query") else None
    if name == "german_subs":
        from bankai.web import erai_subs

        return dict(erai_subs.progress) or None
    if name in ("manga_discover", "manga_reconcile"):
        from bankai.web import manga_releases

        current = dict(manga_releases.progress)
        steps = {"series": "Learning the library's series", "feed": "Reading nyaa's newest uploads", "filing": "Filing"}
        if current.get("step") == "search":
            return {"step": f"Searching for {current.get('series')}"}
        if current.get("step") in steps:
            return {"step": " ".join(filter(None, (steps[current["step"]], current.get("series"))))}
        return None
    if name == "track_clean":
        from bankai.web import track_cleanup

        current = track_cleanup.current_progress()
        return {"step": "Writing " + Path(current["path"]).name + " anew"} if current.get("path") else None
    if name == "browser_audio":
        from bankai.web import browser_audio

        current = browser_audio.current_progress()
        steps = {"encoding": "Encoding the AAC of", "writing": "Writing", "checking": "Checking"}
        return {"step": f"{steps.get(current.get('step'), 'Writing')} {Path(current['path']).name}"} if current.get("path") else None
    return None


def scheduled_passes() -> list[dict]:
    """Every periodic pass: its label, interval, next due time and whether it runs now."""
    out = []
    from bankai.web import library_worker

    in_worker = library_worker.delegated()
    for name, (label, _default) in _PASS_LABELS.items():
        every = interval(name)
        # Run by the library worker: its heartbeat says how it went.
        row = library_worker.pass_row(name) if in_worker and name in library_worker.PASSES else _PASSES.get(name, {})
        task = row.get("task")
        running = bool(row.get("running") or (task is not None and not task.done()))
        if task is not None and task.done() and not task.cancelled():
            failure = task.exception()
            if failure is None:
                row["result"], row["error"] = task.result(), None
            else:
                row["error"] = f"{type(failure).__name__}: {failure}"
        out.append(
            {
                "name": name,
                "label": label,
                "every_seconds": every,
                "default_seconds": default_interval(name),
                "due_at": row.get("due_at"),
                "last_run": row.get("last_run"),
                "running": running,
                # The layout says what it is at: laying out, downloading posters (n of m).
                "progress": _pass_progress(name) if running else None,
                "summary": _pass_summary(name, row.get("result")),
                "error": row.get("error") or _service_error(name, row.get("result")),
            }
        )
    return out


def running_operations() -> list[dict]:
    """Transfers, repacks and torrent replacements running now: their own lane."""
    return [
        {"id": job.id, "kind": job.kind, "title": job.title, "started_at": job.started_at}
        for job in bgjobs.list_jobs()
        if job.status == "running" and _is_operation(job.kind, getattr(job, "args", None))
    ]


async def _refresh_library() -> None:
    """Keep the library tree current."""
    from bankai.web import library_walk

    began = time.monotonic()
    await asyncio.to_thread(library_walk.refresh_all)
    _WALK_TOOK[0] = time.monotonic() - began


# Failed anime downloads tidied by the hourly archive pass (tidy_failed_anime).
_TIDY_RETRY_CODES = frozenset({"timeout", "network", "download_client", "transfer"})
_TIDY_MAX_ATTEMPTS = 3
_TIDY_RETRIES_PER_PASS = 15
_TIDY_WAIT_SECONDS = 15 * 60


def _tidy_path() -> Path:
    return bgjobs.jobs_root().parent / "anime_retries.json"


def tidy_failed_anime(*, now: float | None = None) -> dict[str, int]:
    """Failed anime downloads either go or run again; none sits in the queue dead.

    Gone: a job that can never run again (named by AniDB or TVDB, before AniList, or for a
    blacklisted entry) or whose work is done -- the episode is in the library, or its release
    replaced by another. Run again: one that failed for a passing reason (qBittorrent timing
    out, a dropped connection, a restart cutting it off), up to three times, a few each pass --
    137 downloads asked for at once had qBittorrent time out on all of them (Oct 2026).
    Any other failure stays for a look.

    A release recorded "done" or "duplicate" is no sign the library has the episode: "duplicate"
    only says another release had claimed it. Taking that for done removed My Hero Academia
    S07E05-08's jobs while their torrents downloaded on, and nothing filed them (Oct 2026).
    """
    from bankai.web import anime_files, erai, reasons

    now = time.time() if now is None else now
    try:
        attempts = json.loads(_tidy_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        attempts = {}
    held = anime_files.by_entry()
    releases = erai.state_for_reading().get("releases") or {}
    done_states = {erai.REPLACED_STATUS, "superseded"}
    # A blacklisted entry is never downloaded again: its failed jobs go, they are not run
    # again -- Utawarerumono's, run again the night after it was blacklisted (Oct 2026).
    blocked = erai._policy_anilist_ids()
    # A job a release still points at is the release's to judge and retry: a record removed
    # here left Mushoku Tensei's release "transferring" with no job, forever.
    owned = {str(release.get("job_id")) for release in releases.values() if isinstance(release, dict) and release.get("job_id")}
    result = {"removed": 0, "retried": 0, "kept": 0}
    for job in sorted(bgjobs.list_jobs(), key=lambda row: row.finished_at or 0):
        args = list(job.args or [])
        if job.status != "failed" or not args or args[0] != "anime-download" or job.id in owned:
            continue
        aid = bgjobs.argument_value(args, "--anilist-id") or ""
        episode = bgjobs.argument_value(args, "--episode") or ""
        info_hash = (bgjobs.argument_value(args, "--info-hash") or "").casefold()
        release = releases.get(info_hash) or {}
        gone = (
            "an AniDB/TVDB job" if not aid.isdigit()
            else "the show is blacklisted" if int(aid) in blocked
            else "the episode is in the library" if episode.isdigit() and int(episode) in held.get(int(aid), {})
            else f"its release is {release['status']}" if release.get("status") in done_states
            else None
        )
        if gone:
            if job.delete():
                log.info("[queue] failed %s removed: %s", job.title, gone)
                result["removed"] += 1
            continue
        key = f"{info_hash or job.title}|{episode}"
        code = (reasons.classify_reason(bgjobs.failure_reason(job) or "Timed out") or ("other", ""))[0]
        tries = int((attempts.get(key) or {}).get("count") or 0)
        if (
            code not in _TIDY_RETRY_CODES
            or tries >= _TIDY_MAX_ATTEMPTS
            or result["retried"] >= _TIDY_RETRIES_PER_PASS
            or now - float(job.finished_at or 0) < _TIDY_WAIT_SECONDS
        ):
            result["kept"] += 1
            continue
        queued = enqueue(kind=job.kind, title=job.title, args=args)
        if queued.get("status") in {"running", "queued", "duplicate"}:
            job.delete()
            attempts[key] = {"count": tries + 1, "at": now}
            result["retried"] += 1
            log.info("[queue] failed %s run again (%s, attempt %d)", job.title, code, tries + 1)
    path = _tidy_path()
    write_json(path, attempts, ensure_ascii=False)
    return result


def set_cli_option(args: list[str], option: str, value: str) -> list[str]:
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


async def _torrents_held() -> set[str]:
    """The hashes qBittorrent holds, lower-case; empty when it cannot be asked (nothing is then resumed)."""
    from bankai.torrent.qbittorrent import QBittorrentClient

    try:
        async with QBittorrentClient(timeout=30.0) as qbit:
            return {row.hash.casefold() for row in await qbit.list_torrents()}
    except Exception as exc:
        log.info("qBittorrent could not list its torrents: %r", exc)
        return set()


# Movies and shows cut off by a restart (resume_cut_off_downloads): taken up again on their torrent.
_RESUME_MAX_ATTEMPTS = 3


def resume_cut_off_downloads(in_qbittorrent: set[str], *, now: float | None = None) -> dict[str, int]:
    """Failed movie and show downloads whose process a restart ended run again on their own torrent.

    A reboot ends every job's process (a bankai-web restart does not); its download was marked
    failed and nothing took it up, while qBittorrent went on downloading for nobody -- Steve at
    25% after the reboot of Nov 30 2026. Only a job that died without a word (no exit code, no
    error in its log) and whose torrent qBittorrent still has (``in_qbittorrent``, lower-case
    hashes) is run again, on that torrent (``--info-hash``, as the Retry button does), at most
    three times; a slow or seederless torrent is no reason to stop (processor.direct).
    """
    now = time.time() if now is None else now
    try:
        attempts = json.loads(_tidy_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        attempts = {}
    result = {"resumed": 0, "kept": 0}
    for job in sorted(bgjobs.list_jobs(), key=lambda row: row.finished_at or 0):
        args = list(job.args or [])
        if job.status != "failed" or not args or args[0] != "direct-download":
            continue
        torrent = (job.torrent_hash or "").casefold()
        if job.exit_code is not None or not torrent or torrent not in in_qbittorrent or bgjobs.failure_reason(job):
            continue
        key = f"direct|{torrent}"
        tries = int((attempts.get(key) or {}).get("count") or 0)
        if tries >= _RESUME_MAX_ATTEMPTS or now - float(job.finished_at or 0) < _TIDY_WAIT_SECONDS:
            result["kept"] += 1
            continue
        queued = enqueue(
            kind=job.kind, title=job.title, args=set_cli_option(args, "--info-hash", torrent),
            retry_of=[job.id, *job.retry_of],
        )
        if queued.get("status") in {"running", "queued", "duplicate"}:
            bgjobs.archive(job)
            attempts[key] = {"count": tries + 1, "at": now}
            result["resumed"] += 1
            log.info("[queue] %s cut off by a restart: taken up again on its torrent (attempt %d)", job.title, tries + 1)
    if result["resumed"]:
        write_json(_tidy_path(), attempts, ensure_ascii=False)
    return result


def _archive_jobs() -> int:
    from bankai.web import erai

    # A release points at its job, and one in "transferring" with no job to
    # find would be counted as still running forever.
    state = erai.state_for_reading()
    keep = {
        str(release["job_id"])
        for release in (state.get("releases") or {}).values()
        if isinstance(release, dict) and release.get("job_id")
    }
    return bgjobs.archive_finished_jobs(keep_ids=keep)


async def _track_read() -> None:
    from bankai.web import track_cleanup

    result = await asyncio.to_thread(track_cleanup.read_tracks)
    _pass_result("track_read", result)


async def _anime_verify() -> None:
    from bankai.web import anime_verify

    with _pass_running("anime_verify"):
        result = await asyncio.to_thread(anime_verify.run, seconds=_VERIFY_BUDGET)
    _pass_result("anime_verify", result)


async def _encode() -> None:
    from bankai.web import encode_library

    await asyncio.to_thread(encode_library.encode_next)


async def _track_clean() -> None:
    from bankai.web import track_cleanup

    result = await asyncio.to_thread(track_cleanup.clean_next)
    _pass_result("track_clean", result or {"idle": "Nothing to take out now"})


async def _browser_audio() -> None:
    from bankai.web import browser_audio

    result = await asyncio.to_thread(browser_audio.convert_next)
    _pass_result("browser_audio", result or {"idle": "Nothing to do now"})


async def _manga_discover() -> None:
    from bankai.web import manga_releases

    _pass_result("manga_discover", await manga_releases.discover())


async def _manga_reconcile() -> None:
    from bankai.web import manga_releases

    _pass_result("manga_reconcile", await manga_releases.reconcile() or {"idle": "Nothing downloading"})


async def _uploaders() -> None:
    from bankai.web import uploaders

    _pass_result("uploaders", await uploaders.run())


async def _archive() -> None:
    from bankai.web import archive

    with suppress(Exception):  # qBittorrent not answering: next time
        await archive.keep_finished()
    result = await asyncio.to_thread(archive.collect)
    saved = await asyncio.to_thread(archive.backup)
    _pass_result("archive", {**result, "saved": saved["saved"]})


async def _archive_check() -> None:
    from bankai.web import archive

    _pass_result("archive_check", await archive.check())


async def _archive_substitutes() -> None:
    from bankai.web import archive_fetch

    _pass_result("archive_substitutes", await archive_fetch.substitutes())


async def _fingerprints() -> None:
    from bankai.web import fingerprints

    with _pass_running("fingerprints"):
        _pass_result("fingerprints", await asyncio.to_thread(fingerprints.sweep))


async def _mas_subs() -> None:
    from bankai.web import mas_subs

    with _pass_running("mas_subs"):
        _pass_result("mas_subs", await mas_subs.run())


async def _swarm_check() -> None:
    from bankai.torrent import swarm

    _pass_result("swarm_check", await swarm.run())


async def _private_seeding() -> None:
    from bankai.torrent import seeding

    held = len(await asyncio.to_thread(seeding.listing))
    removed = await seeding.release_done()
    _pass_result("private_seeding", {"removed": len(removed), "held": held - len(removed)})


async def _genre_sync() -> None:
    from bankai.web import genre_sync

    result = await genre_sync.apply()
    _pass_result("genre_sync", {**result, "failed": len(result.get("failed") or [])} if "written" in result else result)


async def _hevc_check() -> dict:
    from bankai.web import erai as erai_mod

    result = await erai_mod.check_hevc_upgrades(entries=_HEVC_CHECK_ENTRIES)
    _pass_result("hevc_check", result)
    return result


async def _thumb_sweep() -> dict:
    from bankai.web import anime_thumbs

    result = await asyncio.to_thread(anime_thumbs.sweep, Path(get_settings().transfer.anime_shows_dir), limit=_THUMB_SWEEP_BATCH)
    _pass_result("thumb_sweep", result)
    if result["made"]:
        log.info("Wrote %d episode picture(s); %d still to go", result["made"], result["remaining"])
    return result


async def _mas_follow() -> None:
    from bankai.web import mas_follow

    _pass_result("mas_follow", await mas_follow.run())


def _reconcile_aside() -> dict[str, int]:
    """The release reconciler in a loop of its own, run in a thread (see the scheduler)."""
    from bankai.web import erai

    return asyncio.run(erai.reconcile_releases())


async def scheduler(*, poll_seconds: float = 2.0) -> None:
    """Dispatch queued work continuously, independent of an open browser page."""

    next_release_pass = 0.0
    next_codec_pass = 0.0
    next_thumb_pass = 0.0
    thumb_task: asyncio.Future | None = None
    hevc_task: asyncio.Future | None = None
    next_jellyfin_pass = 0.0
    next_hevc_check = 0.0
    next_missing_check = time.monotonic() + 60.0
    missing_task: asyncio.Future | None = None
    next_german_subs = time.monotonic() + 90.0
    german_subs_task: asyncio.Future | None = None
    next_walk_pass = time.monotonic() + _LIBRARY_WALK_SECONDS
    walk_task: asyncio.Future | None = None
    next_archive_pass = 0.0
    next_metadata_pass = time.monotonic() + 30.0
    metadata_task: asyncio.Future | None = None
    next_erai_pass = time.monotonic() + 20.0
    erai_task: asyncio.Future | None = None
    next_track_read = time.monotonic() + 45.0
    track_read_task: asyncio.Future | None = None
    next_verify = time.monotonic() + 240.0
    verify_task: asyncio.Future | None = None
    next_track_clean = time.monotonic() + 120.0
    track_clean_task: asyncio.Future | None = None
    next_browser_audio = time.monotonic() + 150.0
    browser_audio_task: asyncio.Future | None = None
    from bankai.web import browser_audio, encode_library, library_worker, track_cleanup

    # The passes that rewrite library files: here, or in the library worker's own process
    # (BANKAI_LIBRARY_WORKER=external), which a restart of this one leaves running.
    in_worker = library_worker.delegated()
    if not in_worker and not await asyncio.to_thread(library_worker.claim, wait=False):
        # The worker has them already: never two processes on one file.
        log.warning("The library worker runs encode, browser audio and track cleanup; this process leaves them to it")
        in_worker = True
    if not in_worker:
        await asyncio.to_thread(browser_audio.recover)
        # A copy a restart cut off is thrown away before anything else is cleaned.
        await asyncio.to_thread(track_cleanup.recover)
        await asyncio.to_thread(encode_library.recover)
    next_encode = time.monotonic() + 60.0
    encode_task: asyncio.Future | None = None
    next_manga_discover = time.monotonic() + 120.0
    manga_discover_task: asyncio.Future | None = None
    next_manga_reconcile = time.monotonic() + 30.0
    manga_reconcile_task: asyncio.Future | None = None
    next_genre_sync = time.monotonic() + 300.0
    genre_sync_task: asyncio.Future | None = None
    _pass_due("genre_sync", next_genre_sync)
    next_mas_follow = time.monotonic() + 180.0
    mas_follow_task: asyncio.Future | None = None
    _pass_due("mas_follow", next_mas_follow)
    next_mas_review = time.monotonic() + 240.0
    mas_review_task: asyncio.Future | None = None
    _pass_due("mas_review", next_mas_review)
    next_anime_german = time.monotonic() + 300.0
    anime_german_task: asyncio.Future | None = None
    # German releases whose download ended leave the review (web.anime_german.settle): every few minutes.
    next_german_settle = time.monotonic() + 60.0
    german_settle_task: asyncio.Future | None = None
    _pass_due("anime_german", next_anime_german)
    next_uploaders = time.monotonic() + 150.0
    uploaders_task: asyncio.Future | None = None
    _pass_due("uploaders", next_uploaders)
    next_mas_subs = time.monotonic() + 600.0
    mas_subs_task: asyncio.Future | None = None
    _pass_due("mas_subs", next_mas_subs)
    # The archive's three passes (web.archive): when each is next, and its run.
    archive_next = {"archive": time.monotonic() + 240.0, "archive_check": time.monotonic() + 900.0, "archive_substitutes": time.monotonic() + 600.0}
    archive_runs = {"archive": _archive, "archive_check": _archive_check, "archive_substitutes": _archive_substitutes}
    archive_tasks: dict[str, asyncio.Future] = {}
    for name, at in archive_next.items():
        _pass_due(name, at)
    next_fingerprints = time.monotonic() + 420.0
    fingerprints_task: asyncio.Future | None = None
    _pass_due("fingerprints", next_fingerprints)
    next_review_audio = time.monotonic() + 90.0
    _pass_due("review_audio", next_review_audio)
    next_swarm_check = time.monotonic() + 150.0
    swarm_check_task: asyncio.Future | None = None
    _pass_due("swarm_check", next_swarm_check)
    next_private_seeding = time.monotonic() + 120.0
    private_seeding_task: asyncio.Future | None = None
    _pass_due("private_seeding", next_private_seeding)
    from bankai.web import manga_releases

    _pass_due("manga_discover", next_manga_discover)
    _pass_due("track_read", next_track_read)
    _pass_due("anime_verify", next_verify)
    _pass_due("library_walk", next_walk_pass)
    _pass_due("anime_metadata", next_metadata_pass)
    _pass_due("erai_site", next_erai_pass)
    _pass_due("missing_check", next_missing_check)
    while True:
        # Off to the side: AniList is asked a few times a pass, and laying
        # out a collection is renames over 9p.
        if _due("anime_metadata", next_metadata_pass) and (metadata_task is None or metadata_task.done()):
            next_metadata_pass = time.monotonic() + interval("anime_metadata")
            _pass_due("anime_metadata", next_metadata_pass)
            if metadata_task is not None and metadata_task.exception() is not None:
                log.warning("anime metadata pass failed: %r", metadata_task.exception())
            from bankai.web import anime_maintenance

            metadata_task = asyncio.ensure_future(anime_maintenance.run())
            _pass_task("anime_metadata", metadata_task)
        if _due("erai_site", next_erai_pass) and (erai_task is None or erai_task.done()):
            next_erai_pass = time.monotonic() + interval("erai_site")
            _pass_due("erai_site", next_erai_pass)
            if erai_task is not None and erai_task.exception() is not None:
                log.warning("Erai-raws feed read failed: %r", erai_task.exception())
            from bankai.web import erai_site

            erai_task = asyncio.ensure_future(erai_site.refresh())
            _pass_task("erai_site", erai_task)
        # Off to the side: a slice of ffprobe header reads over 9p.
        if _due("track_read", next_track_read) and (track_read_task is None or track_read_task.done()):
            next_track_read = time.monotonic() + interval("track_read")
            _pass_due("track_read", next_track_read)
            if track_read_task is not None and track_read_task.exception() is not None:
                log.warning("track read failed: %r", track_read_task.exception())
            track_read_task = asyncio.ensure_future(_track_read())
            _pass_task("track_read", track_read_task)
        # Off to the side: a file is read end to end, a minute over 9p.
        if _due("anime_verify", next_verify) and (verify_task is None or verify_task.done()):
            next_verify = time.monotonic() + interval("anime_verify")
            _pass_due("anime_verify", next_verify)
            if verify_task is not None and verify_task.exception() is not None:
                log.warning("episode check failed: %r", verify_task.exception())
            verify_task = asyncio.ensure_future(_anime_verify())
            _pass_task("anime_verify", verify_task)
        # Off to the side as well, and one at a time: writing a 50 GB episode
        # anew takes a quarter of an hour. Only with a library's cleanup on.
        if not in_worker and _due("track_clean", next_track_clean) and (track_clean_task is None or track_clean_task.done()):
            next_track_clean = time.monotonic() + interval("track_clean")
            if track_clean_task is not None and track_clean_task.exception() is not None:
                log.warning("track cleanup failed: %r", track_clean_task.exception())
            if await asyncio.to_thread(track_cleanup.enabled):
                _pass_due("track_clean", next_track_clean)
                track_clean_task = asyncio.ensure_future(_track_clean())
                _pass_task("track_clean", track_clean_task)
        # Off to the side and one at a time, like the cleanup: a file read twice and
        # written once. Only switched on, or with files tried by hand.
        if not in_worker and _due("browser_audio", next_browser_audio) and (browser_audio_task is None or browser_audio_task.done()):
            next_browser_audio = time.monotonic() + interval("browser_audio")
            if browser_audio_task is not None and browser_audio_task.exception() is not None:
                log.warning("browser audio failed: %r", browser_audio_task.exception())
            if await asyncio.to_thread(browser_audio.enabled):
                _pass_due("browser_audio", next_browser_audio)
                browser_audio_task = asyncio.ensure_future(_browser_audio())
                _pass_task("browser_audio", browser_audio_task)
        # Off to the side and one at a time: a 4K episode is most of an hour on
        # the GPU. Only what the Encode page queued; the Dashboard's Encoding lane shows it.
        if not in_worker and time.monotonic() >= next_encode and (encode_task is None or encode_task.done()):
            next_encode = time.monotonic() + _ENCODE_SECONDS
            if encode_task is not None and encode_task.exception() is not None:
                log.warning("encode failed: %r", encode_task.exception())
            if await asyncio.to_thread(encode_library.has_work):
                encode_task = asyncio.ensure_future(_encode())
        # Off to the side: nyaa read a few times, AniList asked about the series followed.
        if _due("manga_discover", next_manga_discover) and (manga_discover_task is None or manga_discover_task.done()):
            next_manga_discover = time.monotonic() + interval("manga_discover")
            _pass_due("manga_discover", next_manga_discover)
            if manga_discover_task is not None and manga_discover_task.exception() is not None:
                log.warning("manga discovery failed: %r", manga_discover_task.exception())
            manga_discover_task = asyncio.ensure_future(_manga_discover())
            _pass_task("manga_discover", manga_discover_task)
        # Approved manga, only while there are some: added, followed, filed once complete.
        if _due("manga_reconcile", next_manga_reconcile) and (manga_reconcile_task is None or manga_reconcile_task.done()):
            next_manga_reconcile = time.monotonic() + interval("manga_reconcile")
            if manga_reconcile_task is not None and manga_reconcile_task.exception() is not None:
                log.warning("manga downloads failed: %r", manga_reconcile_task.exception())
            if await asyncio.to_thread(manga_releases.has_work):
                _pass_due("manga_reconcile", next_manga_reconcile)
                manga_reconcile_task = asyncio.ensure_future(_manga_reconcile())
                _pass_task("manga_reconcile", manga_reconcile_task)
        # Off to the side: a followed uploader's pages, one every two seconds.
        if _due("uploaders", next_uploaders) and (uploaders_task is None or uploaders_task.done()):
            next_uploaders = time.monotonic() + interval("uploaders")
            _pass_due("uploaders", next_uploaders)
            if uploaders_task is not None and uploaders_task.exception() is not None:
                log.warning("uploader pass failed: %r", uploaders_task.exception())
            uploaders_task = asyncio.ensure_future(_uploaders())
            _pass_task("uploaders", uploaders_task)
        # Off to the side: German subtitles fitted to German-dubbed films (reads whole files, in a thread).
        if _due("mas_subs", next_mas_subs) and (mas_subs_task is None or mas_subs_task.done()):
            next_mas_subs = time.monotonic() + interval("mas_subs")
            _pass_due("mas_subs", next_mas_subs)
            if mas_subs_task is not None and mas_subs_task.exception() is not None:
                log.warning("German subtitle pass failed: %r", mas_subs_task.exception())
            mas_subs_task = asyncio.ensure_future(_mas_subs())
            _pass_task("mas_subs", mas_subs_task)
        # Off to the side: a slice of library files fingerprinted (ffmpeg, a few seconds each, in a thread).
        for name, run in archive_runs.items():
            task = archive_tasks.get(name)
            if not _due(name, archive_next[name]) or (task is not None and not task.done()):
                continue
            if task is not None and task.exception() is not None:
                log.warning("%s pass failed: %r", name, task.exception())
            archive_next[name] = time.monotonic() + interval(name)
            _pass_due(name, archive_next[name])
            archive_tasks[name] = asyncio.ensure_future(run())
            _pass_task(name, archive_tasks[name])
        if _due("fingerprints", next_fingerprints) and (fingerprints_task is None or fingerprints_task.done()):
            if fingerprints_task is not None and fingerprints_task.exception() is not None:
                log.warning("fingerprint pass failed: %r", fingerprints_task.exception())
            fingerprints_task = asyncio.ensure_future(_fingerprints())
            _pass_task("fingerprints", fingerprints_task)
            next_fingerprints = time.monotonic() + interval("fingerprints")
            _pass_due("fingerprints", next_fingerprints)
        # Large files waiting for review: their audio read once (a thread of review_audio's own).
        if _due("review_audio", next_review_audio):
            next_review_audio = time.monotonic() + interval("review_audio")
            _pass_due("review_audio", next_review_audio)
            try:
                from bankai.web import review_audio

                _pass_result("review_audio", {"queued": await asyncio.to_thread(review_audio.prepare_waiting)})
            except Exception as exc:
                log.warning("review audio pass failed: %r", exc)
        # Off to the side: a few minutes of asking swarms, through the VPN.
        if _due("swarm_check", next_swarm_check) and (swarm_check_task is None or swarm_check_task.done()):
            next_swarm_check = time.monotonic() + interval("swarm_check")
            _pass_due("swarm_check", next_swarm_check)
            if swarm_check_task is not None and swarm_check_task.exception() is not None:
                log.warning("swarm check failed: %r", swarm_check_task.exception())
            swarm_check_task = asyncio.ensure_future(_swarm_check())
            _pass_task("swarm_check", swarm_check_task)
        # Private torrents held to seed: removed once the tracker's rule is met.
        if _due("private_seeding", next_private_seeding) and (private_seeding_task is None or private_seeding_task.done()):
            next_private_seeding = time.monotonic() + interval("private_seeding")
            _pass_due("private_seeding", next_private_seeding)
            if private_seeding_task is not None and private_seeding_task.exception() is not None:
                log.warning("private seeding pass failed: %r", private_seeding_task.exception())
            private_seeding_task = asyncio.ensure_future(_private_seeding())
            _pass_task("private_seeding", private_seeding_task)
        # Off to the side: curated genres into Jellyfin, a few dozen titles an hour, once switched on.
        if _due("genre_sync", next_genre_sync) and (genre_sync_task is None or genre_sync_task.done()):
            next_genre_sync = time.monotonic() + interval("genre_sync")
            _pass_due("genre_sync", next_genre_sync)
            if genre_sync_task is not None and genre_sync_task.exception() is not None:
                log.warning("genre sync failed: %r", genre_sync_task.exception())
            genre_sync_task = asyncio.ensure_future(_genre_sync())
            _pass_task("genre_sync", genre_sync_task)
        # Off to the side: a few Prowlarr searches for the shows followed in English.
        if _due("mas_follow", next_mas_follow) and (mas_follow_task is None or mas_follow_task.done()):
            next_mas_follow = time.monotonic() + interval("mas_follow")
            _pass_due("mas_follow", next_mas_follow)
            if mas_follow_task is not None and mas_follow_task.exception() is not None:
                log.warning("follow pass failed: %r", mas_follow_task.exception())
            mas_follow_task = asyncio.ensure_future(_mas_follow())
            _pass_task("mas_follow", mas_follow_task)
        # Off to the side too: Prowlarr's searches and TMDB's matches take a while.
        if _due("mas_review", next_mas_review) and (mas_review_task is None or mas_review_task.done()):
            next_mas_review = time.monotonic() + interval("mas_review")
            _pass_due("mas_review", next_mas_review)
            if mas_review_task is not None and mas_review_task.exception() is not None:
                log.warning("German release pass failed: %r", mas_review_task.exception())
            from bankai.web import mas_releases

            mas_review_task = asyncio.ensure_future(mas_releases.discover())
            _pass_task("mas_review", mas_review_task)
        if time.monotonic() >= next_german_settle and (german_settle_task is None or german_settle_task.done()):
            next_german_settle = time.monotonic() + GERMAN_SETTLE_SECONDS
            from bankai.web import anime_german

            german_settle_task = asyncio.ensure_future(asyncio.to_thread(anime_german.settle))
        if _due("anime_german", next_anime_german) and (anime_german_task is None or anime_german_task.done()):
            next_anime_german = time.monotonic() + interval("anime_german")
            _pass_due("anime_german", next_anime_german)
            if anime_german_task is not None and anime_german_task.exception() is not None:
                log.warning("German dub pass failed: %r", anime_german_task.exception())
            from bankai.web import anime_german

            anime_german_task = asyncio.ensure_future(anime_german.discover())
            _pass_task("anime_german", anime_german_task)
        if _due("job_archive", next_archive_pass):
            next_archive_pass = time.monotonic() + interval("job_archive")
            _pass_due("job_archive", next_archive_pass)
            try:
                with _pass_running("job_archive"):
                    moved = await asyncio.to_thread(_archive_jobs)
                    tidied = await asyncio.to_thread(tidy_failed_anime)
                    resumed = await asyncio.to_thread(resume_cut_off_downloads, await _torrents_held())
                    # Files a better release replaced, a week later (web.kept_files).
                    from bankai.web import kept_files

                    await asyncio.to_thread(kept_files.tidy)
                    _pass_result("job_archive", {**tidied, **resumed})
                if moved:
                    log.info("Archived %d finished job(s) nobody needs any more", moved)
                if resumed["resumed"]:
                    log.info("Downloads cut off by a restart taken up again: %d", resumed["resumed"])
                if tidied["removed"] or tidied["retried"]:
                    log.info("Failed anime downloads: %d removed, %d run again", tidied["removed"], tidied["retried"])
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("job archive failed: %s", exc)
        try:
            await asyncio.to_thread(reconcile)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("queue scheduler failed: %s", exc)
        # Off to the side: checking the tree is seconds of 9p round trips, and
        # dispatching queued work must not wait for it.
        if _due("library_walk", next_walk_pass) and (walk_task is None or walk_task.done()):
            # A busy drive is not kept busy by looking: ten times as long between the looks as one took.
            next_walk_pass = time.monotonic() + max(interval("library_walk"), min(900.0, 10 * _WALK_TOOK[0]))
            _pass_due("library_walk", next_walk_pass)
            if walk_task is not None and walk_task.exception() is not None:
                log.warning("library walk refresh failed: %r", walk_task.exception())
            walk_task = asyncio.ensure_future(_refresh_library())
            _pass_task("library_walk", walk_task)
        if _due("release_reconcile", next_release_pass):
            next_release_pass = time.monotonic() + interval("release_reconcile")
            _pass_due("release_reconcile", next_release_pass)
            try:

                # In a thread with its own loop: it looks at G: file by file (is an episode published?), and
                # with qBittorrent writing there one look took minutes -- on this loop it froze every page
                # (Dec 8 2026). The loop's thread never holds erai._STATE_LOCK for it: the thread takes it.
                with _pass_running("release_reconcile"):
                    _pass_result("release_reconcile", await asyncio.to_thread(_reconcile_aside))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("release reconciliation failed: %s", exc)
        if _due("codec_sweep", next_codec_pass):
            next_codec_pass = time.monotonic() + interval("codec_sweep")
            _pass_due("codec_sweep", next_codec_pass)
            try:
                from pathlib import Path

                from bankai.web import anime_library

                with _pass_running("codec_sweep"):
                    result = await asyncio.to_thread(
                        anime_library.sweep_codecs,
                        Path(get_settings().transfer.anime_shows_dir),
                        limit=_CODEC_SWEEP_BATCH,
                    )
                _pass_result("codec_sweep", result)
                if result["probed"]:
                    log.info(
                        "Identified the encode of %d episode(s); %d still unidentified",
                        result["probed"],
                        result["remaining"],
                    )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("codec sweep failed: %s", exc)
        # Off to the side: after a restart the first sweep reads every episode's picture over 9p, many minutes in
        # which every other pass (manga downloads, the reviews) waited behind it (Nov 2026).
        if _due("thumb_sweep", next_thumb_pass) and (thumb_task is None or thumb_task.done()):
            next_thumb_pass = time.monotonic() + interval("thumb_sweep")
            _pass_due("thumb_sweep", next_thumb_pass)
            if thumb_task is not None and thumb_task.exception() is not None:
                log.warning("thumbnail sweep failed: %s", thumb_task.exception())
            thumb_task = asyncio.ensure_future(_thumb_sweep())
            _pass_task("thumb_sweep", thumb_task)
        if _due("jellyfin_refresh", next_jellyfin_pass):
            next_jellyfin_pass = time.monotonic() + interval("jellyfin_refresh")
            from bankai.web import jellyfin

            if jellyfin.configured():
                _pass_due("jellyfin_refresh", next_jellyfin_pass)
                try:
                    with _pass_running("jellyfin_refresh"):
                        result = await jellyfin.flush()
                    _pass_result("jellyfin_refresh", result)
                    if result.get("refreshed"):
                        log.info(
                            "Jellyfin refreshes %d item(s); %d still queued",
                            result["refreshed"],
                            result["remaining"],
                        )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    log.warning("Jellyfin pass failed: %s", exc)
        # Off to the side: its Nyaa searches take minutes, and dispatching must not wait for them.
        if _due("hevc_check", next_hevc_check) and (hevc_task is None or hevc_task.done()):
            next_hevc_check = time.monotonic() + interval("hevc_check")
            _pass_due("hevc_check", next_hevc_check)
            if hevc_task is not None and hevc_task.exception() is not None:
                log.warning("HEVC upgrade check failed: %s", hevc_task.exception())
            hevc_task = asyncio.ensure_future(_hevc_check())
            _pass_task("hevc_check", hevc_task)
        # Off to the side: its Nyaa searches are spaced seconds apart, minutes
        # for a long show, and dispatching queued work must not wait for them.
        if _due("missing_check", next_missing_check) and (missing_task is None or missing_task.done()):
            next_missing_check = time.monotonic() + interval("missing_check")
            _pass_due("missing_check", next_missing_check)
            if missing_task is not None and missing_task.exception() is not None:
                log.warning("Missing-episode check failed: %r", missing_task.exception())
            from bankai.web import anime_missing

            missing_task = asyncio.ensure_future(
                anime_missing.check_missing_episodes(entries=_MISSING_CHECK_ENTRIES)
            )
            _pass_task("missing_check", missing_task)
        # Off to the side as well: Erai-raws is asked seconds apart. Only with
        # the member login set, as Jellyfin's pass only with Jellyfin.
        if _due("german_subs", next_german_subs) and (german_subs_task is None or german_subs_task.done()):
            next_german_subs = time.monotonic() + interval("german_subs")
            from bankai.web import erai_subs

            if german_subs_task is not None and german_subs_task.exception() is not None:
                log.warning("German subtitle pass failed: %r", german_subs_task.exception())
            if erai_subs.configured():
                _pass_due("german_subs", next_german_subs)
                german_subs_task = asyncio.ensure_future(
                    erai_subs.add_library_subtitles(episodes=_GERMAN_SUBS_EPISODES)
                )
                _pass_task("german_subs", german_subs_task)
        await asyncio.sleep(poll_seconds)


def list_pending() -> list[PendingJob]:
    return _load_pending()


def pending_args(job_id: str) -> list[str] | None:
    """A queued job's arguments, by its id or a prefix of one; None when it is not queued."""
    with _LOCK:
        item = next((i for i in _load_pending() if i.id == job_id or i.id.startswith(job_id)), None)
    return list(item.args) if item is not None else None


def cancel_pending(job_id: str) -> bool:
    with _LOCK:
        pending = _load_pending()
        kept = [i for i in pending if not (i.id == job_id or i.id.startswith(job_id))]
        if len(kept) == len(pending):
            return False
        _save_pending(kept)
        return True


def force_start_pending(job_id: str) -> bgjobs.BgJob | None:
    """Start a queued pipeline immediately, deliberately bypassing the limit."""
    with _LOCK:
        if updates.maintenance_active():
            raise RuntimeError("Bankai is updating; new jobs remain queued")
        pending = _load_pending()
        index = next(
            (
                i
                for i, item in enumerate(pending)
                if item.id == job_id or item.id.startswith(job_id)
            ),
            None,
        )
        if index is None:
            return None
        item = pending[index]
        if not _anime_storage_ready(item.args):
            raise RuntimeError("Anime free-space reserve reached; download remains queued")
        nt = _norm_job_title(item.title)
        if nt and nt in _running_titles():
            raise RuntimeError("a job for this title is already running")
        pending.pop(index)
        _save_pending(pending)
        try:
            return bgjobs.spawn(
                kind=item.kind,
                title=item.title,
                args=item.args,
                created_at=item.created_at,
                retry_of=item.retry_of,
            )
        except Exception:
            pending.insert(index, item)
            _save_pending(pending)
            raise


def reorder_pending(job_id: str, position: int) -> int | None:
    """Move a queued job to a one-based priority position."""
    with _LOCK:
        pending = _load_pending()
        index = next(
            (
                i
                for i, item in enumerate(pending)
                if item.id == job_id or item.id.startswith(job_id)
            ),
            None,
        )
        if index is None:
            return None
        item = pending.pop(index)
        new_index = max(0, min(len(pending), int(position) - 1))
        pending.insert(new_index, item)
        _save_pending(pending)
        return new_index + 1


def continue_job(job_id: str) -> bgjobs.BgJob | None:
    """Resume a stopped background job in place when a slot is available."""
    with _LOCK:
        job = bgjobs.get_job(job_id)
        if job is None or job.status != "stopped":
            return None
        # The stopped job already reserves a scheduler slot, so continuing it
        # replaces that reservation without increasing occupancy.
        _set_torrent_paused(job.id, paused=False)
        return bgjobs.resume(job)


def stop_job(job_id: str) -> bgjobs.BgJob | None:
    """Stop the process tree and pause its active qBittorrent download."""
    with _LOCK:
        job = bgjobs.get_job(job_id)
        if job is None or not job.stop():
            return None
        _set_torrent_paused(job.id, paused=True)
        return job


def _set_torrent_paused(job_id: str, *, paused: bool) -> None:
    from bankai.torrent import actions as torrent_actions

    torrent_hash = torrent_actions.get_active_torrent(job_id)
    if not torrent_hash:
        return
    try:
        import asyncio

        from bankai.torrent.qbittorrent import QBittorrentClient

        async def apply() -> None:
            async with QBittorrentClient() as client:
                if paused:
                    await client.pause(torrent_hash)
                else:
                    await client.resume(torrent_hash)

        asyncio.run(apply())
    except Exception as exc:  # stopping the local worker still matters
        log.warning("failed to %s torrent for %s: %s", "pause" if paused else "resume", job_id, exc)


def _job_reason(j: bgjobs.BgJob) -> str | None:
    """Human-readable reason for a failed job.

    Falls back to a clear message when the log holds no exception -- e.g. the
    job process was interrupted (service restart) or timed out, which would
    otherwise leave the Reason column blank.
    """
    if j.status != "failed":
        return None
    # Not "timed out": the classifier reads that first, and every job a restart cut off showed as
    # "Timed out" (Steve, Babygirl, Ash at the reboot of Nov 30 2026).
    return bgjobs.failure_reason(j) or (
        "Stopped before completing \u2014 no error was logged (the job was likely interrupted by a restart)"
    )


def _stream_failure_cooldown_until(
    now: float | None = None, *, jobs: list | None = None
) -> float | None:
    """Return the extraction circuit's recovery time after clustered failures."""
    current = time.time() if now is None else now
    failures: list[float] = []
    for job in (
        jobs
        if jobs is not None
        else (_context_jobs() if _context_jobs() is not None else bgjobs.list_jobs())
    ):
        if _is_operation(job.kind, getattr(job, "args", None)):
            continue
        finished_at = getattr(job, "finished_at", None)
        if (
            job.status != "failed"
            or finished_at is None
            or finished_at < current - _STREAM_FAILURE_WINDOW_SECONDS
        ):
            continue
        classified = reasons.classify_reason(_job_reason(job))
        if classified and classified[0] == "extract":
            failures.append(finished_at)
    if len(failures) < _STREAM_FAILURE_THRESHOLD:
        return None
    until = max(failures) + _STREAM_FAILURE_COOLDOWN_SECONDS
    return until if until > current else None


def _job_revision(job) -> tuple[object, ...] | None:
    """Cheap revision for parsed display data, or ``None`` for test doubles."""

    log_path = getattr(job, "log_path", None)
    job_id = getattr(job, "id", None)
    if job_id is None or log_path is None:
        return None
    try:
        stat = Path(log_path).stat()
        log_revision = (stat.st_mtime_ns, stat.st_size)
    except OSError:
        log_revision = (0, 0)
    return (
        getattr(job, "status", None),
        getattr(job, "updated_at", None),
        getattr(job, "finished_at", None),
        getattr(job, "exit_code", None),
        getattr(job, "final_path", None),
        *log_revision,
    )


def _phase(status: str, step_key: str | None) -> str:
    """Narrow "running" to the stage the worker last announced."""
    if status != "running":
        return status
    return _PHASE_BY_STEP.get(step_key or "", "running")


def _display_row(job) -> dict:
    """Build the stable part of a queue row, reusing unchanged log parsing."""

    revision = _job_revision(job)
    job_id = str(getattr(job, "id", ""))
    if revision is not None:
        _load_rows()
        with _ROW_CACHE_LOCK:
            cached = _ROW_CACHE.get(job_id)
        if cached and cached[0] == _revision_text(revision):
            return dict(cached[1])

    snap = bgjobs.progress_snapshot(job)
    raw_reason = _job_reason(job)
    cls = reasons.classify_reason(raw_reason)
    row = {
        "id": job.id,
        "kind": job.kind,
        "title": job.title,
        "status": job.status,
        "started_at": job.started_at,
        "finished_at": job.finished_at,
        "updated_at": job.updated_at or job.finished_at or job.started_at,
        "exit_code": job.exit_code,
        "final_path": job.final_path,
        "reason": cls[1] if cls else None,
        "reason_code": cls[0] if cls else None,
        "reason_detail": raw_reason,
        "step": snap.step,
        "total_steps": snap.total_steps,
        "step_key": snap.step_key,
        "step_label": snap.step_label,
        "overall_percent": snap.overall_percent,
        "phase": _phase(job.status, snap.step_key),
        # Only the transfer part is carried. The full part map would multiply
        # the queue payload by every stage on every row.
        "transfer_percent": (
            snap.parts["transfer"].percent if "transfer" in snap.parts else None
        ),
        # The torrent's speed and time left, as qBittorrent's tab shows them.
        "download_speed": snap.parts["torrent"].speed if "torrent" in snap.parts and job.status == "running" else None,
        "download_eta": snap.parts["torrent"].eta if "torrent" in snap.parts and job.status == "running" else None,
        "pending": False,
        "queue_position": None,
        "queue_total": None,
        "german_source_url": getattr(job, "german_source_url", None)
        or bgjobs.argument_value(job.args, "--url"),
        "torrent_source_url": getattr(job, "torrent_source_url", None),
        "torrent_source_title": getattr(job, "torrent_source_title", None),
    }
    if revision is not None:
        with _ROW_CACHE_LOCK:
            _ROW_CACHE[job_id] = (_revision_text(revision), dict(row))
            _ROWS_STATE["dirty"] = True
    return row


def _prune_row_cache(live_ids: set[str]) -> None:
    """Drop cached rows for jobs that no longer exist, once per snapshot.

    This used to run inside :func:`_display_row` whenever the cache held more
    than a thousand rows, globbing every job directory on every miss. With
    3,900 jobs and a cold cache after a restart that is ~15 million directory
    reads per snapshot, and the sidebar asked for two of them every 15 s: the
    whole web UI stopped answering. The snapshot already holds the live ids.
    """
    with _ROW_CACHE_LOCK:
        if set(_ROW_CACHE) - live_ids:
            _ROWS_STATE["dirty"] = True
        for stale_id in set(_ROW_CACHE) - live_ids:
            _ROW_CACHE.pop(stale_id, None)


def snapshot(*, anime_only: bool = False) -> list[dict]:
    """Unified list of running/finished jobs + pending, newest first.

    Transfer jobs are intentionally excluded — they are surfaced as a column
    on the library entry (see :func:`transfer_states`) rather than as their
    own queue point.
    """
    context_jobs = _context_jobs()
    if context_jobs is None:
        reconcile()
    jobs = context_jobs if context_jobs is not None else bgjobs.list_jobs()
    if context_jobs is None:
        _prune_row_cache({str(getattr(job, "id", "")) for job in jobs})
    out: list[dict] = []
    for j in jobs:
        if (
            _is_operation(j.kind, getattr(j, "args", None))
            or _is_anime_job(getattr(j, "args", None)) != anime_only
        ):
            continue
        from bankai.torrent import actions as torrent_actions

        action = torrent_actions.get_request(j.id) if j.status == "running" else None
        row = _display_row(j)
        if anime_only:
            row["anilist_id"] = bgjobs.argument_value(j.args, "--anilist-id")
        row["action_required"] = bool(action and action.get("status") == "waiting")
        if j.status == "running" and row.get("step_key") == "torrent" and not row.get("download_speed"):
            # Nothing coming in: whether anybody has it (torrent.swarm).
            from bankai.torrent import swarm

            row["swarm"] = swarm.of_hash(torrent_actions.get_active_torrent(j.id) or bgjobs.argument_value(j.args, "--info-hash"))
        out.append(row)
    pending = _context_pending()
    visible_pending = [
        item
        for item in (pending if pending is not None else _load_pending())
        if not _is_operation(item.kind, item.args) and _is_anime_job(item.args) == anime_only
    ]
    queue_total = len(visible_pending)
    stream_cooldown = _call_with_jobs(_stream_failure_cooldown_until, jobs)
    # Every pending Anime row shares the same two filesystem reserve checks.
    # Calling this per row re-read the multi-megabyte Erai state file more than
    # a thousand times on large backlogs and made /api/anime/queue take minutes.
    anime_storage_ready = (
        _anime_storage_ready(visible_pending[0].args) if anime_only and visible_pending else True
    )
    for queue_position, item in enumerate(visible_pending, start=1):
        if _is_operation(item.kind, item.args):
            continue
        out.append(
            {
                "id": item.id,
                "kind": item.kind,
                "title": item.title,
                "status": "queued",
                "started_at": item.created_at,
                "finished_at": None,
                "updated_at": item.created_at,
                "exit_code": None,
                "final_path": None,
                "step": None,
                "total_steps": None,
                "step_key": None,
                "phase": "queued",
                "transfer_percent": None,
                "step_label": (
                    "Waiting for Anime storage reserve"
                    if anime_only and not anime_storage_ready
                    else "Waiting for Anime storage reserve"
                    if not anime_only and not _anime_storage_ready(item.args)
                    else "Waiting for stream source recovery"
                    if stream_cooldown is not None and not _is_anime_job(item.args)
                    else "Waiting for a free slot"
                ),
                "overall_percent": 0.0,
                "pending": True,
                "action_required": False,
                "queue_position": queue_position,
                "queue_total": queue_total,
                "german_source_url": bgjobs.argument_value(item.args, "--url"),
                "torrent_source_url": None,
                "torrent_source_title": None,
            }
        )
    if anime_only:
        pending_args = {item.id: item.args for item in visible_pending}
        for row in out:
            if row["id"] in pending_args:
                row["anilist_id"] = bgjobs.argument_value(pending_args[row["id"]], "--anilist-id")
    out.sort(key=lambda r: r["started_at"], reverse=True)
    _save_rows()
    return out


def anime_snapshot() -> list[dict]:
    """Queue rows belonging exclusively to direct Anime downloads."""

    return snapshot(anime_only=True)


def catalog_titles() -> set[str]:
    """Titles that should be marked as already added without parsing logs.

    Search/Discover only need membership, not progress or failure reasons.  A
    metadata-only pass is an order of magnitude cheaper than ``snapshot()``
    and deliberately excludes failed/cancelled attempts so they remain
    discoverable for a new run.
    """

    jobs = _context_jobs()
    if jobs is None:
        jobs = bgjobs.list_jobs()
    titles = {
        job.title
        for job in jobs
        if not _is_operation(job.kind, getattr(job, "args", None))
        and job.status in {"running", "stopped", "done"}
    }
    pending = _context_pending()
    for item in pending if pending is not None else _load_pending():
        if not _is_operation(item.kind, item.args):
            titles.add(item.title)
    return titles


def _transfer_target(args: list[str]) -> str | None:
    """Return the library path a ``transfer-run`` job operates on."""
    if not args or args[0] != "transfer-run":
        return None
    skip_next = False
    for a in args[1:]:
        if skip_next:
            skip_next = False
            continue
        if a.startswith("-"):
            skip_next = True  # this flag consumes the following value
            continue
        return a
    return None


def transfer_states() -> dict[str, dict]:
    """Map ``resolved library path -> {status, percent, id, exit_code}``.

    Reconciles the detached ``transfer-run`` background jobs into a per-entry
    status so the library can show transfer progress as a column instead of a
    standalone queue job. Newest job per path wins.
    """
    context_jobs = _context_jobs()
    if context_jobs is None:
        reconcile()
    by_path: dict[str, dict] = {}
    jobs = sorted(
        context_jobs if context_jobs is not None else bgjobs.list_jobs(),
        key=lambda j: j.started_at or 0,
    )
    for j in jobs:
        if j.kind != "transfer":
            continue
        target = _transfer_target(j.args)
        if not target:
            continue
        try:
            key = str(Path(target).resolve())
        except OSError:
            key = target
        if j.status == "running":
            status, percent = "transferring", bgjobs.progress_snapshot(j).overall_percent or 0.0
        elif j.status == "done" and (j.exit_code in (0, None)):
            status, percent = "done", 100.0
        elif j.status in ("failed", "error") or (j.exit_code not in (0, None)):
            status, percent = "failed", 0.0
        else:
            status, percent = "transferring", 0.0
        by_path[key] = {
            "status": status,
            "percent": percent,
            "id": j.id,
            "exit_code": j.exit_code,
        }
    # Include pending transfers (waiting for a slot) as queued transfers.
    pending = _context_pending()
    for item in pending if pending is not None else _load_pending():
        if item.kind != "transfer":
            continue
        target = _transfer_target(item.args)
        if not target:
            continue
        try:
            key = str(Path(target).resolve())
        except OSError:
            key = target
        by_path.setdefault(
            key, {"status": "transferring", "percent": 0.0, "id": item.id, "exit_code": None}
        )
    return by_path


def _operation_target(args: list[str], command: str) -> str | None:
    """Return the first positional path after a hidden operation command."""
    if not args or args[0] != command:
        return None
    for value in args[1:]:
        if not value.startswith("-"):
            return value
    return None


def repack_states() -> dict[str, dict]:
    """Newest detached audio-repack/torrent-replacement state per path."""
    context_jobs = _context_jobs()
    if context_jobs is None:
        reconcile()
    by_path: dict[str, dict] = {}
    for job in sorted(
        context_jobs if context_jobs is not None else bgjobs.list_jobs(),
        key=lambda item: item.started_at or 0,
    ):
        if job.kind not in {"repack", "torrent_replace"}:
            continue
        command = "review-repack" if job.kind == "repack" else "review-replace-torrent"
        target = _operation_target(job.args, command)
        if not target:
            continue
        try:
            key = str(Path(target).resolve())
        except OSError:
            key = target
        if job.status == "running":
            status = "repacking"
            percent = bgjobs.progress_snapshot(job).overall_percent or 0.0
        elif job.status == "done" and job.exit_code in (0, None):
            status, percent = "done", 100.0
        else:
            status, percent = "failed", 0.0
        by_path[key] = {
            "status": status,
            "percent": percent,
            "kind": "audio" if job.kind == "repack" else "torrent",
            "label": "Repacking audio" if job.kind == "repack" else "Replacing torrent",
            "id": job.id,
            "reason": _job_reason(job),
        }
    return by_path

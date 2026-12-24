"""A movie or show downloaded from a torrent and filed as it is (web/direct.py).

No extract, sync or remux: qBittorrent downloads the release, its video goes
into the library folder picked for it -- a second name for the same bytes where
the volume allows, a copy elsewhere -- and the torrent is removed once filed.

Given a folder per language instead (``roots``: followed shows, see
web.mas_follow), each file goes by its own audio: with German into the German
folder, else into the English one. A German episode replaces an English-only
copy of it; an English one never goes beside a German one.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.processor.anime import _copy_with_sidecars, _download_root, _progress
from bankai.torrent import actions as torrent_actions
from bankai.torrent.matcher import find_video_files, is_sample, pick_movie_file
from bankai.torrent.qbittorrent import QBittorrentClient, QBittorrentError, patiently
from bankai.web import direct

log = get_logger(__name__)

# A category of its own: the anime automation pauses every unfinished torrent of
# bankai's category while it is off, and that took these too (Oct 2026).
CATEGORY = "bankai-direct"


async def _link(magnet_uri: str | None, download_url: str | None) -> tuple[str | None, bytes | None, str | None]:
    """What to hand qBittorrent -- a magnet, or the .torrent file fetched here (qBittorrent,
    inside the VPN container, cannot reach Prowlarr) -- and the info hash it has."""
    from bankai.torrent.worker import fetch_torrent, torrent_info_hash

    if magnet_uri and magnet_uri.casefold().startswith("magnet:"):
        return magnet_uri, None, torrent_info_hash(magnet_uri, None)
    from bankai.web import avistaz

    if avistaz.site_of(download_url):
        # A private tracker's .torrent, fetched with the user's token (there is no magnet).
        data = await avistaz.fetch_torrent(str(download_url))
        return None, data, torrent_info_hash(None, data)
    # Prowlarr's "magnet" for some indexers (The Pirate Bay via Knaben) is its own
    # http link: handed over as it was, qBittorrent answered 202 "pending" and never
    # got it, and every Modern Family season failed in its first second (Oct 2026).
    # Such a link is the one to fetch; the download URL is then the indexer's page.
    magnet, data = await fetch_torrent(str(magnet_uri or download_url))
    if not magnet and not data:
        raise RuntimeError("the release's download link gave no torrent")
    return magnet, data, torrent_info_hash(magnet, data)


def _same_name(left: str, right: str) -> bool:
    """One release's name as two indexers spell it: "DDP5.1 H.264" and "DDP5 1 H 264" alike."""
    return re.sub(r"[^a-z0-9]", "", left.casefold()) == re.sub(r"[^a-z0-9]", "", right.casefold())


async def _elsewhere(release_title: str, media_kind: str) -> str | None:
    """The same release's magnet from another indexer. Prowlarr answers 429 to every grab
    from an indexer it has disabled -- 1337x, its site down, gives no info hash to build a
    magnet from -- and each such job failed in its first second, however often run again
    (Nov 2026); kickasstorrents and Knaben list the same releases with their magnets."""
    from bankai.torrent.prowlarr import ProwlarrClient

    client = ProwlarrClient()
    try:
        found = await client.search(release_title, categories=[2000] if media_kind == "movie" else [5000])
    finally:
        await client.aclose()
    same = [
        row for row in found
        if _same_name(row.title, release_title)
        and ((row.magnet_uri or "").casefold().startswith("magnet:") or row.info_hash)
    ]
    if not same:
        return None
    best = max(same, key=lambda row: row.seeders or 0)
    log.info("[direct] the release's own link failed; taking %s's copy of it", best.indexer)
    if (best.magnet_uri or "").casefold().startswith("magnet:"):
        return best.magnet_uri
    return f"magnet:?xt=urn:btih:{best.info_hash}"


def _plain(exc: BaseException) -> str:
    """An error without the link it was about: Prowlarr's links carry its API key."""
    import httpx

    if isinstance(exc, httpx.HTTPStatusError):
        return f"{exc.response.status_code} {exc.response.reason_phrase}"
    return re.sub(r"apikey=[^&\s']+", "apikey=***", str(exc))


async def _locate(client: QBittorrentClient, *, expected: str | None, before: set[str]) -> tuple[str, bool]:
    """The torrent's hash in qBittorrent, and whether it was there before this job added it."""
    for _ in range(30):
        rows = await client.list_torrents(category=None)
        if expected:
            exact = next((row.hash for row in rows if row.hash.casefold() == expected), None)
            if exact:
                return exact, exact in before
        added = [row.hash for row in rows if row.hash not in before]
        if len(added) == 1:
            return added[0], False
        await asyncio.sleep(1)
    raise QBittorrentError("could not find the torrent in qBittorrent")


async def download_direct(
    *,
    release_title: str,
    download_url: str | None,
    magnet_uri: str | None,
    info_hash: str | None,
    info_url: str | None,
    media_kind: str,
    root: str | None,
    title: str,
    year: int | None,
    season: int | None = None,
    roots: dict[str, str] | None = None,
    only: set[tuple[int, int]] | None = None,
    names: tuple[str, ...] = (),
    replace_paths: tuple[Path, ...] = (),
    keep_old: bool = False,
    any_language: bool = False,
    tmdb_id: int | None = None,
) -> dict[str, Any]:
    if media_kind not in {"movie", "show"}:
        raise ValueError("kind must be movie or show")
    if not (download_url or magnet_uri):
        raise ValueError("the release has neither a download link nor a magnet")
    if not title.strip():
        raise ValueError("a title is needed to name the folder")
    by_language = {language: direct.target(path, media_kind) for language, path in (roots or {}).items() if path}
    if not by_language and not root:
        raise ValueError("a folder, or a folder per language, is needed")
    target = direct.target(root, media_kind) if root else None
    background_id = os.environ.get("BANKAI_BG_JOB_ID")
    if background_id:
        bgjobs.set_provenance(background_id, torrent_source_url=info_url or "", torrent_source_title=release_title)

    settings = get_settings()
    log.info('BANKAI_STAGE step=1 total=2 key=torrent label="Download"')
    qbit = QBittorrentClient()
    try:
        await patiently(qbit, qbit.login, "log in")
        before = {row.hash for row in await patiently(qbit, lambda: qbit.list_torrents(category=None), "list")}
        held = next((h for h in before if info_hash and h.casefold() == info_hash.casefold()), None)
        if held:
            # Already in qBittorrent (a retry hands on the hash an earlier attempt downloaded):
            # taken as it is, the release's link not fetched again -- it may fail now.
            log.info("[direct] the torrent is in qBittorrent already: %s", held[:8])
            torrent_hash, existed_before = held, True
        else:
            try:
                magnet, torrent_file, found_hash = await _link(magnet_uri, download_url)
            except Exception as exc:
                elsewhere = await _elsewhere(release_title, media_kind)
                if not elsewhere:
                    raise RuntimeError(
                        f"the release's torrent could not be fetched ({_plain(exc)}), and no other indexer lists it"
                    ) from None
                magnet, torrent_file, found_hash = await _link(elsewhere, None)
            expected = (info_hash or found_hash or "").casefold() or None
            save_path = Path(settings.qbittorrent.save_path) if settings.qbittorrent.save_path else None
            await patiently(
                qbit,
                lambda: qbit.add(
                    magnet=magnet,
                    torrent_file=None if magnet else torrent_file,
                    category=CATEGORY,
                    save_path=save_path,
                ),
                "add",
            )
            torrent_hash, existed_before = await _locate(qbit, expected=expected, before=before)
        if background_id:
            torrent_actions.set_active_torrent(background_id, torrent_hash)
            bgjobs.set_provenance(background_id, torrent_hash=torrent_hash)
        await qbit.top_priority(torrent_hash)
        await qbit.resume(torrent_hash)
        await qbit.force_start(torrent_hash, enabled=True)
        try:
            # No stall limit: a slow or seederless download waits (the user's word, Nov 2026) --
            # after an hour without progress it was failed and its torrent deleted, 11.8% gone.
            status = await qbit.wait_until_complete(torrent_hash, progress_cb=_progress)
        finally:
            try:
                await qbit.force_start(torrent_hash, enabled=False)
            except Exception as exc:
                log.warning("Could not restore qBittorrent queueing for %s: %s", torrent_hash, exc)
        # The active torrent stays recorded while its files are filed (cleared when the job
        # ends, below): the sweep leaves a torrent alone while a job still reads it.
        # Bankai's own (its category) goes once done with, even if an earlier attempt added it:
        # "was there before" alone kept every retry's torrent seeding (Modern Family, Oct 2026).
        ours = not existed_before or torrent_hash in {row.hash for row in await qbit.list_torrents(category=CATEGORY)}

        log.info(
            'BANKAI_STAGE step=2 total=2 key=organize label="Into %s"',
            target["label"] if target else " / ".join(row["label"] for row in by_language.values()),
        )
        content = _download_root(status)
        from bankai.processor import bdmv

        # A film's Blu-ray disc image: its longest playlist remuxed (lossless) beside the download.
        disc_work = bdmv.work_folder(content, torrent_hash) if media_kind == "movie" and bdmv.discs(content) and not find_video_files(content) else None
        if media_kind == "movie":
            picked = await asyncio.to_thread(bdmv.remux_film, content, disc_work, title) if disc_work else pick_movie_file(content)
            sources = [picked] if picked else []
        else:
            sources = [path for path in find_video_files(content) if not is_sample(path)]
        if not sources:
            packed = content.is_dir() and any(path.suffix.lower() == ".rar" or re.fullmatch(r"\.r\d\d", path.suffix.lower()) for path in content.rglob("*"))
            reason = "its video is packed in RAR archives (only a sample clip is a video)" if packed else "it holds no video but a sample"
            # Never to be picked again, and its files go: nothing of it can be filed.
            _reject(torrent_hash, release_title, reason)
            if ours:
                try:
                    await qbit.remove(torrent_hash, delete_files=True)
                except Exception as remove_exc:
                    log.warning("[direct] could not remove %s: %s", torrent_hash[:8], remove_exc)
            raise RuntimeError(f"{release_title}: {reason}; another release is looked for")
        if target:
            placed, left = direct.placements(
                sources, kind=media_kind, root=Path(target["root"]), title=title, year=year, season=season
            )
            replaces: dict[Path, list[Path]] = {}
        else:
            placed, left, replaces = _by_language(
                sources, release_title=release_title, kind=media_kind, by_language=by_language,
                title=title, year=year, season=season, only=only, names=names, replace_paths=replace_paths, keep_old=keep_old,
                any_language=any_language,
            )
        filed: list[Path] = []
        already: list[Path] = []
        replaced: list[Path] = []
        for index, (source, destination) in enumerate(placed):
            # An upgrade at the very name of the copy it replaces: that copy is moved aside
            # first, and back if the new one cannot be copied.
            if keep_old and replaces.get(destination):
                share = 100 / max(1, len(placed))
                swapped = _swap_in(
                    source, destination, replaces[destination], title=f"{title} ({year})" if year else title,
                    release=release_title, start=index * share, end=(index + 1) * share,
                    roots=[Path(row["root"]) for row in direct.targets()],
                )
                filed.append(destination)
                replaced.extend(swapped)
                continue
            in_the_way = [old for old in replaces.get(destination, []) if old == destination]
            if destination.exists() and not in_the_way:
                # Never over a file the library has: that one may be the German one.
                log.info("[direct] already there, left as it is: %s", destination)
                already.append(destination)
                continue
            aside = [(old, old.with_name(f".{old.name}.replaced")) for old in in_the_way]
            for old, parked in aside:
                old.rename(parked)
            share = 100 / max(1, len(placed))
            try:
                _copy_with_sidecars(source, destination, start_percent=index * share, end_percent=(index + 1) * share)
            except BaseException:
                for old, parked in aside:
                    parked.rename(old)
                raise
            log.info("[direct] %s -> %s", source.name, destination)
            subtitle = direct.english_subtitle_file(source)
            if subtitle is not None and subtitle.parent != source.parent:
                # From the release's Subs folder, which the copy above does not carry.
                beside = destination.with_name(f"{destination.stem}.en{subtitle.suffix.casefold()}")
                if not beside.exists():
                    shutil.copy2(subtitle, beside)
                    log.info("[direct] English subtitles: %s -> %s", subtitle.name, beside.name)
            filed.append(destination)
            for old, parked in aside:
                parked.unlink(missing_ok=True)
                log.info("[direct] replaced by a better picture: %s", old)
                replaced.append(old)
            for old in replaces.get(destination, []):
                if old == destination:
                    continue
                stop = next((Path(row["root"]) for row in by_language.values() if Path(row["root"]) in old.parents), old.parent)
                for gone in direct.remove_with_sidecars(old, stop=stop, keep=destination):
                    log.info("[direct] replaced, removed: %s", gone)
                replaced.append(old)
        if replace_paths and filed:
            # Replace with magnet link: the Dashboard's Recently added marks them "Replaced".
            from bankai.web import replaced as replaced_store

            replaced_store.record([path for path in filed if replaces.get(path)], release_title)
        if filed or already:
            _archive(
                torrent_hash, filed or already, kind=media_kind, title=title, year=year, tmdb_id=tmdb_id, release=release_title, magnet=magnet_uri,
                info_url=info_url, size=status.size_bytes, download_url=download_url,
            )
        for source, reason in left:
            log.info("[direct] not filed, %s: %s", reason, source.name)
        settled = any(reason.startswith(("the library has it", "not one of the episodes")) for _source, reason in left)
        if any(reason == NO_ENGLISH_SUBTITLES for _source, reason in left):
            # Not to be picked again for these episodes; with nothing of it filed, it goes.
            _reject(torrent_hash, release_title, NO_ENGLISH_SUBTITLES)
            if not filed and not already:
                await _remove(qbit, torrent_hash, "no English subtitles: ")
                raise RuntimeError(f"{release_title}: no English subtitles in the English episodes; another release is looked for")
        if not filed and not already and not settled:
            raise RuntimeError("no file of the torrent could be filed: " + "; ".join(f"{s.name} ({r})" for s, r in left[:5]))
        log.info('BANKAI_PROGRESS stage=organize pct=100 status="ready"')

        if settings.paths.cleanup_after_success and ours and (filed or already or settled):
            # The library holds its own name for the bytes (or a copy), or had the episodes
            # already: nothing more to take from the torrent, so it goes.
            await _remove(qbit, torrent_hash)
        if disc_work:
            bdmv.remove_work(disc_work)
        return {
            "final_path": str((filed or already)[0]) if filed or already else "",
            "paths": [str(path) for path in filed],
            "already": [str(path) for path in already],
            "replaced": [str(path) for path in replaced],
            "not_filed": [{"name": source.name, "reason": reason} for source, reason in left],
            "torrent_hash": torrent_hash,
        }
    finally:
        if background_id:
            torrent_actions.clear_active_torrent(background_id)
        await qbit.aclose()


async def _remove(qbit: QBittorrentClient, torrent_hash: str, why: str = "") -> None:
    try:
        await qbit.remove(torrent_hash, delete_files=True)
        log.info("[direct] %sremoved torrent %s + files", why, torrent_hash[:8])
    except Exception as exc:
        log.warning("[direct] could not remove torrent %s: %s", torrent_hash[:8], exc)


# A finished torrent no job reads is left this long before the sweep removes it: time for a
# job that just found it to record it, and for one still running older code to file it.
SWEEP_GRACE_SECONDS = 2 * 3600
# The torrent of a failed job still in the queue is kept this long for its Retry to take up
# (bgjobs.BgJob.torrent_hash). Animals' finished download went 2 h after it finished, minutes
# after its retry, and the next attempt fetched all 1.9 GB again (Nov 2026).
RETRY_KEEP_SECONDS = 7 * 86400


async def sweep(qbit: QBittorrentClient | None = None, *, now: float | None = None) -> list[str]:
    """Torrents of bankai's direct downloads that no running job reads: removed with their files.

    Finished ones after two hours of seeding: a job cut off (restart, deleted from the queue) or
    ended by a failure after the download left them seeding for good, and the next attempt took
    one up as "already there". Unfinished ones once they are two hours old: no job waits for
    them any more -- three Modern Family torrents of Oct 28 were still fetching their metadata
    two days later -- and the follow pass searches the episode again. Not the torrent of a failed
    job still in the queue, for a week: its Retry takes it up (``RETRY_KEEP_SECONDS``).
    """
    import time

    now = time.time() if now is None else now
    jobs = [job for job in bgjobs.list_jobs() if job.args and job.args[0] == "direct-download"]
    reading = {
        (torrent_actions.get_active_torrent(job.id) or "").casefold()
        for job in jobs
        if job.status in {"running", "stopped"}
    }
    reading |= {
        (getattr(job, "torrent_hash", None) or "").casefold()
        for job in jobs
        if job.status in {"failed", "cancelled"}
        and now - (getattr(job, "finished_at", None) or now) < RETRY_KEEP_SECONDS
    }
    reading.discard("")
    own = qbit is None
    client = qbit or QBittorrentClient()
    removed: list[str] = []
    try:
        await client.login()
        for row in await client.list_torrents(category=CATEGORY):
            if row.hash.casefold() in reading:
                continue
            if row.progress >= 1:
                if not row.completion_on or now - row.completion_on < SWEEP_GRACE_SECONDS:
                    continue
                why = "finished, no job reads it: "
            else:
                if not row.added_on or now - row.added_on < SWEEP_GRACE_SECONDS:
                    continue
                why = "not finished, and no job waits for it: "
            await _remove(client, row.hash, why)
            removed.append(row.name)
    finally:
        if own:
            await client.aclose()
    return removed


NO_ENGLISH_SUBTITLES = "no English subtitles"


def _rejected_path() -> Path:
    from bankai.cli import bgjobs

    return bgjobs.jobs_root().parent / "mas_rejected.json"


def _reject(info_hash: str | None, release_title: str, reason: str) -> None:
    """Remember a release not to pick again (web.mas_follow.pick skips it), with why."""
    import json
    import time

    if not info_hash:
        return
    path = _rejected_path()
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        rows = {}
    rows = rows if isinstance(rows, dict) else {}
    rows[info_hash.casefold()] = {"release": release_title, "reason": reason, "at": time.time()}
    write_json(path, rows, ensure_ascii=False, indent=1)


# How much shorter or longer than the file it replaces a new one may run: a PAL copy is 4% shorter, an extended
# cut a third longer; anything beyond is another film, or half of one.
_SHORTER, _LONGER = 0.93, 1.4


def unfit(source: Path, old: list[Path], *, any_language: bool = False) -> str | None:
    """Why a downloaded file must not take the place of the library's, or None: its tracks cannot be read, it has
    no German audio, or its length is not theirs."""
    from bankai.web import file_probe

    if direct.audio_languages(source) is None:
        return "its audio could not be read"
    if not any_language and not direct.has_german(source):
        return "it has no German audio"
    new = (file_probe.read(source) or {}).get("duration")
    if not new:
        return "its length could not be read"
    for path in old:
        length = (file_probe.read(path) or {}).get("duration")
        if length and not _SHORTER <= new / length <= _LONGER:
            return f"it runs {new / 60:.0f} minutes, the library's file {length / 60:.0f}"
    return None


def _archive(torrent_hash: str, files: list[Path], *, download_url: str | None, info_url: str | None, **row: Any) -> None:
    """What was filed, into the archive (web.archive). The download itself is done: never in its way."""
    from bankai.torrent import swarm
    from bankai.web import archive

    covers = ["m"] if row["kind"] == "movie" else [
        f"S{numbers[0]:02d}E{one:02d}" for path in files if (numbers := direct.file_episode(path.name))
        for one in range(numbers[1], (numbers[2] or numbers[1]) + 1)
    ]
    try:
        private = swarm.private({"info_hash": torrent_hash, "info_url": info_url, "download_url": download_url})
        archive.record(hash=torrent_hash, covers=covers, info_url=info_url, private=private, **row)
    except Exception as exc:
        log.warning("[direct] not noted in the archive: %s", exc)


def _swap_in(source: Path, destination: Path, old: list[Path], *, title: str, release: str, start: float, end: float,
             roots: list[Path]) -> list[Path]:
    """Bring a file to the library's drive, then swap it for the ones it replaces, which are kept a week."""
    from bankai.web import kept_files

    def root_of(path: Path) -> Path:
        return next((root for root in roots if root in path.parents), path.parent.parent)

    root = root_of(destination)
    staging = kept_files.incoming(root)
    try:
        _copy_with_sidecars(source, staging / destination.name, start_percent=start, end_percent=end)
        subtitle = direct.english_subtitle_file(source)
        if subtitle is not None and subtitle.parent != source.parent:
            beside = staging / f"{destination.stem}.en{subtitle.suffix.casefold()}"
            if not beside.exists():
                shutil.copy2(subtitle, beside)
        fresh = [(path, destination.with_name(path.name)) for path in sorted(staging.iterdir())]
        # A copy on another drive is kept there: each drive's own files go in one swap, the new file with the first.
        by_root: dict[Path, list[Path]] = {}
        for path in old:
            by_root.setdefault(root_of(path), []).extend(kept_files.with_subtitles(path))
        first = root if root in by_root else next(iter(by_root))
        kept_files.swap(by_root.pop(first), fresh, root=first, title=title, release=release)
        for other, paths in by_root.items():
            kept_files.swap(paths, [], root=other, title=title, release=release)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    for path in old:
        log.info("[direct] replaced, kept for a week: %s", path)
        _tidy_folder(path.parent, destination, root_of(path))
    return old


def _tidy_folder(folder: Path, destination: Path, root: Path) -> None:
    """The folder a film left for another one: its poster and NFO alone are no film, and an empty season is none."""
    if folder == destination.parent or root not in folder.parents or destination.is_relative_to(folder):
        return
    if any(path.is_dir() or path.suffix.casefold() not in _LEFTOVERS for path in folder.iterdir()):
        return
    shutil.rmtree(folder, ignore_errors=True)


_LEFTOVERS = {".nfo", ".jpg", ".jpeg", ".png", ".webp", ".tbn"}


def _by_language(
    sources: list[Path],
    *,
    release_title: str,
    kind: str,
    by_language: dict[str, dict[str, Any]],
    title: str,
    year: int | None,
    season: int | None,
    only: set[tuple[int, int]] | None,
    names: tuple[str, ...],
    replace_paths: tuple[Path, ...] = (),
    keep_old: bool = False,
    any_language: bool = False,
) -> tuple[list[tuple[Path, Path]], list[tuple[Path, str]], dict[Path, list[Path]]]:
    """Each file into the folder of its audio's language, and the English-only copies it replaces.

    A German file replaces the English-only copies; an English one only copies of a lower
    picture class (Modern Family S08 in 720p by a 1080p release), often at its own name.
    ``replace_paths``: library files picked by hand to be replaced (Replace with magnet link):
    the release's file for their episode replaces them whatever their language or picture.
    ``keep_old`` (Replace in the review): only a file that fits (``unfit``), and the old one is kept a week.
    """
    chosen: dict[tuple[int, int], list[Path]] = {}
    for path in replace_paths:
        if kind == "movie":
            chosen.setdefault((0, 0), []).append(path)
            continue
        numbers = direct.file_episode(path.name)
        if numbers:
            for episode in range(numbers[1], (numbers[2] or numbers[1]) + 1):
                chosen.setdefault((numbers[0], episode), []).append(path)
    library = direct.held(kind, title, year, names)
    placed: list[tuple[Path, Path]] = []
    left: list[tuple[Path, str]] = []
    replaces: dict[Path, list[Path]] = {}
    for source in sources:
        german = direct.has_german(source, release_title)
        language = "German" if german else "English"
        row = by_language.get(language) or next(iter(by_language.values()))
        # The show's folder as either library names it: the German folder may hold it under its German name.
        folder_title, folder_year = title, year
        existing = direct.existing_folder(Path(row["root"]), title, year, names)
        if existing is not None:
            dated = re.match(r"^(.*?)\s*\(((?:19|20)\d\d)\)\s*$", existing.name)
            folder_title, folder_year = (dated.group(1), int(dated.group(2))) if dated else (existing.name, year)
        found, skipped = direct.placements(
            [source], kind=kind, root=Path(row["root"]), title=folder_title, year=folder_year, season=season,
        )
        left.extend(skipped)
        for src, destination in found:
            if kind == "movie":
                keys = [(0, 0)]
            else:
                numbers = direct.file_episode(destination.name)
                keys = [(numbers[0], e) for e in range(numbers[1], (numbers[2] or numbers[1]) + 1)] if numbers else []
            if only is not None and kind != "movie" and not any(key in only for key in keys):
                left.append((src, "not one of the episodes wanted"))
                continue
            picked = [path for key in keys for path in chosen.get(key, [])]
            if picked and keep_old:
                why = unfit(src, picked, any_language=any_language)
                if why:
                    left.append((src, f"not put in place of the library's: {why}"))
                    continue
                placed.append((src, destination))
                replaces[destination] = list(dict.fromkeys(picked))
                continue
            if picked:
                if not german and direct.has_english_subtitles(src) is not True:
                    left.append((src, NO_ENGLISH_SUBTITLES))
                    continue
                # Picked by hand to be replaced: whatever the library holds of it.
                placed.append((src, destination))
                replaces[destination] = list(dict.fromkeys(picked))
                continue
            if any(key in library["German"] for key in keys):
                left.append((src, "the library has it in German"))
                continue
            english = [path for key in keys for path in library["English"].get(key, [])]
            if not german and direct.has_english_subtitles(src) is not True:
                # English audio needs English subtitles; the release is passed over for another.
                left.append((src, NO_ENGLISH_SUBTITLES))
                continue
            if not german and english:
                # An English copy is replaced by a better picture (720p by 1080p), or by as good
                # a one when it has no English subtitles -- never by its like.
                new, old = direct.picture_rank(src), [direct.picture_rank(path) for path in english]
                lacking = any(direct.has_english_subtitles(path) is False for path in english)
                known = new is not None and all(rank is not None for rank in old)
                if not known or not (all(rank < new for rank in old) or (lacking and all(rank <= new for rank in old))):
                    left.append((src, "the library has it in English"))
                    continue
                placed.append((src, destination))
                replaces[destination] = english
                continue
            placed.append((src, destination))
            if german:
                replaces[destination] = [path for path in english if path != destination]
    return placed, left, replaces


__all__ = ["download_direct"]

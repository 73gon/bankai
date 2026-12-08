"""The files of the German review's torrents, read ahead so the Replace check answers at once.

A magnet carries only a hash: its files had to be asked of the swarm (qBittorrent's fetchMetadata), seconds
to minutes a torrent, and a dead one never answers -- checking a batch of releases meant waiting on all of
them (Dec 2026). Most releases need no swarm: nekobt's API lists a torrent's files, and an indexer's link is
the .torrent itself. Only a bare magnet is asked of the swarm. Each file list is kept per info hash in
``torrent_files.json``; the review's pass reads the ones not yet known (``prefetch``), newest first, a few at
a time, and the magnet preview reads them before it asks anyone (``metadata``).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from pathlib import Path
from typing import Any

from bankai.kept_json import KeptJson, a_dict
from bankai.logging import get_logger
from bankai.web.state_lock import StateLock

log = get_logger(__name__)

# A release whose files could not be read is tried again after this long (a dead magnet, a site down).
RETRY_SECONDS = 12 * 3600
# Per pass of the review: how many releases are read, and how many at once.
PER_PASS = 120
AT_ONCE = 4
# How long the swarm is given for one bare magnet.
SWARM_WAIT = 25.0

# The web's pass and a one-off read (another process) write it: a file lock, the file read again under it.
_LOCK = StateLock("torrent_files")


def _store() -> Path:
    from bankai.cli import bgjobs

    return bgjobs.jobs_root().parent / "torrent_files.json"


_KEPT: KeptJson[dict] = KeptJson(lambda: _store(), a_dict, dict, recheck=2.0)


def _save(entries: dict[str, dict[str, Any]]) -> None:
    """Entries by info hash, written in one go (the store is megabytes: not once per release)."""
    if not entries:
        return
    with _LOCK:
        _KEPT.forget()
        data = dict(_KEPT.get())
        data.update({info_hash.casefold(): entry for info_hash, entry in entries.items()})
        path = _store()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".part")
        temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, path)
        _KEPT.forget()


def known(info_hash: str | None) -> dict[str, Any] | None:
    """The kept entry of a hash: {name, files, private, at} or {failed, at}."""
    return _KEPT.get().get((info_hash or "").casefold()) if info_hash else None


def metadata(info_hash: str | None) -> dict[str, Any] | None:
    """A kept file list in the shape qBittorrent's fetchMetadata answers (for the magnet preview)."""
    entry = known(info_hash)
    if not entry or not entry.get("files"):
        return None
    return {"info": {"name": entry.get("name") or "", "files": entry["files"], "private": bool(entry.get("private"))}, "trackers": []}


def remember(info_hash: str, meta: dict[str, Any]) -> None:
    """A file list the swarm gave the preview: kept, so it is never asked for again."""
    from bankai.web import magnet_preview

    info = meta.get("info") or {}
    files = [{"path": row["path"], "length": row["size"]} for row in magnet_preview.files_of(meta)]
    if files:
        _save({info_hash: {"name": info.get("name") or "", "files": files, "private": bool(info.get("private")), "at": time.time()}})


def _hash_of(row: dict[str, Any]) -> str | None:
    if row.get("info_hash"):
        return str(row["info_hash"]).casefold()
    for key in ("magnet_uri", "torrent_url"):
        found = re.search(r"btih:([0-9a-fA-F]{40})", str(row.get(key) or ""))
        if found:
            return found.group(1).casefold()
    return None


async def _from_nekobt(source_id: str) -> dict[str, Any]:
    from bankai.web import nekobt

    async with nekobt._client() as client:
        response = await client.get(f"/api/v1/torrents/{source_id}")
        response.raise_for_status()
        body = response.json()
    data = body.get("data", body) if isinstance(body, dict) else {}
    files = [
        {"path": str(row.get("path") or row.get("name") or ""), "length": int(row.get("length") or 0)}
        for row in data.get("files") or []
        if isinstance(row, dict)
    ]
    if not files:
        raise RuntimeError("nekobt lists no files for it")
    return {"name": str(data.get("title") or ""), "files": files, "private": False}


async def _from_link(row: dict[str, Any]) -> tuple[str | None, dict[str, Any]]:
    """The .torrent behind an indexer's (or AnimeZ's) link: its hash and files."""
    from bankai.torrent import uploads

    # Prowlarr's download link sits in the magnet's field, its "torrent" link is the indexer's page
    # (as app._german_magnet reads them): the magnet's field first.
    url = next((str(row.get(key)) for key in ("magnet_uri", "torrent_url") if str(row.get(key) or "").casefold().startswith(("http://", "https://"))), "")
    if row.get("source") == "animez":
        from bankai.web import avistaz

        data = await avistaz.fetch_torrent(url)
    else:
        from bankai.processor.direct import _link

        magnet, data, info_hash = await _link(None, url)
        if not data:
            if magnet:
                return info_hash, await _from_swarm(magnet)
            raise RuntimeError("the link gave no torrent")
    facts = await asyncio.to_thread(uploads.read, data)
    return facts["info_hash"], {"name": facts["name"], "files": facts["files"], "private": facts["private"]}


async def _from_swarm(magnet: str) -> dict[str, Any]:
    from bankai.web import magnet_preview

    meta = await magnet_preview.metadata(magnet, wait=SWARM_WAIT)
    if meta is None:
        raise RuntimeError(f"no peer answered with its files in {int(SWARM_WAIT)} seconds")
    info = meta.get("info") or {}
    files = [{"path": one["path"], "length": one["size"]} for one in magnet_preview.files_of(meta)]
    return {"name": info.get("name") or "", "files": files, "private": bool(info.get("private"))}


async def fetch(row: dict[str, Any], *, again: bool = False) -> dict[str, Any] | None:
    """A review release's files, read and kept: nekobt's API, else its .torrent link, else the swarm.
    The kept entry when known already (a failure only after RETRY_SECONDS, or with ``again``)."""
    entry = known(_hash_of(row))
    if entry and (entry.get("files") or (not again and time.time() - float(entry.get("at") or 0) < RETRY_SECONDS)):
        return entry
    info_hash, entry = await _read(row)
    if info_hash:
        await asyncio.to_thread(_save, {info_hash: entry})
    return entry


async def _read(row: dict[str, Any]) -> tuple[str | None, dict[str, Any]]:
    """A release's files, from wherever it can be read; a failure as {failed, at}. Nothing kept."""
    info_hash = _hash_of(row)
    try:
        if row.get("source") == "nekobt" and row.get("source_id"):
            found = await _from_nekobt(str(row["source_id"]))
        elif any(str(row.get(key) or "").casefold().startswith(("http://", "https://")) for key in ("torrent_url", "magnet_uri")):
            read_hash, found = await _from_link(row)
            info_hash = info_hash or read_hash
        else:
            magnet = next((str(row.get(key)) for key in ("magnet_uri", "torrent_url") if str(row.get(key) or "").startswith("magnet:")), "")
            if not magnet:
                raise RuntimeError("it has neither a magnet nor a .torrent link")
            found = await _from_swarm(magnet)
        entry = {**found, "at": time.time()}
    except Exception as exc:  # noqa: BLE001 -- kept as a failure, tried again later
        entry = {"failed": str(exc) or type(exc).__name__, "at": time.time()}
    return info_hash, entry


async def prefetch(rows: list[dict[str, Any]], *, limit: int = PER_PASS) -> dict[str, int]:
    """The files of up to ``limit`` releases not known yet, newest first, a few at a time."""
    wanted = []
    for row in sorted(rows, key=lambda one: -float(one.get("found_at") or 0)):
        entry = known(_hash_of(row))
        if entry and (entry.get("files") or time.time() - float(entry.get("at") or 0) < RETRY_SECONDS):
            continue
        wanted.append(row)
        if len(wanted) >= limit:
            break
    read = failed = 0
    for start in range(0, len(wanted), AT_ONCE * 5):
        chunk: dict[str, dict[str, Any]] = {}
        for at in range(start, min(start + AT_ONCE * 5, len(wanted)), AT_ONCE):
            for info_hash, entry in await asyncio.gather(*(_read(row) for row in wanted[at:at + AT_ONCE])):
                if info_hash:
                    chunk[info_hash] = entry
                if entry.get("files"):
                    read += 1
                else:
                    failed += 1
        await asyncio.to_thread(_save, chunk)
    if wanted:
        log.info("German review: files of %d release(s) read ahead, %d could not be", read, failed)
    return {"files_read": read, "files_failed": failed}


__all__ = ["fetch", "known", "metadata", "prefetch", "remember"]

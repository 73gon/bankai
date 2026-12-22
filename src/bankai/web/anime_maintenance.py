"""Keeping the anime library's AniList data and layout current: a scheduler pass.

Every few minutes, a little at a time:

- the anime-offline-database, when its copy is a week old;
- AniList's records of every entry the library shows -- the members of each
  collection, the entries on disk, the entries the automation follows -- and
  of what they are related to, each refreshed weekly, a few batches a pass,
  so hundreds of entries are never asked for in one burst;
- entries on disk or followed that are in no collection yet joining one, and
  sequels AniList has announced since joining their show's collection;
- the AniList-TMDB id list weekly, and the TMDB artwork each collection
  needs (backdrops, logos, season posters), a few records a pass;
- every collection whose layout changed since the last pass laid out again:
  renamed into place, NFO files written. What changed is told by a
  fingerprint of what the layout is made from, so a pass with nothing new
  costs a few hashes.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.metadata import anilist, animelists, jikan, offline, tmdb
from bankai.loop_lock import LoopLock
from bankai.web import (
    age_ratings,
    anime_artwork,
    anime_collections,
    anime_dubs,
    anime_files,
    anime_layout,
    encode_library,
    genre_sync,
)

log = get_logger(__name__)

_LOCK = LoopLock()  # one per event loop (bankai.loop_lock)
# 2: placeholder episode titles ("Untitled") are no longer written into NFO files.
# 3: artwork from TMDB beside AniList's: backdrop, thumb, logo, banner, Specials poster.
_LAYOUT_VERSION = 5  # 5: tvshow.nfo carries the TMDB show id whenever known (4: season names), Dec 2026
# TMDB records fetched a pass at most, for the collections' artwork.
_TMDB_PER_PASS = 25
# Pictures whose text is read a pass (about a second each, web.artwork_pick).
_TEXTS_PER_PASS = 60


def _fingerprints_path() -> Path:
    return bgjobs.jobs_root().parent / "anime_layout_fingerprints.json"


def _load_fingerprints() -> dict[str, str]:
    try:
        raw = json.loads(_fingerprints_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _save_fingerprints(rows: dict[str, str]) -> None:
    path = _fingerprints_path()
    write_json(path, rows)


def fingerprints(layout: anime_layout.Layout, published: set[str]) -> dict[str, str]:
    """What each collection's layout is made of, hashed: its folder, places, names, AniList data, files.

    And whether the disk has room for pictures: a collection laid out while it
    had none got no posters, so once there is room again it is laid out anew.
    """
    pictures = anime_layout.pictures_allowed()
    # Raised when what the layout writes changes, so every collection is written anew once.
    version = _LAYOUT_VERSION
    by_collection: dict[int, list[str]] = {}
    for rel, pairs in layout.rows.items():
        cid = layout.of.get(pairs[0][0])
        if cid is not None:
            by_collection.setdefault(cid, []).append(rel)
    busy = encode_library.busy_path()
    result = {}
    for cid, row in layout.store.collections.items():
        plan = layout.plans[cid]
        media = {
            str(aid): {
                **{key: value for key, value in anilist.media(aid).items() if key != "fetched_at"},
                # MyAnimeList's episode titles go into the NFO files too.
                "mal_titles": jikan.titles(anilist.media(aid).get("mal_id")),
                # And the titles as the NFO files get them: a change in how they
                # are chosen (One Piece's count) changed no input above, so
                # Fire Force kept "Episode 13" with its title known.
                "episodes": anilist.episodes(aid),
            }
            for aid in row.members
        }
        files = sorted((rel, rel in published) for rel in by_collection.get(cid, []))
        # The pictures each slot shows: a choice by hand, or TMDB's artwork arriving, lays it out anew.
        art = anime_artwork.resolved(cid, row, plan)
        # A file of it being encoded was not moved: its fingerprint changes once the encode is done.
        holding = bool(busy) and any(busy.endswith("/" + rel) for rel in by_collection.get(cid, []))
        # The genres tvshow.nfo writes: a rule changed, or curated genres switched on, writes it anew.
        main = row.title if row.title is not None else row.members[0]
        shown_genres = genre_sync.anime_genres(cid, list(anilist.media(main).get("genres") or []))
        # Its approved age rating: approved or changed, tvshow.nfo is written anew. Only once there
        # is one, so the others keep their fingerprints and are not all laid out again.
        rating = age_ratings.nfo_rating(cid)
        # Its German dub tag (anime_dubs): gained or lost, tvshow.nfo is written anew. Only when
        # there is one, so the others keep their fingerprints.
        dubbed = anime_dubs.tags(layout.folders.get(cid))
        material = json.dumps(
            [layout.folders.get(cid), row.as_dict(), plan.seasons, plan.offsets, plan.specials, media, files, pictures, version, art, shown_genres, holding, plan.names]
            + ([rating] if rating[0] else [])
            + ([dubbed] if dubbed else []),
            sort_keys=True,
            default=str,
        )
        result[str(cid)] = hashlib.sha1(material.encode("utf-8")).hexdigest()
    return result


def _published() -> set[str]:
    """The keys of the files in the library itself (not staging), from the held tree."""
    from bankai.web import library_walk

    root = Path(get_settings().transfer.anime_shows_dir)
    try:
        rows = library_walk.files([root])
    except OSError:
        return set()
    return {key for row in rows if (key := anime_files.key(row["path"]))}


def _followed() -> set[int]:
    from bankai.web import erai

    state = erai.state_for_reading()
    blocked = erai._policy_anilist_ids(erai._load_policies())
    return {int(aid) for aid in state.get("anime") or {} if str(aid).isdigit()} - blocked


async def run(*, max_batches: int = 4, layout: bool = True) -> dict[str, Any]:
    """One pass; returns what it did."""
    if _LOCK.locked():
        return {"skipped": "a pass is running"}
    async with _LOCK:
        renewed = await offline.refresh()
        store = await asyncio.to_thread(anime_collections.load)
        rows = await asyncio.to_thread(anime_files.load)
        followed = await asyncio.to_thread(_followed)
        on_disk = {aid for pairs in rows.values() for aid, _episode in pairs}
        wanted = set(store.of()) | on_disk | followed
        fetched = await anilist.ensure(wanted, max_batches=max_batches)
        near = {other for aid in wanted for other, _kind, _form in anilist.relations(aid)} - wanted
        fetched += await anilist.ensure(near, refresh=False, max_batches=2)
        # Episodes on disk the streaming sites name none of: MyAnimeList's titles, a few pages a pass.
        # Asked again weekly while any of their episodes on disk has no title, finished or not: asked while
        # it aired, a season MyAnimeList named nothing of then waited 90 days after it ended (41 entries, Dec 2026).
        untitled = [
            (int(mal), False)
            for aid in sorted(on_disk)
            if (mal := anilist.media(aid).get("mal_id")) and anilist.untitled(aid)
        ]
        titled = await jikan.ensure(untitled, max_requests=8)
        await animelists.refresh()

        def regroup() -> set[int]:
            with anime_collections.editing() as current:
                loose = sorted((on_disk | followed) - set(current.of()))
                changed = anime_collections.join(loose, current) | anime_collections.extend(current)
                for cid in changed:
                    if cid in current.collections:
                        anime_collections.settle_specials(current.collections[cid])
                return changed

        grown = await asyncio.to_thread(regroup)
        result: dict[str, Any] = {
            "offline_renewed": renewed,
            "fetched": fetched,
            "collections_grown": len(grown),
            "episode_titles": titled,
            # Who could not be asked this pass, and what they said: the dashboard shows it.
            "anilist_error": dict(anilist.last_error) or None,
            "jikan_error": dict(jikan.last_error) or None,
        }
        if not layout:
            return result
        # Which collections have German audio, as Jellyfin last read their files (every few hours).
        try:
            if await anime_dubs.refresh() is not None:
                result["dubs_refreshed"] = True
        except Exception as exc:
            log.warning("[anime dubs] Jellyfin could not be asked: %s", exc)
        store = await asyncio.to_thread(anime_collections.load)
        rows = await asyncio.to_thread(anime_files.load)
        built = await asyncio.to_thread(anime_layout.Layout.build, store, rows)
        result["artwork_fetched"] = await anime_artwork.ensure(
            ((row, built.plans[cid]) for cid, row in store.collections.items()), limit=_TMDB_PER_PASS
        )
        # The text on the posters and thumbs the automatic choice looks at: a clean one with the title is
        # chosen once read, which changes the fingerprint and lays the collection out anew.
        try:
            result["artwork_read"] = await anime_artwork.read_texts(
                ((row, built.plans[cid]) for cid, row in store.collections.items()), limit=_TEXTS_PER_PASS
            )
        except Exception as exc:
            log.warning("[anime artwork] reading the pictures' text failed: %s", exc)
        if tmdb.last_error:
            result["tmdb_error"] = dict(tmdb.last_error)
        published = await asyncio.to_thread(_published)
        now = await asyncio.to_thread(fingerprints, built, published)
        before = await asyncio.to_thread(_load_fingerprints)
        due = {int(cid) for cid, value in now.items() if before.get(cid) != value}
        if due:
            outcome = await anime_layout.relayout(due, label="maintenance")
            result.update(
                laid_out=len(due), moved=outcome["moved"], nfo_written=outcome["nfo_written"],
                pictures=outcome["pictures"],
            )
            if outcome["moved"]:
                log.info("anime layout: %d files moved into place", outcome["moved"])
            if outcome["moved"] or outcome["pictures"]:
                # The dashboard's disk breakdown would show the library as it was until its next scan.
                from bankai.web import storage

                storage.refresh()
            # Taken again: the layout itself moved files and wrote what they are.
            store = await asyncio.to_thread(anime_collections.load)
            rows = await asyncio.to_thread(anime_files.load)
            built = await asyncio.to_thread(anime_layout.Layout.build, store, rows)
            now = await asyncio.to_thread(fingerprints, built, published)
        await asyncio.to_thread(_save_fingerprints, now)
        return result


__all__ = ["fingerprints", "run"]

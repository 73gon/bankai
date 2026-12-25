"""Routes: The Movies & Shows library, its titles and its moves.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


import time
from typing import Any

from bankai.config import reset_settings_cache


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        _SERVER_DIR_KEYS,
        LibraryMatchRequest,
        LibraryMoveRequest,
        Path,
        Request,
        ServerDirRequest,
        ServerRenameRequest,
        _validate_media_title,
        asyncio,
        erai_mod,
        get_settings,
        log,
        media_mod,
        os,
        re,
        suppress,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    _anime_library_payload = ctx["_anime_library_payload"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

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
        from bankai.web import library_walk, mas_artwork

        # What the automatic poster and thumb found: the cards' "no text artwork" mark.
        try:
            found = mas_artwork._auto_path().stat().st_mtime_ns
        except OSError:
            found = 0
        return (library_walk.generation(), found)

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

    _show_details: dict[str, tuple[float, dict]] = {}

    async def _library_show(aids: set[int]) -> dict | None:
        """The Library page's show holding any of these AniList entries. The last listing built is enough to
        find it: any POST marks the snapshot stale, and waiting for its rebuild cost seconds a release."""
        listing = snaps["anime_library"].value or (await snaps["anime_library"].get()).value or {}
        return next((show for show in listing.get("shows") or [] if aids & set(show.get("anilist_ids") or [])), None)

    async def _show_episodes(key: str) -> list[dict]:
        """A show's episodes, on disk or not -- kept a minute: built anew for each release, a batch check of a
        dozen took 12-29 s a release (Dec 2026)."""
        kept = _show_details.get(key)
        if kept is not None and time.monotonic() - kept[0] < 60:
            detail = kept[1]
        else:
            detail = await _anime_library_payload(show=key)
            _show_details[key] = (time.monotonic(), detail)
        return [row for show in detail.get("shows") or [] for row in show.get("episodes") or []]

    def _targetable(row: dict) -> bool:
        return bool(
            row.get("anilist_id") and row.get("anilist_episode") and row.get("season_number") is not None
            and row.get("episode") is not None and not row.get("tba")
        )

    def _target(row: dict) -> dict:
        """An episode a torrent file can be picked for."""
        return {
            "key": f"{row['anilist_id']}:{row['anilist_episode']}",
            "anilist_id": row["anilist_id"],
            "anilist_episode": row["anilist_episode"],
            "season": int(row["season_number"]),
            "episode": int(row["episode"]),
            "label": f"S{int(row['season_number']):02d}E{int(row['episode']):02d}",
            "title": row.get("episode_title"),
            "file": Path(row["path"]).name if row.get("path") and not row.get("missing") else None,
            "german": bool(row.get("german_dub")),
        }

    @app.get("/api/anime/match-episodes")
    async def anime_match_episodes(anilist_id: int = Query(..., gt=0)) -> dict:
        """Every episode a torrent file can be matched to in the anime an AniList entry belongs to: the
        library's show holding it, all its seasons (on disk or not) -- else, an anime not in the library, the
        entry's own episodes as season 1. What the matching's anime / season / episode pickers offer."""
        from bankai.metadata import anilist

        show = await _library_show({anilist_id})
        if show is not None:
            targets = [_target(row) for row in await _show_episodes(show["key"]) if _targetable(row)]
            titles = {int(entry["anilist_id"]): entry.get("title") for entry in show.get("collection_entries") or [] if entry.get("anilist_id")}
            seasons: dict[int, list[str]] = {}
            for target in targets:
                names = seasons.setdefault(target["season"], [])
                title = titles.get(int(target["anilist_id"]))
                if title and title not in names:
                    names.append(title)
            # Each AniList entry of the show, in the order of its seasons: what the entry picker offers first.
            first_season: dict[int, int] = {}
            for target in targets:
                first_season.setdefault(int(target["anilist_id"]), target["season"])
            entries = [
                {"anilist_id": aid, "name": titles.get(aid) or f"AniList {aid}", "season": season}
                for aid, season in sorted(first_season.items(), key=lambda pair: (pair[1], pair[0]))
            ]
            return {
                "anilist_id": anilist_id, "name": show.get("title") or show["key"], "in_library": True, "targets": targets,
                "entries": entries,
                "seasons": [{"season": number, "names": names} for number, names in sorted(seasons.items())],
            }
        entry = await anilist.anime(anilist_id)
        if entry is None:
            raise HTTPException(status_code=404, detail="AniList has no such anime")
        # bankai's own list: an airing entry has no count on AniList yet (Devils' Crest offered one episode),
        # its aired and scheduled ones are known.
        known = await asyncio.to_thread(anilist.episodes, anilist_id)
        numbered = [(number, title) for number, title, _aired in known] or [(n, None) for n in range(1, (entry.episodes or 1) + 1)]
        targets = [
            {
                "key": f"{anilist_id}:{number}", "anilist_id": anilist_id, "anilist_episode": number,
                "season": 1, "episode": number, "label": f"S01E{number:02d}", "title": title, "file": None, "german": False,
            }
            for number, title in numbered
        ]
        return {
            "anilist_id": anilist_id, "name": entry.name, "in_library": False, "targets": targets,
            "entries": [{"anilist_id": anilist_id, "name": entry.name, "season": 1}],
            "seasons": [{"season": 1, "names": [entry.name]}],
        }

    async def _anime_targets(paths: list[str], missing: list[dict], files: list[dict]) -> dict:
        """What the Replace dialog lets a torrent file be picked for: every episode of the ticked
        episodes' seasons (on disk or not), and each file's automatic pick among them (``target``)."""
        from bankai.web import anime_files

        aids = {int(pair[0]) for raw in paths for pair in await asyncio.to_thread(anime_files.of, raw)}
        aids |= {int(row["anilist_id"]) for row in missing if str(row.get("anilist_id") or "").isdigit()}
        if not aids:
            return {}
        show = await _library_show(aids)
        if show is None:
            return {}
        episodes = await _show_episodes(show["key"])
        ticked_names = {Path(raw).name for raw in paths}
        seasons = {row.get("season_number") for row in episodes if row.get("path") and Path(row["path"]).name in ticked_names}
        seasons |= {int(row["season_number"]) for row in missing if str(row.get("season_number") or "").isdigit()}
        targets = [_target(row) for row in episodes if row.get("season_number") in seasons and _targetable(row)]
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
            # The episodes to adjust the matching by hand: the one-release dialog's, seconds to build -- the
            # batch check (German dubs) shows the matching alone and asks without them.
            if scope == "anime" and not result.get("pending") and req.get("targets", True):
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
                german_dub=bool(req.get("german_dub")),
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
        """CPU, memory, GPU and network now, for the Dashboard; each Windows drive's load and what is
        being played from which drive (why a film starts slowly or stutters)."""
        from bankai.web import disk_load, players
        from bankai.web import system_usage as usage

        async def _playing() -> tuple[list, list]:
            try:
                return await asyncio.wait_for(players.playing(), timeout=3)
            except asyncio.TimeoutError:
                return [], ["The players"]

        out, disks, (playing, silent) = await asyncio.gather(asyncio.to_thread(usage.sample), asyncio.to_thread(disk_load.sample), _playing())
        if disks is not None:
            holds = disk_load.holds()
            for disk in disks:
                disk["holds"] = [name for letter in disk["letters"] for name in holds.get(letter, [])]
        out["disks"] = disks
        out["playing"], out["playing_silent"] = playing, silent
        return out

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

    @app.post("/api/mas/artwork/automatic")
    async def mas_artwork_automatic(req: dict) -> dict:
        """The automatic poster and thumb (clean art with the title) for every title, or the ones named
        (``keys``); ``dry_run`` only says what would change."""
        from bankai.web import mas_artwork

        value = (await snaps["mas_library"].get()).value
        keys = {str(key) for key in req.get("keys") or []} or None
        summary = await mas_artwork.run_in_thread(value, dry_run=bool(req.get("dry_run")), only=keys)
        snaps["mas_library"].invalidate()
        return summary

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

    return {"_encode_stamp": _encode_stamp, "_manga_releases_stamp": _manga_releases_stamp, "_mas_inputs": _mas_inputs, "_track_cleanup_stamp": _track_cleanup_stamp, "magnet_preview": magnet_preview}

"""Routes: Manga and light novels: found on nyaa, matched, downloaded once approved.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        Any,
        Request,
        asyncio,
        time,
    )
    HTTPException = ctx["HTTPException"]
    _anime_state_files = ctx["_anime_state_files"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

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

    async def _manga_layout_payload() -> dict:
        from bankai.web import manga_layout

        return {**await asyncio.to_thread(manga_layout.plan), "journals": await asyncio.to_thread(manga_layout.journals)}

    # The manga library's banner asks it on every visit: 1.6-5 s of folder stats over 9p. Kept built like the
    # library (rebuilt when bankai's manga files change, and once a minute for what changes on disk alone).
    snaps.add(
        "manga_layout",
        _manga_layout_payload,
        inputs=lambda: (_manga_files(), int(time.time() // 60)),
        tags={"manga"},
        min_interval=5.0,
        max_age=120.0,
    )

    @app.get("/api/manga/layout", response_model=None)
    async def manga_layout_plan(request: Request):
        """What laying the manga out by collection would move and rename; nothing moves. With the runs done."""
        return snapshots_mod.response(await snaps["manga_layout"].get(), request)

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

    return {}

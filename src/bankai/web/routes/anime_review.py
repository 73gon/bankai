"""Routes: The anime review and the blacklist.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        Request,
        asyncio,
        erai_mod,
        re,
    )
    HTTPException = ctx["HTTPException"]
    _review_inputs = ctx["_review_inputs"]
    _run_action = ctx["_run_action"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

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

    return {"_label": _label}

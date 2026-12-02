"""Routes: German age ratings (FSK) of anime and shows.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    HTTPException = ctx["HTTPException"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]
    from starlette.requests import Request

    async def _age_ratings_payload() -> dict:
        from bankai.web import age_ratings

        return await age_ratings.plan()

    # 0.4-0.7 s a visit (Jellyfin asked each time): kept built, rebuilt when bankai's rating files change or
    # every few minutes for what changes in Jellyfin; any change through the API rebuilds it.
    snaps.add(
        "age_ratings",
        _age_ratings_payload,
        inputs=ctx["_anime_state_files"]("age_ratings.json", "anime_collections.json", "anime_files.json"),
        tags={"genres"},
        min_interval=5.0,
        max_age=300.0,
    )

    @app.get("/api/age-ratings", response_model=None)
    async def age_ratings_overview(request: Request):
        """Every anime collection and show with the FSK rating bankai would give it, where from
        (TMDB's German rating, an estimate from another country's, by hand), and what it has now."""
        import httpx

        try:
            return snapshots_mod.response(await snaps["age_ratings"].get(), request)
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

    return {}

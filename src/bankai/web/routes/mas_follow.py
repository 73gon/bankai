"""Routes: Followed shows, and films from torrents.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        FollowRequest,
        asyncio,
        log,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]

    follow_tasks: set[asyncio.Task] = set()

    def _follow_soon(tmdb_id: int) -> None:
        from bankai.web import mas_follow

        async def go() -> None:
            try:
                await mas_follow.run(only=tmdb_id)
            except Exception as exc:
                log.warning("follow pass for %s failed: %s", tmdb_id, exc)

        task = asyncio.ensure_future(go())
        follow_tasks.add(task)
        task.add_done_callback(follow_tasks.discard)

    @app.get("/api/mas/follow")
    async def follow_list() -> dict:
        from bankai.web import mas_follow

        return {"shows": await mas_follow.overview()}

    @app.get("/api/mas/follow/preview")
    async def follow_preview(tmdb_id: int = Query(...), quality: str = Query("1080p")) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.preview(tmdb_id, quality=quality)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/mas/follow")
    async def follow_add(req: FollowRequest) -> dict:
        from bankai.web import mas_follow
        from bankai.web.anime_library import show_info

        info = await show_info(req.tmdb_id)
        if not info:
            raise HTTPException(status_code=404, detail="TMDB has no such show (or cannot be reached)")
        before = mas_follow.get(req.tmdb_id)
        try:
            row = await asyncio.to_thread(
                mas_follow.follow,
                req.tmdb_id,
                title=info["name"],
                year=info.get("year"),
                quality=req.quality,
                roots={"German": req.root_german, "English": req.root_english},
                names=[info["german"]] if info.get("german") else [],
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        # Only following (or another quality) has anything new to look for; a folder
        # changed applies to the next downloads as they come.
        if before is None or before.get("quality") != row.get("quality"):
            _follow_soon(req.tmdb_id)
        return row

    @app.delete("/api/mas/follow/{tmdb_id}")
    async def follow_remove(tmdb_id: int) -> dict:
        from bankai.web import mas_follow

        return {"removed": await asyncio.to_thread(mas_follow.unfollow, tmdb_id)}

    @app.get("/api/mas/follow/{tmdb_id}")
    async def follow_detail(tmdb_id: int) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.detail(tmdb_id)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/mas/follow/{tmdb_id}/run")
    async def follow_run(tmdb_id: int) -> dict:
        """Look for this show's missing episodes now, whatever was searched before."""
        from bankai.web import mas_follow

        if mas_follow.get(tmdb_id) is None:
            raise HTTPException(status_code=404, detail="that show is not followed")
        await asyncio.to_thread(mas_follow.forget_searches, tmdb_id)
        _follow_soon(tmdb_id)
        return {"started": True}

    @app.get("/api/mas/movie/releases")
    async def movie_releases(tmdb_id: int = Query(...), quality: str = Query("1080p")) -> dict:
        from bankai.web import mas_follow

        try:
            return await mas_follow.movie_releases(tmdb_id, quality=quality)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    # ------------------------------------------------------------------
    # Anime (Nyaa-only direct downloads)
    # ------------------------------------------------------------------
    # Listings asked of nyaa and nekobt, kept 90 s by everything that shapes them: the search page fetched the
    # same listing on every visit and source switch (1 s from nyaa, up to 9 s from nekobt). What the library has
    # of each row is marked afresh on every answer.

    return {}

"""Routes: Movies & Shows review: German-dubbed releases found by the pass.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import asyncio
    HTTPException = ctx["HTTPException"]

    @app.get("/api/mas/review")
    async def mas_review() -> dict:
        """The German releases waiting for a word: a card per TMDB title, and the unmatched ones."""
        from bankai.web import mas_releases

        return await asyncio.to_thread(mas_releases.review)

    @app.post("/api/mas/review/refresh")
    async def mas_review_refresh() -> dict:
        """Look for German releases now, not at the pass's next turn."""
        from bankai.web import mas_releases

        return await mas_releases.discover()

    @app.post("/api/mas/review/discard")
    async def mas_review_discard(req: dict) -> dict:
        """Remove releases from the review; they are not offered again."""
        from bankai.web import mas_releases

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        return {"discarded": await asyncio.to_thread(mas_releases.discard, ids)}

    @app.post("/api/mas/review/link")
    async def mas_review_link(req: dict) -> dict:
        """These releases are this TMDB title (``{ids, kind, tmdb_id, name, year, poster_url}``)."""
        from bankai.web import mas_releases

        ids = [str(ident) for ident in req.get("ids") or [] if ident]
        kind = str(req.get("kind") or "")
        if not ids or kind not in {"movie", "show"} or not str(req.get("tmdb_id") or "").isdigit():
            raise HTTPException(status_code=422, detail="ids, kind (movie or show) and tmdb_id are required")
        match = {
            "tmdb_id": int(req["tmdb_id"]), "name": str(req.get("name") or ""), "year": req.get("year"),
            "poster_url": req.get("poster_url"), "german_title": req.get("german_title"),
        }
        return {"linked": await asyncio.to_thread(mas_releases.link, ids, kind, match)}

    @app.get("/api/mas/upgrades")
    async def mas_upgrades() -> dict:
        """Library titles the review has a better release of."""
        from bankai.web import mas_releases

        return await asyncio.to_thread(mas_releases.upgrades)

    @app.get("/api/mas/kept")
    async def mas_kept() -> dict:
        """Files a better release took the place of, kept for a week."""
        from bankai.web import kept_files

        return {"files": await asyncio.to_thread(kept_files.listing)}

    @app.post("/api/mas/kept/{ident}/restore")
    async def mas_kept_restore(ident: str) -> dict:
        """Put a replaced file back; the newer one is kept in its stead."""
        from bankai.web import kept_files
        from bankai.web import mas_library as library

        try:
            result = await asyncio.to_thread(kept_files.restore, ident)
        except (KeyError, OSError) as exc:
            raise HTTPException(status_code=409, detail=str(exc.args[-1] if isinstance(exc, KeyError) else exc)) from exc
        await asyncio.to_thread(library.invalidate)
        return result

    @app.delete("/api/mas/kept/{ident}")
    async def mas_kept_delete(ident: str) -> dict:
        """Delete a replaced file now, not at the end of its week."""
        from bankai.web import kept_files

        return {"deleted": await asyncio.to_thread(kept_files.delete, ident)}

    @app.post("/api/mas/review/{ident}/download")
    async def mas_review_download(ident: str, replace: bool = False, instead: bool = False) -> dict:
        """Download a German release into the library: each file by its own audio into the German
        folder (the English one if it turns out to have none), named as TMDB names the title.

        ``replace``: it takes the place of the library's copy, which is kept a week -- once the new file is
        there, has German audio and the length of the old one. ``instead``: other releases of the title still
        downloading are given up and wait in the review again."""
        from bankai.web import mas_download, mas_releases, torrent_ties

        row = await asyncio.to_thread(mas_releases.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        others = await asyncio.to_thread(mas_releases.downloading, ident)
        if others and not instead:
            raise HTTPException(status_code=409, detail="another release of this title is downloading: take this one instead of it")
        try:
            job = await mas_download.queue(row, replace=replace)
        except mas_download.Conflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        given_up = [other["job_id"] for other in others if await torrent_ties.give_up(other["job_id"])]
        await asyncio.to_thread(mas_releases.put_back, given_up)
        await asyncio.to_thread(mas_releases.mark_queued, ident, job.get("id"))
        return job

    return {}

"""Routes: Movies & Shows review: German-dubbed releases found by the pass.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        asyncio,
        webjobs,
    )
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

    @app.post("/api/mas/review/{ident}/download")
    async def mas_review_download(ident: str) -> dict:
        """Download a German release into the library: each file by its own audio into the German
        folder (the English one if it turns out to have none), named as TMDB names the title."""
        from bankai.web import direct, mas_releases

        row = await asyncio.to_thread(mas_releases.release, ident)
        if row is None:
            raise HTTPException(status_code=404, detail="that release is no longer in the review")
        kind = row["kind"]
        match = row.get("match") or {}
        guess = row.get("guess") or {}
        title = str(match.get("name") or guess.get("title") or "").strip()
        year = match.get("year") or guess.get("year")
        if not title:
            raise HTTPException(status_code=422, detail="link the release to a title first: its name gives none")
        roots = await asyncio.to_thread(direct.default_roots, kind)
        try:
            for language in ("German", "English"):
                if not roots.get(language):
                    raise ValueError(f"there is no {language} folder for {'films' if kind == 'movie' else 'shows'}")
                await asyncio.to_thread(direct.target, roots[language], kind)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        args = [
            "direct-download", "--release-title", row["title"], "--kind", kind, "--title", title,
            "--root-german", roots["German"], "--root-english", roots["English"],
        ]
        for option, value in (
            ("--download-url", row.get("download_url")),
            ("--magnet-uri", row.get("magnet_uri")),
            ("--info-hash", row.get("info_hash")),
            ("--info-url", row.get("info_url")),
            ("--year", year),
            ("--season", guess.get("season")),
        ):
            if value:
                args.extend([option, str(value)])
        if match.get("german_title") and match["german_title"] != title:
            args.extend(["--also-named", str(match["german_title"])])
        name = f"{title} ({year})" if year else title
        job = await asyncio.to_thread(
            webjobs.enqueue, kind="movie" if kind == "movie" else "show", title=f"{name} · German release · {row['title']}", args=args,
        )
        await asyncio.to_thread(mas_releases.mark_queued, ident, job.get("id"))
        return job

    return {}

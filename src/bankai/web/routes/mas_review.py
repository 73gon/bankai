"""Routes: Movies & Shows review: German-dubbed releases found by the pass.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


import re
from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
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
        from pathlib import Path

        from bankai.web import direct, mas_releases, torrent_ties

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
        found = await asyncio.to_thread(mas_releases.compared, row)
        old = [Path(path) for path in found["replaces"]] if replace else []
        if replace:
            here = await asyncio.to_thread(lambda: [path for path in old if path.is_file()])
            if not old or len(here) < len(old):
                raise HTTPException(status_code=409, detail="the library's files changed since: look at the title again in a few minutes")
        elif kind == "movie" and found["replaces"]:
            raise HTTPException(status_code=409, detail="the library has this film: use Replace")
        others = await asyncio.to_thread(mas_releases.downloading, ident)
        if others and not instead:
            raise HTTPException(status_code=409, detail="another release of this title is downloading: take this one instead of it")
        roots = await asyncio.to_thread(direct.default_roots, kind)
        # In the place of a file: into its folder, on its drive, under its folder's name.
        named = []
        for target in await asyncio.to_thread(direct.targets):
            root = Path(target["root"])
            if old and root in old[0].parents and target["language"] == "German":
                roots["German"] = target["root"]
                parts = old[0].relative_to(root).parts
                if len(parts) > 1:
                    dated = re.match(r"^(.*?)\s*\(((?:19|20)\d\d)\)\s*$", parts[0])
                    named = [title]
                    title, year = (dated.group(1), int(dated.group(2))) if dated else (parts[0], year)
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
        if match.get("german_title"):
            named.append(str(match["german_title"]))
        for other in dict.fromkeys(name for name in named if name != title):
            args.extend(["--also-named", other])
        for path in old:
            args.extend(["--replace-path", str(path)])
        if old:
            args.append("--keep-old")
        given_up = [other["job_id"] for other in others if await torrent_ties.give_up(other["job_id"])]
        await asyncio.to_thread(mas_releases.put_back, given_up)
        name = f"{title} ({year})" if year else title
        job = await asyncio.to_thread(
            webjobs.enqueue, kind="movie" if kind == "movie" else "show", title=f"{name} · {'Replace' if old else 'German release'} · {row['title']}", args=args,
        )
        await asyncio.to_thread(mas_releases.mark_queued, ident, job.get("id"))
        return job

    return {}

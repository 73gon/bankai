"""Routes: Torrents: any release Prowlarr finds, downloaded as it is.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        DirectDownloadRequest,
        asyncio,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]

    @app.get("/api/direct/search")
    async def direct_search(
        q: str = Query(..., min_length=1),
        kind: str = Query("movie"),
        quality: str = Query("all"),
        title_filters: str | None = Query(None),
        exclude_filters: str | None = Query(None),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        from bankai.web import direct

        if kind not in direct.CATEGORIES:
            raise HTTPException(status_code=422, detail="kind must be movie or show")
        try:
            return await direct.search(
                q.strip(),
                kind=kind,
                quality=quality,
                title_filters=title_filters,
                exclude_filters=exclude_filters,
                min_seeders=min_seeders,
            )
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/direct/targets")
    def direct_targets() -> dict:
        from bankai.web import direct

        return {"targets": direct.targets()}

    @app.post("/api/direct/magnet")
    def direct_magnet(req: dict) -> dict:
        """A magnet link (or a dropped .torrent's magnet) as a release to download like a search's."""
        from bankai.web import direct

        try:
            return direct.from_magnet(str(req.get("magnet") or ""))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/direct/download")
    async def direct_download(req: DirectDownloadRequest) -> dict:
        from bankai.web import direct

        row = direct.found(req.id)
        if row is None:
            raise HTTPException(status_code=409, detail="that release is no longer known: search again")
        if req.kind not in direct.CATEGORIES:
            raise HTTPException(status_code=422, detail="kind must be movie or show")
        title = req.title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="a title is needed to name the folder")
        if req.year is not None and not 1900 <= req.year <= 2100:
            raise HTTPException(status_code=422, detail="the year is out of range")
        args = ["direct-download", "--release-title", row["title"], "--kind", req.kind, "--title", title]
        if req.root == "by-language":
            from bankai.web import mas_follow

            shown = mas_follow.get(req.follow) if req.follow else None
            roots = (shown or {}).get("roots") or await asyncio.to_thread(direct.default_roots, req.kind)
            try:
                for language in ("German", "English"):
                    if not roots.get(language):
                        raise ValueError(f"there is no folder for {language}")
                    await asyncio.to_thread(direct.target, roots[language], req.kind)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            args += ["--root-german", roots["German"], "--root-english", roots["English"]]
            label = "by language"
        else:
            try:
                target = await asyncio.to_thread(direct.target, req.root, req.kind)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            args += ["--root", target["root"]]
            label = target["label"]
        for option, value in (
            ("--download-url", row.get("download_url")),
            ("--magnet-uri", row.get("magnet_uri")),
            ("--info-hash", row.get("info_hash")),
            ("--info-url", row.get("info_url")),
            ("--year", req.year),
            ("--season", req.season),
            ("--follow", req.follow),
            ("--episodes", ",".join(req.episodes or [])),
        ):
            if value:
                args.extend([option, str(value)])
        for other in req.names:
            if other.strip() and other.strip() != title:
                args.extend(["--also-named", other.strip()])
        name = f"{title} ({req.year})" if req.year else title
        return await asyncio.to_thread(
            webjobs.enqueue,
            kind="movie" if req.kind == "movie" else "show",
            title=f"{name} · {label} · {row['title']}",
            args=args,
        )

    return {}

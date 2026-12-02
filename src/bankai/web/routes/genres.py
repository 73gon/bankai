"""Routes: bankai's curated genres (web.genres, web.genre_sync).

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        Any,
        Callable,
        Request,
        asyncio,
        re,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    def _state_files(*names: str) -> Callable[[], tuple]:
        """A snapshot's inputs: these files of the state directory, by size and time."""
        from bankai.cli import bgjobs

        return snapshots_mod.file_stamps(lambda: [bgjobs.jobs_root().parent / name for name in names])

    async def _genres_payload() -> dict:
        from bankai.web import genre_sync

        return await genre_sync.plan()

    # Jellyfin's catalogue took a quarter of a second to two and a half every time the
    # tab was opened: kept built, again when a rule or a pick changes, else every 5 min.
    snaps.add(
        "genres", _genres_payload,
        inputs=_state_files("genre_rules.json", "genre_overrides.json", "genre_sources.json", "genre_state.json"),
        tags={"genres"}, min_interval=30.0, max_age=300.0,
    )

    @app.get("/api/genres", response_model=None)
    async def genres_overview(request: Request, language: str | None = Query(None, pattern="^(en|de)$"), fresh: bool = False):
        """The vocabulary with its counts, every title's genres now and as curated (a dry run:
        nothing is written), the raw genres no rule maps, and what each rule catches."""
        import httpx

        from bankai.web import genre_sync

        try:
            if language is None and not fresh:
                return snapshots_mod.response(await snaps["genres"].get(), request)
            return await genre_sync.plan(fresh=fresh, language=language)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Jellyfin could not be asked: {exc}") from exc

    @app.put("/api/genres/rules")
    async def genres_rules(req: dict) -> dict:
        """The rules: ``language``, ``vocabulary`` (in priority order), ``genres``, ``tags``,
        ``libraries`` and ``yields`` mappings."""
        from bankai.web import genres

        try:
            return await asyncio.to_thread(genres.save_rules, req)
        except genres.RulesError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/genres/titles/{key:path}")
    async def genres_title(key: str) -> dict:
        """One title's genres now and as curated, with its hand choices."""
        from bankai.web import genre_sync

        plan = await genre_sync.plan()
        row = next((row for row in plan["titles"] if row["key"] == key), None)
        if row is None:
            raise HTTPException(status_code=404, detail="no such title")
        return {**row, "vocabulary": plan["vocabulary"]}

    @app.put("/api/genres/titles/{key:path}")
    async def genres_title_choices(key: str, req: dict) -> dict:
        """One title's hand choices: ``add`` and ``remove``, lists of genre ids; both empty forgets them."""
        from bankai.web import genres

        add, remove = req.get("add") or [], req.get("remove") or []
        if not isinstance(add, list) or not isinstance(remove, list):
            raise HTTPException(status_code=422, detail="add and remove are lists of genre ids")
        if not re.fullmatch(r"(anime:\d+|tmdb:(movie|tv):\d+|tvdb:tv:\d+|imdb:tt\d+)", key):
            raise HTTPException(status_code=422, detail="not a title key")
        try:
            return await asyncio.to_thread(genres.save_override, key, [str(g) for g in add], [str(g) for g in remove])
        except genres.RulesError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/genres/apply")
    async def genres_apply(req: dict) -> dict:
        """Write the curated genres to Jellyfin: ``keys`` (a trial, those titles only), or
        ``movies`` / ``anime`` true to switch writing on for the whole library -- movies and
        series then a pass at a time, anime through their tvshow.nfo as the layout writes it."""
        from bankai.web import anime_layout, genre_sync

        keys = req.get("keys")
        result: dict[str, Any] = {}
        if isinstance(keys, list) and keys:
            anime = {int(key.split(":")[1]) for key in keys if str(key).startswith("anime:")}
            others = {str(key) for key in keys if not str(key).startswith("anime:")}
            if anime:
                on = genre_sync.switches()
                genre_sync.switch(anime_cids=sorted(set(on["anime_cids"]) | anime))
                result["anime"] = await anime_layout.relayout(anime, label="genres")
            if others:
                result["movies"] = await genre_sync.apply(keys=others, limit=None)
            return result
        if req.get("movies"):
            genre_sync.switch(movies=True)
            result["movies"] = await genre_sync.apply(limit=None)
        if req.get("anime"):
            genre_sync.switch(anime=True)
            # The maintenance pass lays out every collection whose tvshow.nfo changes.
            result["anime"] = "on"
        return result or {"idle": "nothing asked"}

    @app.post("/api/genres/undo")
    async def genres_undo(req: dict) -> dict:
        """Put titles' genres back as they were before bankai wrote them: ``keys``; ``movies`` /
        ``anime`` false switches writing off first."""
        from bankai.web import genre_sync

        if req.get("movies") is False:
            genre_sync.switch(movies=False)
        if req.get("anime") is False:
            genre_sync.switch(anime=False, anime_cids=[])
        done = 0
        for key in req.get("keys") or []:
            done += await genre_sync.undo(str(key))
        return {"undone": done, "write": genre_sync.switches()}

    return {"_state_files": _state_files}

"""Routes: Audio and subtitle tracks taken out of the libraries' videos.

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
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    _state_files = ctx["_state_files"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    async def _tracks_payload() -> dict:
        from bankai.web import track_cleanup

        return await asyncio.to_thread(track_cleanup.overview)

    # A fifth of a second every time: kept built, rebuilt as the inventory, the rules or the
    # results change (and every few seconds, for the file being cleaned).
    snaps.add(
        "tracks", _tracks_payload,
        inputs=_state_files("track_inventory.json", "track_rules.json", "track_cleanup.json", "track_removals.json"),
        tags={"tracks"}, min_interval=3.0, max_age=10.0,
    )

    @app.get("/api/tracks", response_model=None)
    async def tracks_overview(request: Request):
        """Each library's languages, the ones switched off, what that changes and what was done."""
        return snapshots_mod.response(await snaps["tracks"].get(), request)

    # Ahead of /api/tracks/{scope}: it took "language" for a library ("no such library").
    # Languages written in the background: held so they are not collected half way.
    language_tasks: set[asyncio.Task] = set()

    @app.get("/api/tracks/language")
    def tracks_language_progress() -> dict:
        """A language being written into many files in the background: {done, total}, or {}."""
        from bankai.web import track_cleanup

        return dict(track_cleanup.progress_language)

    @app.post("/api/tracks/language")
    async def tracks_set_language(req: dict) -> dict:
        """Write a language into tracks that name none: ``tracks`` [{path, kind, position}], ``language``."""
        from bankai.web import track_cleanup

        tracks = list(req.get("tracks") or [])
        language = str(req.get("language") or "")
        if track_cleanup.language(language) == "und":
            raise HTTPException(status_code=422, detail="pick a language (a code such as ger, eng, jpn)")
        if len({str(item.get("path")) for item in tracks}) > 25:
            # Many files (Naruto Shippuden's 500): written in the background, the page not kept waiting.
            if track_cleanup.progress_language:
                raise HTTPException(status_code=409, detail="a language is being written already; wait for it")
            track_cleanup.progress_language.update(done=0, total=len({str(item.get("path")) for item in tracks}))
            task = asyncio.create_task(asyncio.to_thread(track_cleanup.set_language, tracks, language))
            language_tasks.add(task)
            task.add_done_callback(language_tasks.discard)
            return {"background": True, "files": track_cleanup.progress_language["total"], "language": track_cleanup.language(language)}
        try:
            return await asyncio.to_thread(track_cleanup.set_language, tracks, language)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/api/track-names")
    async def track_names_status() -> dict:
        """Tracks named in their own language: today's renames and removals queued, and what is left."""
        from bankai.web import track_names

        return await asyncio.to_thread(track_names.status)

    @app.post("/api/tracks/remove")
    async def tracks_remove(req: dict) -> dict:
        """Take tracks out of their files: ``tracks`` [{path, kind, position}], queued for the cleanup."""
        from bankai.web import track_cleanup

        try:
            return await asyncio.to_thread(track_cleanup.remove_tracks, list(req.get("tracks") or []))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc


    @app.get("/api/browser-audio")
    async def browser_audio_overview() -> dict:
        """Dolby and DTS made AAC: per library what it would do, whether it is on, what was done."""
        from bankai.web import browser_audio

        return await asyncio.to_thread(browser_audio.overview)

    @app.get("/api/browser-audio/files")
    async def browser_audio_files(scope: str | None = Query(None), limit: int = Query(100, ge=1, le=2000)) -> dict:
        """The files it would write anew, track by track: replaced, added beside, kept."""
        from bankai.web import browser_audio, track_cleanup

        if scope is not None and scope not in track_cleanup.SCOPES:
            raise HTTPException(status_code=404, detail="no such library")
        return {"files": await asyncio.to_thread(browser_audio.files, scope, limit)}

    @app.post("/api/browser-audio/try")
    async def browser_audio_try(req: dict) -> dict:
        """Do these files next, even while it is off: ``paths``."""
        from bankai.web import browser_audio

        paths = req.get("paths")
        if not isinstance(paths, list) or not paths:
            raise HTTPException(status_code=422, detail="paths is a list of files")
        return await asyncio.to_thread(browser_audio.try_files, [str(path) for path in paths])

    @app.post("/api/browser-audio")
    async def browser_audio_switch(req: dict) -> dict:
        """Switch the whole-library run on or off: ``enabled``."""
        from bankai.web import browser_audio

        if not isinstance(req.get("enabled"), bool):
            raise HTTPException(status_code=422, detail="enabled is true or false")
        return {"enabled": await asyncio.to_thread(browser_audio.set_enabled, req["enabled"])}

    @app.post("/api/tracks/{scope}")
    async def tracks_rules(scope: str, req: dict) -> dict:
        """A library's rules: ``enabled``, and the ``audio`` and ``subtitles`` languages to take out."""
        from bankai.web import track_cleanup

        if scope not in track_cleanup.SCOPES:
            raise HTTPException(status_code=404, detail="no such library")
        changes: dict[str, Any] = {}
        if "enabled" in req:
            changes["enabled"] = bool(req["enabled"])
        for kind in track_cleanup.KINDS:
            if kind in req:
                codes = req[kind]
                if not isinstance(codes, list) or not all(isinstance(code, str) for code in codes):
                    raise HTTPException(status_code=422, detail=f"{kind} is a list of language codes")
                changes[kind] = codes
        rule = await asyncio.to_thread(lambda: track_cleanup.set_rules(scope, **changes))
        preview = await asyncio.to_thread(track_cleanup.preview, scope)
        return {"rules": rule, "preview": preview}

    @app.get("/api/tracks/{scope}/unknown")
    async def tracks_unknown(scope: str, kind: str, title: str | None = None, language: str = "und") -> dict:
        """Tracks in one language (``und``, the default: naming none): the titles that have them, or
        one title's files and tracks."""
        from bankai.web import track_cleanup

        if scope not in track_cleanup.SCOPES or kind not in track_cleanup.KINDS:
            raise HTTPException(status_code=404, detail="no such library or kind")
        code = language.strip().casefold() or "und"
        if title is None:
            return {"titles": await asyncio.to_thread(track_cleanup.unknown_titles, scope, kind, code)}
        return {"files": await asyncio.to_thread(track_cleanup.unknown_tracks, scope, kind, title, code)}

    return {}

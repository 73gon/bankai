"""Routes: Health.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


import asyncio
from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        __version__,
        discover_mod,
        get_settings,
        media_mod,
    )

    @app.get("/api/health")
    def health() -> dict:
        s = get_settings()
        return {
            "status": "ok",
            "version": __version__,
            "library": str(s.output.directory),
            "ffprobe": media_mod.ffprobe_bin() is not None,
            "ffmpeg": media_mod.ffmpeg_bin() is not None,
            "mkvmerge": media_mod.mkvmerge_bin() is not None,
            "tmdb_configured": discover_mod.is_configured(),
        }

    @app.get("/api/prowlarr/health")
    async def prowlarr_health(fresh: bool = False) -> dict:
        """Each Prowlarr indexer over the last day: searches, failures, finds, backoff, and what to do."""
        from bankai.web import prowlarr_health as health_mod

        return await health_mod.report(fresh=fresh)

    @app.get("/api/library/fingerprints")
    async def library_fingerprints() -> dict:
        """The same picture held twice or more in the libraries, files found moved, and how far the sweep is."""
        from bankai.web import fingerprints

        def gather() -> dict:
            data = fingerprints.load()
            return {
                "duplicates": fingerprints.duplicates(),
                "moved": fingerprints.moved(),
                "known": sum(1 for row in data["files"].values() if row.get("frames")),
                "unreadable": sum(1 for row in data["files"].values() if row.get("failed")),
            }

        return await asyncio.to_thread(gather)

    @app.get("/api/library/doctor")
    async def library_doctor() -> dict:
        """Every known problem of the libraries, per show or film, worst first (web.library_doctor)."""
        from bankai.web import fingerprints, library_doctor, track_cleanup

        snaps = ctx["snaps"]
        anime, mas = await asyncio.gather(snaps["anime_library"].get(), snaps["mas_library"].get())

        def build() -> dict:
            roots = {scope: track_cleanup.roots(scope) for scope in ("anime", "shows", "movies")}
            return library_doctor.report(
                (anime.value or {}).get("shows") or [], mas.value or {}, track_cleanup.load_inventory(),
                fingerprints.duplicates(), roots,
            )

        return await asyncio.to_thread(build)

    return {}

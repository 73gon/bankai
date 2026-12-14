"""Routes: Health.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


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

    return {}

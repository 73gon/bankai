"""Routes: Health.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


import asyncio
from typing import Any

from fastapi import Request

from bankai.cli import bgjobs


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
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

    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    async def _doctor_payload() -> dict:
        from bankai.web import fingerprints, library_doctor, track_cleanup

        anime, mas = await asyncio.gather(snaps["anime_library"].get(), snaps["mas_library"].get())

        def build() -> dict:
            roots = {scope: track_cleanup.roots(scope) for scope in ("anime", "shows", "movies")}
            return library_doctor.report(
                (anime.value or {}).get("shows") or [], mas.value or {}, track_cleanup.load_inventory(),
                fingerprints.duplicates(), roots,
            )

        return await asyncio.to_thread(build)

    # Finding the pictures held twice compares millions of pairs: 50 s a visit before it was kept (Dec 2026).
    snaps.add(
        "library_doctor", _doctor_payload,
        inputs=snapshots_mod.file_stamps(
            lambda: [bgjobs.jobs_root().parent / name for name in ("fingerprints.json", "track_inventory.json", "anime_verify.json")]
        ),
        tags={"anime", "mas", "tracks"}, min_interval=60.0, max_age=600.0,
    )

    @app.get("/api/debug/profile")
    async def debug_profile(seconds: float = 30.0) -> dict:
        """Where bankai-web's CPU goes, looked at for ``seconds`` (web.stack_sample)."""
        from bankai.web import stack_sample

        return await asyncio.to_thread(stack_sample.sample, min(max(seconds, 1.0), 300.0))

    @app.get("/api/library/doctor", response_model=None)
    async def library_doctor(request: Request):
        """Every known problem of the libraries, per show or film, worst first (web.library_doctor)."""
        return snapshots_mod.response(await snaps["library_doctor"].get(), request)

    return {}

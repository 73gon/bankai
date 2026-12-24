"""Routes: the archive of every download (web/archive.py): its page, downloads out of it, its backup."""

import time
from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from fastapi import Request
    from fastapi.responses import Response

    from bankai.cli import bgjobs
    from bankai.web.app import asyncio
    HTTPException = ctx["HTTPException"]

    snaps, snapshots_mod = ctx["snaps"], ctx["snapshots_mod"]

    async def _payload() -> dict:
        from bankai.web import archive

        return await asyncio.to_thread(archive.view)

    snaps.add(
        "archive", _payload,
        inputs=snapshots_mod.file_stamps(
            lambda: [bgjobs.jobs_root().parent / name for name in ("archive.db", "archive.db-wal", "library.db")]
        ),
        tags={"archive"}, min_interval=20.0, max_age=600.0,
    )

    @app.get("/api/archive", response_model=None)
    async def archive_view(request: Request):
        """Every title downloaded, each with its torrents newest first."""
        return snapshots_mod.response(await snaps["archive"].get(), request)

    @app.get("/api/archive/{ident}/alternatives")
    async def archive_alternatives(ident: int) -> dict:
        """The other releases known of an entry's title."""
        from bankai.web import archive

        return {"releases": await asyncio.to_thread(archive.alternatives, ident)}

    async def _fetch(row: dict | None, confirmed: bool) -> dict:
        from bankai.web import archive_fetch, mas_download

        if row is None:
            raise HTTPException(status_code=404, detail="that torrent is not in the archive")
        try:
            return await archive_fetch.fetch(row, confirmed=confirmed)
        except mas_download.Conflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/api/archive/{ident}/download")
    async def archive_download(ident: int, confirmed: bool = False) -> dict:
        """Download an entry again; what the library has of it is replaced (a film's or show's old file kept a week)."""
        from bankai.web import archive

        return await _fetch(await asyncio.to_thread(archive.entry, ident), confirmed)

    @app.post("/api/archive/alternative/{info_hash}/download")
    async def archive_alternative_download(info_hash: str, confirmed: bool = False) -> dict:
        from bankai.web import archive

        return await _fetch(await asyncio.to_thread(archive.alternative, info_hash), confirmed)

    @app.post("/api/archive/check")
    async def archive_check(req: dict) -> dict:
        """Ask now whether these entries are still seeded."""
        from bankai.web import archive

        ids = [int(ident) for ident in req.get("ids") or []][:60]
        if not ids:
            raise HTTPException(status_code=422, detail="ids are required")
        try:
            return await archive.check(only=ids)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"the swarms could not be asked: {exc}") from exc

    @app.get("/api/archive/lost")
    async def archive_lost() -> dict:
        """What was downloaded once and is not in the library now, for Rebuild."""
        from bankai.web import archive_fetch

        rows = await asyncio.to_thread(archive_fetch.lost)
        return {"entries": [{key: row[key] for key in ("id", "key", "kind", "release", "size", "seeds_state")} for row in rows]}

    @app.get("/api/archive/backup")
    async def archive_backup_file() -> Response:
        """The archive as a zip to keep somewhere else."""
        from bankai.web import archive

        data = await asyncio.to_thread(archive.export)
        name = f"bankai-archive-{time.strftime('%Y-%m-%d')}.zip"
        return Response(data, media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="{name}"'})

    @app.post("/api/archive/backup")
    async def archive_backup_now() -> dict:
        """Save the backup to the drives now."""
        from bankai.web import archive

        return await asyncio.to_thread(lambda: archive.backup(force=True))

    @app.post("/api/archive/restore")
    async def archive_restore(request: Request) -> dict:
        """Take a backup's zip (the request's body) in."""
        from bankai.web import archive

        data = await request.body()
        if len(data) > 1024**3:
            raise HTTPException(status_code=413, detail="that file is too large for a backup")
        try:
            return await asyncio.to_thread(archive.restore, data)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    return {}

"""Routes: qBittorrent's torrents.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        Request,
        log,
        re,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    @app.get("/api/qbittorrent/torrents", response_model=None)
    async def qbittorrent_torrents(request: Request):
        """Every torrent visible to the configured qBittorrent user, at most ~2 s old."""
        try:
            snapshot = await snaps["qbittorrent"].get()
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail="qBittorrent could not be reached. Check its connection settings.",
            ) from exc
        return snapshots_mod.response(snapshot, request)

    async def _qbittorrent_payload() -> dict:
        from bankai.torrent import swarm
        from bankai.web import qbit_listing

        try:
            torrents = await qbit_listing.torrents(max_age=0.0 if snaps["qbittorrent"].behind else qbit_listing.KEEP_SECONDS)
        except Exception as exc:
            log.warning("qBittorrent listing failed: %r", exc)
            raise
        return {
            "items": [
                {
                    "hash": torrent.hash,
                    "name": torrent.name,
                    "state": torrent.state,
                    "progress": torrent.progress,
                    "size_bytes": torrent.size_bytes,
                    "seeds": torrent.seeds,
                    "peers": torrent.peers,
                    "seeds_total": torrent.seeds_total,
                    "peers_total": torrent.peers_total,
                    "dlspeed": torrent.dlspeed,
                    "upspeed": torrent.upspeed,
                    "eta": torrent.eta,
                    "added_on": torrent.added_on,
                    "swarm": swarm.of_torrent(torrent),
                }
                for torrent in torrents
            ]
        }

    snaps.add(
        "qbittorrent",
        _qbittorrent_payload,
        tags={"qbit"},
        min_interval=1.0,
        max_age=3.0,
        # A last list older than this is not passed off as current.
        max_stale=15.0,
    )

    def _qbittorrent_hash(raw: str) -> str:
        torrent_hash = raw.strip().casefold()
        if not re.fullmatch(r"[0-9a-f]{40,64}", torrent_hash):
            raise HTTPException(status_code=422, detail="invalid torrent hash")
        return torrent_hash

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/start")
    async def qbittorrent_start(torrent_hash: str) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.resume(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent start failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not start the torrent."
            ) from exc
        return {"ok": True, "hash": normalized_hash, "action": "start"}

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/retry")
    async def qbittorrent_retry(torrent_hash: str) -> dict:
        """An errored torrent run again: its pieces checked on disk (a file gone or cut short is found
        missing and fetched again), then started. qBittorrent leaves an errored torrent stopped until then."""
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.recheck(normalized_hash)
                await client.resume(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent retry failed for %s: %s", normalized_hash, exc)
            raise HTTPException(status_code=502, detail="qBittorrent could not run the torrent again.") from exc
        return {"ok": True, "hash": normalized_hash, "action": "retry"}

    @app.post("/api/qbittorrent/torrents/{torrent_hash}/stop")
    async def qbittorrent_stop(torrent_hash: str) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                await client.pause(normalized_hash)
        except Exception as exc:
            log.warning("qBittorrent stop failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not stop the torrent."
            ) from exc
        return {"ok": True, "hash": normalized_hash, "action": "stop"}

    @app.delete("/api/qbittorrent/torrents/{torrent_hash}")
    async def qbittorrent_remove(
        torrent_hash: str,
        delete_files: bool = Query(False),
    ) -> dict:
        from bankai.torrent.qbittorrent import QBittorrentClient

        normalized_hash = _qbittorrent_hash(torrent_hash)
        try:
            async with QBittorrentClient() as client:
                # Asked for by hand: removed even while a private tracker's seeding is not done.
                await client.remove(normalized_hash, delete_files=delete_files, force=True)
        except Exception as exc:
            log.warning("qBittorrent remove failed for %s: %s", normalized_hash, exc)
            raise HTTPException(
                status_code=502, detail="qBittorrent could not remove the torrent."
            ) from exc
        return {
            "ok": True,
            "hash": normalized_hash,
            "action": "remove",
            "delete_files": delete_files,
        }

    return {}

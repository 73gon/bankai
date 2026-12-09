import asyncio

import httpx

from bankai.torrent import qbittorrent

V1 = "e9035dd77eef7b2ab62342c1995182b4c8e050ed"
ID = "d6fb7d348e7623505b1207d0b1d499857693e701"


def test_a_hybrid_torrent_is_seen_by_its_v1_hash_and_acted_on_by_its_id(monkeypatch):
    """Blue Box (Dec 2026): qBittorrent lists a hybrid by its v2 hash; its job looked for the v1 one."""
    seen: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/auth/login"):
            return httpx.Response(200, text="Ok.")
        if request.url.path.endswith("/torrents/info"):
            return httpx.Response(200, json=[{
                "hash": ID, "infohash_v1": V1, "infohash_v2": ID + "41e13316dca80ff465f0ed20",
                "name": "[Nanju] Blue Box S01", "state": "forcedUP", "progress": 1,
            }])
        seen.append((request.url.path, dict(request.url.params) | dict(httpx.QueryParams(request.content.decode()))))
        return httpx.Response(200, json=[])

    async def run():
        client = qbittorrent.QBittorrentClient()
        client._client = httpx.AsyncClient(base_url="http://q", transport=httpx.MockTransport(handler))
        try:
            status = await client.get(V1)
            await client.files(V1)
            await client.resume(V1)
            return status
        finally:
            await client.aclose()

    status = asyncio.run(run())
    assert status is not None and status.hash == V1
    assert seen[0] == ("/api/v2/torrents/files", {"hash": ID})
    assert seen[1][1]["hashes"] == ID

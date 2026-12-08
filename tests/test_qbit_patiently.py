import asyncio

import httpx

from bankai.torrent import qbittorrent


def test_patiently_waits_out_a_qbittorrent_that_does_not_answer(monkeypatch):
    """Blue Box's job failed on one 30 s timeout adding its torrent while qBittorrent was busy (Dec 2026)."""
    slept: list[float] = []

    async def no_sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr(qbittorrent.asyncio, "sleep", no_sleep)
    calls = {"n": 0}

    async def add():
        calls["n"] += 1
        if calls["n"] < 4:
            raise httpx.ReadTimeout("")
        return True

    async def run():
        client = qbittorrent.QBittorrentClient()
        try:
            return await client.patiently(add, "add")
        finally:
            await client.aclose()

    assert asyncio.run(run()) is True
    assert calls["n"] == 4 and len(slept) == 3


def test_patiently_does_not_wait_out_a_refusal(monkeypatch):
    request = httpx.Request("POST", "http://q/api/v2/torrents/add")

    async def add():
        raise httpx.HTTPStatusError("bad", request=request, response=httpx.Response(400, request=request))

    async def run():
        client = qbittorrent.QBittorrentClient()
        try:
            await client.patiently(add)
        finally:
            await client.aclose()

    try:
        asyncio.run(run())
    except httpx.HTTPStatusError:
        pass
    else:
        raise AssertionError("a 400 is not waited out")

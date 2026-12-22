"""Whether a release's seeds are really there (torrent/swarm.py), and the probe's reading of peers."""

import asyncio
import struct
import time

import pytest

from bankai.torrent import swarm, swarm_probe

HASH = "a" * 40
H = 3600.0


def _check(hours_ago, seeds=0, listed=0, whole=0.0):
    return {"at": time.time() - hours_ago * H, "seeds": seeds, "listed": listed, "whole": whole, "reached": seeds, "peers": 3}


@pytest.mark.parametrize(("checks", "state"), [
    ([], "unchecked"),
    ([_check(1, seeds=1)], "alive"),
    ([_check(1, whole=1.0)], "alive"),  # no seed, but its peers hold all of it between them
    ([_check(1)], "unsure"),  # once is not enough
    ([_check(3), _check(1)], "unsure"),  # nor twice within the same evening
    ([_check(9), _check(1)], "dead"),
    ([_check(20, seeds=2), _check(9), _check(1)], "alive"),  # seen yesterday
    ([_check(200, seeds=2), _check(9), _check(1)], "dead"),
    ([_check(9, listed=2), _check(1, listed=2)], "unsure"),  # a tracker counts some: more patience
    ([_check(60, listed=2), _check(40, listed=1), _check(20), _check(1, listed=1)], "dead"),
    ([_check(60, listed=20), _check(40, listed=20), _check(20, listed=20), _check(1, listed=20)], "unsure"),
])
def test_state(checks, state):
    assert swarm._state(checks, time.time()) == state


def _alive_vpn(monkeypatch):
    monkeypatch.setattr(swarm, "available", lambda: True)


def test_check_keeps_what_the_swarm_said(monkeypatch):
    _alive_vpn(monkeypatch)
    asked = []

    async def probe(torrents, *, seconds):
        asked.extend(torrents)
        return [{"hash": one["hash"], "seeds": 2, "reached": 3, "peers": 9, "whole": 1.0, "trackers": 6, "dht": 20, "listed_seeds": 12}
                for one in torrents]

    monkeypatch.setattr(swarm, "_probe", probe)
    row = {"id": "x", "seeders": 1, "magnet_uri": f"magnet:?xt=urn:btih:{HASH}&tr=udp%3A%2F%2Ft.example%3A1%2Fannounce"}
    assert asyncio.run(swarm.check([row])) == {"checked": 1, "alive": 1, "silent": 0}
    assert asked == [{"hash": HASH, "trackers": ["udp://t.example:1/announce"]}]
    shown = swarm.dress({"seeders": 1}, row)
    assert shown["seeders"] == 12 and shown["swarm"]["state"] == "alive"
    assert swarm.due([row]) == []


def test_no_answer_from_the_trackers_says_nothing(monkeypatch):
    """The VPN down: every torrent would look dead."""
    _alive_vpn(monkeypatch)

    async def probe(torrents, *, seconds):
        return [{"hash": HASH, "seeds": 0, "reached": 0, "peers": 0, "whole": 0, "trackers": 0, "dht": 0, "listed_seeds": None}]

    monkeypatch.setattr(swarm, "_probe", probe)
    row = {"id": "x", "info_hash": HASH}
    asyncio.run(swarm.check([row]))
    assert swarm.verdict(row) == {"state": "unchecked"}


def test_private_torrents_are_never_asked_for(monkeypatch):
    _alive_vpn(monkeypatch)

    async def probe(torrents, *, seconds):
        raise AssertionError("asked")

    monkeypatch.setattr(swarm, "_probe", probe)
    rows = [{"id": "a", "source": "animez", "info_hash": HASH}, {"id": "b", "info_hash": HASH, "download_url": "https://avistaz.to/download/1"}]
    assert swarm.due(rows) == []
    assert asyncio.run(swarm.check(rows))["checked"] == 0


def test_never_over_the_home_connection():
    assert not swarm.available()
    with pytest.raises(RuntimeError):
        asyncio.run(swarm.check([{"id": "x", "info_hash": HASH}]))


def test_bencode_and_bitfields():
    message = {b"a": {b"id": b"x" * 20}, b"q": b"ping", b"n": [1, b"two"]}
    assert swarm_probe.bdecode(swarm_probe.bencode(message)) == message
    assert swarm_probe.complete(b"\xff\xff\xf0") and swarm_probe.complete(b"\xff")
    assert not swarm_probe.complete(b"\xff\xfe\xf0") and not swarm_probe.complete(b"\xff\x00") and not swarm_probe.complete(b"")


@pytest.mark.parametrize(("message", "found"), [(b"\x0e", "seed"), (b"\x05\xff\xc0", "seed"), (b"\x05\xf0\x00", b"\xf0\x00"), (b"\x0f", b"")])
def test_a_peer_says_what_it_holds(message, found):
    wanted = bytes.fromhex(HASH)

    async def main():
        async def serve(reader, writer):
            await reader.readexactly(68)
            writer.write(b"\x13BitTorrent protocol" + bytes(8) + wanted + b"-XX0000-abcdefghijkl" + struct.pack(">I", len(message)) + message)
            await writer.drain()
            await reader.read()
            writer.close()

        server = await asyncio.start_server(serve, "127.0.0.1", 0)
        got = await swarm_probe.peer(server.sockets[0].getsockname(), wanted)
        await asyncio.sleep(0.05)
        server.close()
        return got

    assert asyncio.run(main()) == found


def _torrent(char, progress=0.1, **more):
    from bankai.torrent.qbittorrent import TorrentStatus

    return TorrentStatus(char * 40, char, "stalledDL", progress, "", "", 1, more.pop("dlspeed", 0), 0, **more)


def test_downloads_are_asked_for_unless_a_seed_is_connected_or_private(monkeypatch):
    from bankai.web import qbit_listing

    async def torrents(max_age=0):
        return [_torrent("a"), _torrent("b", seeds=2, dlspeed=9), _torrent("c", progress=1.0), _torrent("d", private=True)]

    monkeypatch.setattr(qbit_listing, "torrents", torrents)
    rows = asyncio.run(swarm.downloads())
    assert [row["id"][0] for row in rows] == ["a", "d"]  # b: data is coming in
    assert [row["id"][0] for row in swarm.due(rows)] == ["a"]


def test_a_connected_seed_goes_before_what_the_checks_said():
    assert swarm.of_torrent(_torrent("a", seeds=3, dlspeed=9))["state"] == "alive"
    assert swarm.of_torrent(_torrent("a", seeds=3)) is None  # counted, sending nothing
    assert swarm.of_torrent(_torrent("a")) is None  # never asked
    assert swarm.of_torrent(_torrent("a", progress=1.0, seeds=3)) is None

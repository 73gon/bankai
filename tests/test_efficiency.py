"""What bankai-web once did over and over: TLS setups, torrent listings, picture comparisons, log lines."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from bankai import net
from bankai.processor import anime
from bankai.web import fingerprints, memory, qbit_listing


def test_clients_share_one_tls_setup(monkeypatch) -> None:
    asked = []
    monkeypatch.setattr(net.httpx, "Client", lambda **options: asked.append(options["verify"]))
    net.client(timeout=3)
    net.client()
    assert asked[0] is asked[1] is net.tls()


def _client(rows, calls):
    class Client:
        def __init__(self, **_options) -> None: ...

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc) -> None: ...

        async def list_torrents(self):
            calls.append(1)
            await asyncio.sleep(0)
            if isinstance(rows, Exception):
                raise rows
            return rows

    return Client


async def test_pages_asking_together_share_one_listing(monkeypatch) -> None:
    calls: list = []
    qbit_listing.forget()
    monkeypatch.setattr("bankai.torrent.qbittorrent.QBittorrentClient", _client(["a"], calls))
    assert await asyncio.gather(*(qbit_listing.torrents() for _ in range(5))) == [["a"]] * 5
    assert len(calls) == 1
    await qbit_listing.torrents(max_age=0.0)  # something was changed: asked anew
    assert len(calls) == 2
    qbit_listing.forget()


async def test_a_silent_qbittorrent_is_left_alone_for_a_moment(monkeypatch) -> None:
    calls: list = []
    qbit_listing.forget()
    monkeypatch.setattr("bankai.torrent.qbittorrent.QBittorrentClient", _client(TimeoutError("busy"), calls))
    for _ in range(3):
        with pytest.raises(TimeoutError):
            await qbit_listing.torrents()
    assert len(calls) == 1
    qbit_listing.forget()


def _print(duration: float, frames: list[str]) -> dict:
    return {"duration": duration, "frames": frames, "size": 10}


def test_copies_are_found_across_whole_seconds() -> None:
    """10.9 s and 12.1 s are 1.2 s apart, but two whole seconds: such copies were missed."""
    telling = "a5" * (fingerprints.BITS // 8)
    other = "5a" * (fingerprints.BITS // 8)
    prints = {"a": _print(10.9, [telling] * 8), "b": _print(12.1, [telling] * 8), "c": _print(12.0, [other] * 8),
              "d": _print(14.0, [telling] * 8)}
    assert fingerprints._groups(prints) == [["a", "b"]]


def test_grouping_agrees_with_same() -> None:
    import itertools
    import random

    chance = random.Random(3)
    bases = [f"{chance.getrandbits(fingerprints.BITS):0{fingerprints.BITS // 4}x}" for _ in range(4)]
    flat = "0" * (fingerprints.BITS // 4)

    def near(frame: str, bits: int) -> str:
        value = int(frame, 16)
        for _ in range(bits):
            value ^= 1 << chance.randrange(fingerprints.BITS)
        return f"{value:0{fingerprints.BITS // 4}x}"

    prints = {f"f{n}": _print(20 + chance.random() * 4, [flat if chance.random() < 0.2 else near(bases[n % 4], chance.choice([0, 8, 25]))
                                                        for _ in range(8)]) for n in range(60)}
    linked = {frozenset((a, b)) for a, b in itertools.combinations(prints, 2) if fingerprints.same(prints[a], prints[b])}
    of = {path: n for n, members in enumerate(fingerprints._groups(prints)) for path in members}
    assert linked and all(of[a] == of[b] for a, b in map(tuple, linked))
    assert set(of) == set().union(*linked)


def test_a_stalled_download_stops_writing_the_same_line(monkeypatch) -> None:
    clock, lines = [1000.0], []
    monkeypatch.setattr(anime.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(anime.log, "info", lambda *args: lines.append(args))
    monkeypatch.setattr(anime, "_told", {})
    for _ in range(200):  # ten minutes of polls, nothing coming in
        anime._progress(SimpleNamespace(hash="h", progress=0.0, dlspeed=0, eta=8640000))
        clock[0] += 3
    assert len(lines) == 1
    anime._progress(SimpleNamespace(hash="h", progress=0.02, dlspeed=5, eta=10))
    assert len(lines) == 2


def test_trimming_never_fails() -> None:
    before, after = memory.trim()
    assert (before is None) == (after is None)


def test_the_profile_names_what_runs() -> None:
    import threading

    from bankai.web import stack_sample

    stop = threading.Event()

    def spin() -> None:
        while not stop.is_set():
            sum(range(2000))

    thread = threading.Thread(target=spin)
    thread.start()
    try:
        found = stack_sample.sample(0.3)
    finally:
        stop.set()
        thread.join()
    assert any(row["function"].endswith(":spin") for row in found["running"])

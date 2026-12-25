"""Who is watching (web/players.py): ZonTV and Jellyfin asked; no answer is not "nobody"."""

from __future__ import annotations

import asyncio
from datetime import datetime
from types import SimpleNamespace

import httpx
import pytest

from bankai.web import jellyfin, players

FILM = [{"UserName": "a", "NowPlayingItem": {"Name": "Film", "Path": "G:\\media\\movies\\x.mkv"}, "PlayState": {"IsPaused": True}}]


@pytest.fixture
def servers(monkeypatch):
    """What each answers: a list, a status or an error; absent is not set up."""
    answers: dict = {}
    clock = SimpleNamespace(now=datetime(2026, 12, 25, 20, 0).timestamp())
    asked: list[httpx.Request] = []

    def client(name: str):
        def answer(request: httpx.Request) -> httpx.Response:
            asked.append(request)
            what = answers[name]
            if isinstance(what, Exception):
                raise what
            return httpx.Response(what) if isinstance(what, int) else httpx.Response(200, json=what)

        return lambda: httpx.AsyncClient(transport=httpx.MockTransport(answer), base_url="https://x")

    def settings():
        there = "zontv" in answers
        return SimpleNamespace(zontv=SimpleNamespace(url="https://x" if there else "", program_key="k" * 32 if there else ""))

    monkeypatch.setattr(players, "get_settings", settings)
    monkeypatch.setattr(players, "_zontv", client("zontv"))
    monkeypatch.setattr(jellyfin, "_client", client("jellyfin"))
    monkeypatch.setattr(jellyfin, "configured", lambda: "jellyfin" in answers)
    monkeypatch.setattr(players, "_silent", {})
    monkeypatch.setattr(players, "time", SimpleNamespace(time=lambda: clock.now))
    return SimpleNamespace(answers=answers, clock=clock, asked=asked)


def _watching() -> bool:
    return asyncio.run(players.watching())


def test_neither_set_up_is_nobody(servers) -> None:
    assert _watching() is False and servers.asked == []


@pytest.mark.parametrize(("zontv", "jelly", "expected"), [
    ([], [], False), (FILM, [], True), ([], FILM, True), ([{"UserName": "idle"}], [], False),
])
def test_somebody_in_either_counts(servers, zontv, jelly, expected) -> None:
    servers.answers.update(zontv=zontv, jellyfin=jelly)
    assert _watching() is expected


@pytest.mark.parametrize("answer", [401, 404, 429, 500, 302, {"error": "x"}, ["x"], httpx.ConnectError("off"), httpx.ReadTimeout("slow")])
def test_no_answer_is_somebody_maybe(servers, answer) -> None:
    servers.answers.update(zontv=answer, jellyfin=[])
    assert _watching() is True
    assert asyncio.run(players.playing()) == ([], ["ZonTV"])


def test_after_hours_of_silence_the_night_is_free(servers) -> None:
    servers.answers.update(zontv=500, jellyfin=[])
    assert _watching() is True  # 20:00
    servers.clock.now = datetime(2026, 12, 26, 2, 30).timestamp()
    assert _watching() is True  # silent long enough, not yet night
    servers.clock.now = datetime(2026, 12, 26, 3, 30).timestamp()
    assert _watching() is False
    servers.answers["jellyfin"] = FILM  # the other one knows somebody
    assert _watching() is True
    servers.answers["jellyfin"] = []
    servers.clock.now = datetime(2026, 12, 26, 6, 0).timestamp()
    assert _watching() is True


def test_an_answer_starts_the_silence_anew(servers) -> None:
    servers.answers.update(zontv=500)
    assert _watching() is True
    servers.answers["zontv"] = []
    servers.clock.now = datetime(2026, 12, 26, 3, 0).timestamp()
    assert _watching() is False
    servers.answers["zontv"] = 500
    servers.clock.now += 1800
    assert _watching() is True


def test_the_key_goes_in_the_header_only(monkeypatch) -> None:
    from bankai.config import ZontvSettings

    settings = ZontvSettings(url="https://tv.example/", program_key="secret" * 6)
    monkeypatch.setattr(players, "get_settings", lambda: SimpleNamespace(zontv=settings))
    client = players._zontv()
    assert client.headers["X-Emby-Token"] == "secret" * 6 and "secret" not in str(client.base_url)
    assert "secret" not in repr(settings)
    asyncio.run(client.aclose())

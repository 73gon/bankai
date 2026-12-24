"""German audio looked for whoever uploaded it: names with a list of languages, and descriptions."""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest

from bankai.web import german_sweep, uploaders

OLD = int(time.time()) - 3 * 86400


@pytest.fixture(autouse=True)
def _quick(monkeypatch, tmp_path):
    monkeypatch.setattr(german_sweep, "_path", lambda: tmp_path / "sweep.json")
    monkeypatch.setattr(german_sweep, "SPACING", 0)
    monkeypatch.setattr(german_sweep, "DESCRIBE_SPACING", 0)
    monkeypatch.setattr(uploaders, "SPACING", 0)


def _listed(ident: int, name: str, *, added: int = OLD, category: int = 211) -> dict:
    return {"id": str(ident), "name": name, "info_hash": f"{ident:040x}", "category": str(category),
            "size": "4000000000", "seeders": "50", "leechers": "2", "added": str(added)}


def _sweep(rows: list[dict], descriptions: dict[str, dict | int], asked: list[str]) -> dict:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host != "apibay.org":
            return httpx.Response(404)
        if request.url.path != "/t.php":
            return httpx.Response(200, json=rows)
        ident = request.url.params["id"]
        asked.append(ident)
        answer = descriptions[ident]
        return httpx.Response(answer) if isinstance(answer, int) else httpx.Response(200, json=answer)

    async def go() -> dict:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await german_sweep.run(client, searches_count=1)

    return asyncio.run(go())


def test_names_and_descriptions_with_german_are_found() -> None:
    asked: list[str] = []
    rows = [
        _listed(1, "Whalefall.2026.2160p.WEB-DL.MULTi.LAT.FRE.GER.ITA.H265-BTM"),
        _listed(2, "Resident.Evil.2026.2160p.UHD.BluRay.REMUX.MULTi.H265-BTM"),
        _listed(3, "Film.2026.2160p.MULTi-X"),
        _listed(4, "Film.2026.1080p.HDTS.MULTi-X"),
        _listed(5, "Film.2026.720p.MULTi-X"),
    ]
    texts = {"2": {"id": 2, "descr": "AUDIO LIST ENG LATINO FRENCH GERMAN ITALIAN\n\nSUB LIST\nEnglish"},
             "3": {"id": 3, "descr": "Audio: English, French\nSubtitles: German"}}
    result = _sweep(rows, texts, asked)
    # The name says it for 1; a cinema recording (4) and 720p (5) are not looked at.
    assert sorted(asked) == ["2", "3"] and result["german"] == 1
    assert {(row.title.split(".")[0], row.german_by) for row in german_sweep.german_candidates()} == {
        ("Whalefall", "name"), ("Resident", "description")}
    # Each description is read once.
    asked.clear()
    _sweep(rows, texts, asked)
    assert asked == []


def test_a_torrent_the_site_does_not_know_yet_is_asked_again() -> None:
    asked: list[str] = []
    fresh = [_listed(1, "Film.2026.2160p.MULTi-X", added=int(time.time()) - 3600)]
    _sweep(fresh, {}, asked)
    assert asked == [], "its description is not there in its first hours"
    rows = [_listed(2, "Other.2026.2160p.MULTi-X")]
    _sweep(rows, {"2": {"id": 0, "descr": "Torrent does not exsist."}}, asked)
    assert asked == ["2"]
    data = german_sweep.load()
    assert "title" in data["items"]["tpb:2"], "no description is not the answer that it has no German"
    data["items"]["tpb:2"]["ask_at"] = 0
    german_sweep._save(data)
    assert _sweep(rows, {"2": {"id": 2, "descr": "Audio: English, German"}}, asked)["german"] == 1


def test_a_name_s_html_entities_are_read() -> None:
    _sweep([_listed(1, "R&auml;uberh&auml;nde.2021.1080p.GERMAN.WebRip-X", category=207)], {}, [])
    assert [row.title for row in german_sweep.german_candidates()] == ["Räuberhände.2021.1080p.GERMAN.WebRip-X"]


def test_a_429_is_waited_out() -> None:
    asked: list[str] = []
    rows = [_listed(1, "Film.2026.2160p.MULTi-X"), _listed(2, "Other.2026.2160p.MULTi-X")]
    _sweep(rows, {"1": 429, "2": 429}, asked)
    assert len(asked) == 1 and german_sweep.load()["blocked_until"] > time.time()
    _sweep(rows, {}, asked)
    assert len(asked) == 1


def test_mediainfo_s_audio_decides_over_loose_words() -> None:
    full = "German dub coming soon\n\nAudio #1\nLanguage : English\n\nAudio #2\nLanguage : French\n\nText #1\nLanguage : German\n"
    assert german_sweep.says_german(full) == (False, ["English", "French"])


def test_the_review_takes_what_the_sweep_found(monkeypatch) -> None:
    from bankai.web import avistaz, mas_releases

    class Prowlarr:
        async def search(self, query, categories=None):
            return []

        async def aclose(self):
            pass

    async def match(kind, title, year):
        return {"tmdb_id": 1, "name": title, "year": year, "poster_url": None, "german_title": None}

    _sweep([_listed(2, "Resident.Evil.2026.2160p.UHD.BluRay.REMUX.MULTi.H265-BTM")],
           {"2": {"id": 2, "descr": "AUDIO LIST ENG GERMAN"}}, [])
    monkeypatch.setattr("bankai.torrent.prowlarr.ProwlarrClient", Prowlarr)
    monkeypatch.setattr(avistaz, "configured", lambda site: False)
    monkeypatch.setattr(mas_releases, "_match", match)
    monkeypatch.setattr(mas_releases, "_held", lambda kind, match, season: {"german": False})
    monkeypatch.setattr(mas_releases, "_is_anime", lambda title: False)
    assert asyncio.run(mas_releases.discover())["added"] == 1
    asyncio.run(mas_releases.discover())
    assert mas_releases.review_count() == 1

"""Movies & Shows review: German-dubbed releases found on the indexers, kept for a word."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from bankai.web import mas_releases


@pytest.mark.parametrize(
    ("title", "guessed", "german"),
    [
        ("High Five 2025 German DL 1080p BluRay x264-LizardSquad", "High Five", True),
        ("Steve.2025.2160p.NF.WEB-DL.DV.HDR.ENG.LATINO.GERMAN.ITALIAN", "Steve", True),
        ("Die Schleim Tagebuecher S01 German DL DTS 1080p", "Die Schleim Tagebuecher", True),
        # The title's own word, not a language: the year comes after it.
        ("The Good German (2006) 720p BRRip x264 -YTS", "The Good", False),
        ("When Paris Was German (2020) 720p WEBRip-WORLD", "When Paris Was", False),
        ("Inception.2010.German.Subbed.1080p.WEB", "Inception", False),
    ],
)
def test_german_audio_is_read_from_the_release_s_tags_not_its_title(title, guessed, german) -> None:
    assert mas_releases._german_in_tail(title, guessed) is german


def _candidate(title: str, info_hash: str, seeders: int = 9):
    return SimpleNamespace(
        title=title, info_hash=info_hash, download_url="http://x/1.torrent", magnet_uri=None, indexer="Knaben",
        size_bytes=8 * 1024**3, seeders=seeders, leechers=0, publish_date=None, info_url="http://x/view/1",
    )


def test_a_pass_keeps_german_releases_for_review_and_unmatched_ones_apart(monkeypatch) -> None:
    found = [
        _candidate("Valiant One 2025 German DL 1080p BluRay x264-LizardSquad", "a" * 40),
        _candidate("Valiant One 2025 German DL 720p BluRay x264-LizardSquad", "b" * 40),  # below 1080p
        _candidate("Nobody Knows This 2024 German DL 1080p WEB H264-GRP", "c" * 40),
        _candidate("Some Film 2024 1080p BluRay x264-GRP", "d" * 40),  # no German
        _candidate("Valiant One 2025 German DL 2160p WEB H265-GRP", "e" * 40, seeders=0),  # cannot download
    ]

    class Prowlarr:
        async def search(self, query, categories=None):
            return found if categories and 2000 in categories else []

        async def aclose(self):
            pass

    async def match(kind, title, year):
        return {"tmdb_id": 7, "name": "Valiant One", "year": 2025, "poster_url": None, "german_title": None} if title == "Valiant One" else None

    monkeypatch.setattr("bankai.torrent.prowlarr.ProwlarrClient", Prowlarr)
    monkeypatch.setattr(mas_releases, "_match", match)
    monkeypatch.setattr(mas_releases, "_is_anime", lambda title: False)

    result = asyncio.run(mas_releases.discover())
    review = mas_releases.review()

    assert result["added"] == 2
    [card] = review["titles"]
    assert card["name"] == "Valiant One" and len(card["releases"]) == 1
    assert [row["title"] for row in review["unmatched"]] == ["Nobody Knows This 2024 German DL 1080p WEB H264-GRP"]
    assert mas_releases.review_count() == 2

    # Linked by hand, the unmatched one joins its title; removed, a release is not offered again.
    mas_releases.link(["c" * 40], "movie", {"tmdb_id": 8, "name": "Nobody Knows This", "year": 2024, "poster_url": None})
    review = mas_releases.review()
    assert {card["name"] for card in review["titles"]} == {"Valiant One", "Nobody Knows This"}
    assert review["unmatched"] == []
    mas_releases.discard(["a" * 40])
    asyncio.run(mas_releases.discover())
    assert mas_releases.load()["releases"]["a" * 40]["status"] == "discarded"
    assert [card["name"] for card in mas_releases.review()["titles"]] == ["Nobody Knows This"]
    assert mas_releases.review_count() == 1


def _library(monkeypatch, rows: dict) -> None:
    from bankai.web import mas_owned

    monkeypatch.setattr(mas_owned, "library", lambda: rows)


def _file(path="/m/Film/Film.mkv", *, gb=1.2, quality="1080p", codec="h264", hdr=None, german=True, season=None, episodes=(), seconds=7200):
    return {"path": path, "root": "/m", "size": int(gb * 1e9), "duration": seconds, "codec": codec, "quality": quality, "hdr": hdr,
            "german": german, "languages": ["ger"] if german else ["eng"], "season": season, "episodes": list(episodes)}


def _waiting(**rows: str) -> None:
    """Releases waiting: id -> name, all of film 7."""
    mas_releases._write({"releases": {ident: {
        "id": ident, "title": title, "size_bytes": 20 * 10**9, "status": "review", "kind": "movie", "key": "k", "seeders": 5,
        "guess": {"title": "Film", "year": 2020}} for ident, title in rows.items()},
        "matches": {"k": {"tmdb_id": 7, "name": "Film", "year": 2020, "german_title": None}}})


def test_a_film_the_library_has_is_offered_with_how_it_compares(monkeypatch) -> None:
    _waiting(uhd="Film 2020 German DL 2160p UHD BluRay x265-GRP")
    _library(monkeypatch, {("movie", 7): [_file()]})
    [card] = mas_releases.review()["titles"]
    [release] = card["releases"]
    assert card["place"] == "upgrade" and card["owned"]["quality"] == "1080p"
    assert release["compare"]["verdict"] == "better" and release["compare"]["replace"]
    assert "replaces" not in release["compare"]
    assert mas_releases.upgrades() == {"movie:7": {"releases": 1, "title": release["title"]}}
    # As good a copy there already: shown, not counted as news.
    _library(monkeypatch, {("movie", 7): [_file(gb=19, quality="2160p", codec="hevc")]})
    assert mas_releases.review()["titles"][0]["place"] == "owned"
    assert mas_releases.review_count() == 0 and mas_releases.upgrades() == {}


@pytest.mark.parametrize(
    ("title", "gb", "held", "verdict", "place"),
    [
        ("Film 2020 German DL 1080p BluRay x264", 9, _file(), "better", "upgrade"),
        ("Film 2020 German DL 1080p BluRay x265", 1.0, _file(), "same", "owned"),
        ("Film 2020 German DL 1080p BluRay x264", 9, _file(gb=24, quality="2160p", codec="hevc", hdr="DV"), "worse", "owned"),
        # A 1080p picture made larger is no 2160p one.
        ("Film 2020 2160p Ai-Upscaled HDR HEVC MULTI", 9, _file(gb=15), "same", "owned"),
        ("Film.2020.2160p.WEB-DL.HDR.GER.H265", 14, _file(gb=14, quality="2160p", codec="hevc"), "better", "upgrade"),
        # No German there yet: worth it whatever the picture.
        ("Film 2020 German DL 1080p BluRay x264", 9, _file(gb=9, german=False), "same", "upgrade"),
    ],
)
def test_a_release_against_the_file_there(title, gb, held, verdict, place) -> None:
    from bankai.web import mas_owned

    found = mas_owned.compare("movie", {}, {"title": title, "size_bytes": gb * 1e9}, [held])
    assert (found["verdict"], found["place"], found["replaces"]) == (verdict, place, [held["path"]])


def test_a_show_is_compared_season_by_season_and_episode_by_episode() -> None:
    from bankai.web import mas_owned

    match = {"seasons": {"1": 3, "2": 3}}
    held = [_file(f"/s/S01E0{n}.mkv", gb=1, season=1, episodes=[n], seconds=3000) for n in (1, 2, 3)]
    held.append(_file("/s/S02E01.mkv", gb=1, season=2, episodes=[1], seconds=3000))

    def compare(title, gb):
        guess = mas_releases_guess(title)
        return mas_owned.compare("show", match, {"title": title, "size_bytes": gb * 1e9, "guess": guess}, held)

    whole = compare("Show S01 German DL 1080p x264", 3)
    assert (whole["verdict"], whole["place"], whole["missing"], len(whole["replaces"])) == ("same", "owned", 0, 3)
    part = compare("Show S02 German DL 1080p x264", 3)
    assert (part["place"], part["missing"], part["replaces"]) == ("upgrade", 2, ["/s/S02E01.mkv"])
    assert compare("Show S02E02 German DL 1080p x264", 1)["place"] == "new"
    # Several seasons in one: owned, but nothing it could be put in the place of.
    pack = compare("Show S01-S02 German DL 1080p x264", 9)
    assert (pack["place"], pack["replaces"]) == ("upgrade", [])


def mas_releases_guess(title: str) -> dict:
    from bankai.web import direct

    return direct.guess(title)


def test_a_titles_releases_come_best_first_and_a_dead_one_last(monkeypatch) -> None:
    from bankai.torrent import swarm

    _waiting(dead="Film 2020 German DL 2160p DEAD", hd="Film 2020 German DL 1080p LIVE", uhd="Film 2020 German DL 2160p LIVE")
    _library(monkeypatch, {})
    monkeypatch.setattr(swarm, "verdict", lambda row: {"state": "dead" if "DEAD" in row["title"] else "unchecked"})
    [card] = mas_releases.review()["titles"]
    assert [release["id"] for release in card["releases"]] == ["uhd", "hd", "dead"]
    assert card["place"] == "new" and mas_releases.review_count() == 1


def test_a_title_being_downloaded_says_so_and_a_download_taken_back_waits_again(monkeypatch) -> None:
    _waiting(one="Film 2020 German DL 1080p ONE", two="Film 2020 German DL 1080p TWO")
    _library(monkeypatch, {})
    mas_releases.mark_queued("one", "job1")
    monkeypatch.setattr(mas_releases, "_job_state", lambda job_id: "running" if job_id == "job1" else None)
    [card] = mas_releases.review()["titles"]
    assert [row["title"] for row in card["downloading"]] == ["Film 2020 German DL 1080p ONE"]
    assert [release["id"] for release in card["releases"]] == ["two"]
    # The other one is passed over while this one is on its way.
    assert card["releases"][0]["compare"]["place"] == "alternative"
    assert mas_releases.downloading("two") == [{"id": "one", "job_id": "job1"}]
    assert mas_releases.put_back(["job1", ""]) == 1
    [card] = mas_releases.review()["titles"]
    assert len(card["releases"]) == 2 and card["downloading"] == []


def test_a_release_listed_under_a_new_link_each_search_is_kept_once(monkeypatch) -> None:
    # LimeTorrents gives no info hash and a new token in its link every search: one film was offered 24 times.
    links = iter(range(100))

    class Prowlarr:
        async def search(self, query, categories=None):
            if not (categories and 2000 in categories):
                return []
            listing = _candidate("Hell Is Where the Home Is 2018 German DL 1080p BluRay x264 LizardSquad", None)
            listing.download_url = f"http://127.0.0.1:9696/1/download?link={next(links)}"
            return [listing]

        async def aclose(self):
            pass

    monkeypatch.setattr("bankai.torrent.prowlarr.ProwlarrClient", Prowlarr)
    monkeypatch.setattr(mas_releases, "_match", lambda kind, title, year: asyncio.sleep(0, None))
    monkeypatch.setattr(mas_releases, "_is_anime", lambda title: False)

    asyncio.run(mas_releases.discover())
    asyncio.run(mas_releases.discover())
    assert len(mas_releases.load()["releases"]) == 1


def test_rows_of_one_release_kept_before_are_folded_into_one() -> None:
    row = {"title": "Film 2018 German DL 1080p", "size_bytes": 5, "status": "review", "seeders": 2, "info_hash": None}
    folded = mas_releases._fold({"x": {**row, "id": "x"}, "y": {**row, "id": "y", "status": "discarded", "seeders": 4}})
    [(ident, kept)] = folded.items()
    assert kept["status"] == "discarded" and kept["seeders"] == 4 and kept["id"] == ident


def test_web_dl_is_no_german_dl() -> None:
    from bankai.processor.pipeline import german_audio_named

    assert not german_audio_named("[ToonsHub] Nukitashi The Animation S01E06 1080p AMZN WEB-DL DDP2.0 (German Sub)")
    assert german_audio_named("Title 2019 German DL Subbed 1080p WEB-DL")


def test_below_1080p_or_no_resolution_is_not_offered():
    assert mas_releases.sharp("Film 2020 German DL 1080p BluRay x264")
    assert mas_releases.sharp("Film 2020 German DL 2160p UHD")
    assert not mas_releases.sharp("Film 2020 German DL 720p WEB x264")
    assert not mas_releases.sharp("Billions S07E07 German DL XviD-AFG")


def test_an_anime_show_is_left_to_the_anime_library_but_an_anime_film_is_offered(monkeypatch):
    def candidate(title, info_hash, categories):
        return _candidate(title, info_hash) if categories and (2000 in categories) == title.startswith("Akira") else None

    names = ["Cowboy Bebop S01 German Dubbed DL AC3 1080p BluRay x264-GRP", "Akira 1988 German DL 1080p BluRay x264-GRP",
             "Bibi And Tina S01 GERMAN 1080p AMZN WEBRip x264-NTb"]

    class Prowlarr:
        async def search(self, query, categories=None):
            return [c for at, name in enumerate(names) if (c := candidate(name, str(at) * 40, categories))]

        async def aclose(self):
            pass

    async def match(kind, title, year):
        ids = {"Cowboy Bebop": 30991, "Akira": 149, "Bibi And Tina": 61205}
        return {"tmdb_id": ids[title], "name": title, "year": year, "poster_url": None, "german_title": None}

    async def facts(tmdb_id):
        return {"seasons": {"1": 26}, "anime": tmdb_id == 30991}

    monkeypatch.setattr("bankai.torrent.prowlarr.ProwlarrClient", Prowlarr)
    monkeypatch.setattr(mas_releases, "_match", match)
    monkeypatch.setattr(mas_releases, "_show_facts", facts)
    monkeypatch.setattr(mas_releases, "_is_anime", lambda title: False)

    asyncio.run(mas_releases.discover())
    assert {card["name"] for card in mas_releases.review()["titles"]} == {"Akira", "Bibi And Tina"}
    assert mas_releases.review_count() == 2


def test_anime_is_animation_from_japan():
    assert mas_releases.anime_show({"genres": [{"id": 16}], "original_language": "ja", "origin_country": ["JP"]})
    assert not mas_releases.anime_show({"genres": [{"id": 16}], "original_language": "en", "origin_country": ["US"]})
    assert not mas_releases.anime_show({"genres": [{"id": 18}], "original_language": "ja", "origin_country": ["JP"]})


def test_a_removed_release_stays_removed_from_another_indexer(monkeypatch) -> None:
    """Piaffe: The Pirate Bay's copy removed, 1337x's (another size, no info hash) stayed in the review."""
    from bankai.web import mas_releases

    rows = {
        "tpb": {"id": "tpb", "title": "Piaffe 2022 1080p German WEB-DL HEVC x265 5.1 BONE", "size_bytes": 1012924416,
                "status": "review", "kind": "movie", "key": "movie|piaffe|2022"},
        "x": {"id": "x", "title": "Piaffe 2022 1080p German WEB-DL HEVC x265 5.1 BONE", "size_bytes": 1012950630,
              "status": "review", "kind": "movie", "key": "movie|piaffe|2022"},
    }
    mas_releases._write({"releases": rows, "matches": {}})
    # One release however its size is given: one row, and removing it removes it.
    (ident,) = mas_releases.load()["releases"]
    assert mas_releases.discard([ident]) == 1
    assert {row["status"] for row in mas_releases.load()["releases"].values()} == {"discarded"}
    assert mas_releases.review_count() == 0


def test_a_release_found_again_at_another_size_is_one_row(monkeypatch) -> None:
    """Cold Hell: 1337x gives the size anew on every search, and each pass added the release again (22 times)."""
    from bankai.web import mas_releases

    name = "Cold.Hell.2017.GERMAN.1080p.BluRay.x265-LKF"
    rows = {f"r{n}": {"id": f"r{n}", "title": name, "size_bytes": size, "status": "review", "kind": "movie",
                      "found_at": 100 + n, "seeders": n}
            for n, size in enumerate((1660004859, 1658931118, 1657857376))}
    rows["lime"] = {"id": "lime", "title": "Cold Hell 2017 GERMAN 1080p BluRay x265 LKF", "size_bytes": 1599875317,
                    "status": "review", "kind": "movie", "found_at": 50}
    mas_releases._write({"releases": rows, "matches": {}})
    (row,) = mas_releases.load()["releases"].values()
    assert row["found_at"] == 50 and row["seeders"] == 2


def test_the_others_of_a_group_are_alternatives_until_something_newer_is_found(monkeypatch) -> None:
    _waiting(one="Film 2020 German DL 2160p ONE", two="Film 2020 German DL 2160p TWO", three="Film 2020 German DL 2160p THREE")
    mas_releases._set(["one", "two"], found_at=100.0)
    mas_releases.mark_queued("one", "job1")
    mas_releases._set(["one"], queued_at=200.0)
    mas_releases._set(["three"], found_at=300.0)
    _library(monkeypatch, {("movie", 7): [_file()]})
    monkeypatch.setattr(mas_releases, "_job_state", lambda job_id: None)

    def places() -> dict[str, str]:
        [card] = mas_releases.review()["titles"]
        return {release["id"]: release["compare"]["place"] for release in card["releases"]}

    assert places() == {"two": "alternative", "three": "upgrade"}
    mas_releases._set(["three"], found_at=150.0)
    assert mas_releases.review_count() == 0 and mas_releases.upgrades() == {}
    # The download failed: all of them are news again.
    monkeypatch.setattr(mas_releases, "_job_state", lambda job_id: "failed")
    assert set(places().values()) == {"upgrade"}
    # The film was deleted since: nothing was chosen.
    monkeypatch.setattr(mas_releases, "_job_state", lambda job_id: None)
    _library(monkeypatch, {})
    assert set(places().values()) == {"new"}

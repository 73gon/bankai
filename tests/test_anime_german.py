"""German-dubbed anime for review: what counts as German audio, what a release would bring, the pass."""

from __future__ import annotations

import asyncio

import pytest

from bankai.web import anime_german as german


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("Frieren S01 GerDub 1080p", True),
        ("Show (German Dub) [1080p]", True),
        ("One Piece German DL 1080p", True),
        ("[Group] Show - 05 [GerSub]", False),
        ("Show S01 German Subbed", False),
    ],
)
def test_a_name_says_german_audio(title: str, expected: bool) -> None:
    assert german.named_german(title) is expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Audio: Japanese, German\nSubtitles: English", True),
        ("Audio #2: German / AAC / 2 ch", True),                  # MediaInfo, short form
        ("Audio\nFormat : AAC\nLanguage : German", True),          # MediaInfo, full form
        ("Sprachen: Deutsch, Japanisch\nUntertitel: Deutsch", True),
        ("Dual-Audio (Japanese + German)", True),
        ("German Dub, Japanese audio", True),
        ("Audio: Japanese | Subtitles: German", False),            # German subtitles alone
        ("Languages: Japanese audio, German subtitles", False),
        ("Text #1\nLanguage                                 : German", False),  # a subtitle track
        ("Audio: Deutsch UT", False),
        ("German Subs only", False),
        ("", False),
    ],
)
def test_a_description_says_german_audio(text: str, expected: bool) -> None:
    assert german.german_in_description(text) is expected


@pytest.fixture()
def counts(monkeypatch: pytest.MonkeyPatch):
    """Episode counts by AniList entry; Re:Zero's second season as AniList has it: two entries."""
    from bankai.metadata import anilist

    known_counts = {1: 12, 2: 24, 3: 5, 108632: 13, 119661: 12}
    monkeypatch.setattr(anilist, "episode_count", lambda aid: known_counts.get(int(aid)))
    monkeypatch.setattr(german, "season_parts", lambda aid: [108632, 119661] if int(aid) == 108632 else [int(aid)])
    return known_counts


def test_the_episodes_a_release_holds(counts) -> None:
    assert german.covered("[X] Show - 05 (1080p)", 1, 5) == [(1, 5)]
    assert german.covered("[X] Show - 01-12 (1080p) 2023", 1, None) == [(1, n) for n in range(1, 13)]
    assert german.covered("Show S01 1080p", 2, None) == [(2, n) for n in range(1, 25)]
    assert german.covered("Show 1080p", 99, None) is None
    # A first season's pack has no episode (the shared matcher; tests/test_anime.py).
    assert german.covered("[uba] A Couple of Cuckoos - S01 [BD Remux 1080p AVC FLAC]", 2, None) == [(2, n) for n in range(1, 25)]


def test_a_season_pack_runs_on_through_the_season_s_parts(counts) -> None:
    """Re:ZERO S02: 25 episodes over AniList's "Season 2" (13) and "Season 2 Part 2" (12)."""
    season = german.covered("Re.ZERO.Starting.Life.in.Another.World.S02.MULTi.1080p.CR.WEB.x264-TenmaLand", 108632, None)
    assert season == [(108632, n) for n in range(1, 14)] + [(119661, n) for n in range(1, 13)]
    # A range of it picks from the whole run; a name naming the part keeps to its entry.
    assert german.covered("[X] Re Zero S2 - 14 ~ 25 [1080p]", 108632, None) == [(119661, n) for n in range(1, 13)]
    assert german.covered("[X] Re Zero Season 2 Part 1 [BD 1080p]", 108632, None) == [(108632, n) for n in range(1, 14)]


def test_a_release_replaces_episodes_without_german_and_adds_the_missing(counts) -> None:
    held = {3: {
        1: {"paths": ["/a/1.mkv"], "german": False},
        2: {"paths": ["/a/2.mkv"], "german": True},
        3: {"paths": ["/a/3.mkv"], "german": None},  # tracks not read yet: left alone
    }}
    plan = german._plan({"title": "Show S01 GerDub", "episode": None}, held, 3)
    assert plan == {"episodes": [1, 5], "replaces": [(3, 1)], "adds": [(3, 4), (3, 5)], "german_already": [(3, 2)],
                    "batch": True, "seasons": None}


@pytest.fixture()
def known(monkeypatch: pytest.MonkeyPatch):
    from bankai.metadata import anilist
    from bankai.web import erai

    facts = {1: ("Frieren", 28, "TV"), 2: ("Owned Dubbed", 12, "TV"), 3: ("Half Dubbed", 12, "TV")}
    monkeypatch.setattr(anilist, "episode_count", lambda aid: facts[int(aid)][1])
    monkeypatch.setattr(anilist, "name", lambda aid: facts[int(aid)][0])
    monkeypatch.setattr(anilist, "media", lambda aid: {})
    monkeypatch.setattr(anilist, "cover", lambda aid: None)
    monkeypatch.setattr(anilist, "kind", lambda aid: facts[int(aid)][2])
    monkeypatch.setattr(anilist, "year", lambda aid: 2023)
    monkeypatch.setattr(erai, "_load_policies", lambda: {})
    library = {
        2: {n: {"paths": [f"/b/{n}.mkv"], "german": True} for n in range(1, 13)},
        3: {n: {"paths": [f"/c/{n}.mkv"], "german": n <= 6} for n in range(1, 13)},
    }
    monkeypatch.setattr(german, "library_german", lambda aids: {aid: library.get(aid, {}) for aid in aids})
    return library


def _release(ident: str, title: str, aid: int | None, episode: int | None = None, status: str = "review") -> dict:
    return {
        "id": ident, "source": "nekobt", "title": title, "size_bytes": 1, "seeders": 5, "leechers": 0,
        "anilist_id": aid, "episode": episode, "status": status, "found_at": 1.0, "german_by": "listed",
    }


def test_the_review_shows_what_brings_german(known) -> None:
    german._write({"releases": {
        "a": _release("a", "Frieren S01 GerDub", 1),                    # not in the library
        "b": _release("b", "Owned Dubbed S01 German Dub", 2),           # every episode German already
        "c": _release("c", "Half Dubbed S01 German Dub", 3),            # six without German
        "d": _release("d", "Who Knows German Dub", None),               # unmatched
        "e": _release("e", "Frieren S01 German DL", 1, status="discarded"),
    }})
    out = german.review()
    cards = {card["anilist_id"]: card for card in out["titles"]}
    assert set(cards) == {1, 3}
    assert cards[1]["state"] == "missing" and cards[1]["releases"][0]["adds"] == [(1, n) for n in range(1, 29)]
    assert cards[3]["state"] == "no_german" and cards[3]["owned_german"] == 6
    assert cards[3]["releases"][0]["replaces"] == [(3, n) for n in range(7, 13)]
    assert [release["id"] for release in out["unmatched"]] == ["d"]
    assert german.review_count() == 3


def test_a_blacklisted_anime_is_shown_tagged(known, monkeypatch: pytest.MonkeyPatch) -> None:
    from bankai.web import erai

    monkeypatch.setattr(erai, "_load_policies", lambda: {"anilist:1": {"mode": "blacklisted"}})
    german._write({"releases": {"a": _release("a", "Frieren S01 GerDub", 1)}})
    (card,) = german.review()["titles"]
    assert card["anilist_id"] == 1 and card["blacklisted"] is True


def test_a_link_by_hand_holds_for_names_like_it(known) -> None:
    german._write({"releases": {
        "a": _release("a", "[X] Mystery Show - 01 [GerDub]", None),
        "b": _release("b", "[Y] Mystery Show - 02 [GerDub]", None),
    }})
    assert german.link(["a"], 1) == 1
    releases = german.load()["releases"]
    assert releases["a"]["anilist_id"] == 1 and releases["b"]["anilist_id"] == 1
    assert german.load()["links"][german.name_key("[X] Mystery Show - 01 [GerDub]")] == 1


def test_the_pass_keeps_german_releases_and_reads_descriptions(known, monkeypatch: pytest.MonkeyPatch) -> None:
    from bankai.web import anime

    async def nekobt(data, found, unsure):
        german._keep(found, german._row("nekobt", title="Frieren S01 1080p", size_bytes=9, seeders=4,
                                        info_hash="a" * 40, audio_langs=["ja", "de"], german_by="listed"))
        unsure.append(german._row("nyaa", title="[G] Owned Dubbed - 03 [GerSub]", size_bytes=8, seeders=3,
                                  info_url="https://nyaa.si/view/1", german_by=None))
        unsure.append(german._row("nyaa", title="[G] Half Dubbed - 09 [GerSub]", size_bytes=7, seeders=3,
                                  info_url="https://nyaa.si/view/2", german_by=None))

    async def nothing(*_args):
        return None

    descriptions = {"https://nyaa.si/view/1": "Audio: Japanese\nSubtitles: German",
                    "https://nyaa.si/view/2": "Audio: Japanese, German"}

    async def description(row):
        return descriptions[row["info_url"]]

    async def matches(titles):
        ids = {"Frieren": 1, "Owned": 2, "Half": 3}
        return [{"anilist_id": next(v for k, v in ids.items() if k in title), "episode": None} for title in titles]

    monkeypatch.setattr(german, "_nekobt", nekobt)
    monkeypatch.setattr(german, "_animez", nothing)
    monkeypatch.setattr(german, "_prowlarr", nothing)
    monkeypatch.setattr(german, "_nyaa", nothing)
    monkeypatch.setattr(german, "_nyaa_multi", nothing)
    monkeypatch.setattr(german, "_swept", nothing)
    monkeypatch.setattr(german, "DESCRIPTION_SPACING", 0)
    monkeypatch.setattr(german, "_anirena", nothing)
    monkeypatch.setattr(german, "_description", description)
    monkeypatch.setattr(anime, "anilist_matches", matches)

    result = asyncio.run(german.discover())
    assert result["found"] == 2 and result["descriptions"] == 2
    releases = german.load()["releases"]
    assert {row["title"]: row["german_by"] for row in releases.values()} == {
        "Frieren S01 1080p": "listed", "[G] Half Dubbed - 09 [GerSub]": "description",
    }
    # Read once: the next pass asks no description again.
    monkeypatch.setattr(german, "_description", lambda row: pytest.fail("read twice"))
    assert asyncio.run(german.discover())["descriptions"] == 0


def test_a_removed_release_stays_removed_however_listed(known) -> None:
    german._write({"releases": {
        "a": _release("a", "Frieren S01 GerDub 1080p", 1),
        "b": {**_release("b", "Frieren.S01.GerDub.1080p", 1), "size_bytes": 2},  # another indexer's copy
    }})
    assert german.discard(["a"]) == 1
    assert german.review()["titles"] == []
    assert german.load()["releases"]["b"]["status"] == "discarded"


def test_not_this_anime_holds_for_later_releases_of_the_name(known) -> None:
    german._write({"releases": {
        "a": {**_release("a", "Dark S01 GERMAN 2160p NF WEBRip", 2), "source": "prowlarr"},
        "b": _release("b", "[X] Dark - 01 [GerDub]", 2),
        "c": _release("c", "Frieren S01 GerDub", 1),
    }})
    assert german.reject(["a"]) == 2
    rows = german.load()["releases"]
    assert rows["a"]["status"] == "discarded"                     # an indexer's: no anime at all
    assert rows["b"]["anilist_id"] is None and rows["b"]["status"] == "review"  # waits unmatched
    assert rows["c"]["anilist_id"] == 1
    assert german.load()["rejected"] == {"dark": [2]}
    # A new release of the name, matched to the entry again by the pass, is not shown under it.
    german._write({**german.load(), "releases": {"d": _release("d", "Dark S02 German DL 1080p", 2)}})
    assert german.review()["titles"] == []
    # Linked to the entry by hand after all: the word is taken back.
    german.link(["d"], 2)
    assert german.load()["rejected"] == {"dark": []}


def test_movies_and_shows_titles_and_films_in_german_are_left_out(known, monkeypatch: pytest.MonkeyPatch) -> None:
    from bankai.metadata import animelists

    monkeypatch.setattr(german, "_MAS", {})
    monkeypatch.setattr(animelists, "ids", lambda aid: {"tmdb_movie": 500} if int(aid) == 4 else {})
    facts = {1: ("Frieren", 28, "TV", 2023), 2: ("Dark", 1, "OVA", 2000), 3: ("Iron Man", 12, "TV", 2010),
             4: ("A Silent Voice", 1, "MOVIE", 2016), 5: ("Scarlet", 1, "MOVIE", 2025)}
    from bankai.metadata import anilist

    monkeypatch.setattr(anilist, "episode_count", lambda aid: facts[int(aid)][1])
    monkeypatch.setattr(anilist, "name", lambda aid: facts[int(aid)][0])
    monkeypatch.setattr(anilist, "kind", lambda aid: facts[int(aid)][2])
    monkeypatch.setattr(anilist, "year", lambda aid: facts[int(aid)][3])
    mas = {
        "movies": [
            {"key": "A Silent Voice The Movie (2016)", "title": "A Silent Voice The Movie", "tmdb_id": 500, "year": 2016, "german": True},
            {"key": "Scarlet (2025)", "title": "Scarlet", "tmdb_id": 600, "year": 2025, "german": True},
            {"key": "Iron Man (2008)", "title": "Iron Man", "tmdb_id": 700, "year": 2008, "german": True},
        ],
        "shows": [{"key": "Dark (2017)", "title": "Dark", "tmdb_id": 800, "year": 2017}],
    }
    german._write({"releases": {
        "a": _release("a", "Dark S01 GERMAN 2160p NF WEBRip", 2),            # the series, not the OVA
        "b": _release("b", "[tribute] Iron Man (2010) S01 German Dub", 3),   # the anime: its year says so
        "c": _release("c", "A Silent Voice 2016 German DL 1080p", 4),        # by its TMDB id
        "d": _release("d", "Scarlet 2025 German DL 1080p", 5),               # by its name and year
        "e": _release("e", "Frieren S01 GerDub", 1),
    }})
    cards = {card["anilist_id"] for card in german.review(mas)["titles"]}
    assert cards == {1, 3}
    # Kept for the calls that do not hand it in (the pass's count).
    assert {card["anilist_id"] for card in german.review()["titles"]} == {1, 3}


def test_a_queued_release_covers_its_episodes_for_the_others(known) -> None:
    """Half Dubbed's batch queued: its single episodes bring nothing it does not."""
    german._write({"releases": {
        "batch": _release("batch", "Half Dubbed S01 German Dub", 3, status="queued"),
        "single": _release("single", "Half Dubbed - 09 GerDub", 3, episode=9),
    }})
    cards = german.review()["titles"]
    assert [release["id"] for card in cards for release in card["releases"]] == ["batch"]


@pytest.mark.parametrize(
    ("title", "span"),
    [
        ("[CNY] Overlord 01-52 (S01+S02+S03+S04) German/Deutsch [BD 1080p 10bit]", (1, 4)),
        ("The Seven Deadly Sins S01-S02 German Dub DL DTS 1080p BluRay x265-ABJ", (1, 2)),
        ("Show Season 2-3 German Dub", (2, 3)),
        ("Show S01E01-E12 German Dub", None),
        ("Show S02 German Dub", None),
    ],
)
def test_a_pack_names_its_seasons(title: str, span) -> None:
    assert german.season_span(title) == span


def test_a_range_read_as_its_first_episode_is_a_pack() -> None:
    assert german.release_episode("[SavI0r] One Week Friends 01-12 [BD][1080p]", 1) is None
    assert german.release_episode("[X] Show - 05 [GerDub]", 5) == 5


@pytest.fixture()
def overlord(monkeypatch: pytest.MonkeyPatch):
    """Four seasons of 13, each its own entry, one after another."""
    from bankai.metadata import anilist

    monkeypatch.setattr(anilist, "episode_count", lambda aid: 13)
    monkeypatch.setattr(anilist, "_next_season", lambda aid: aid + 1 if aid < 4 else None)
    monkeypatch.setattr(german, "season_parts", lambda aid: [int(aid)])


def test_a_pack_of_four_seasons_covers_all_four(overlord) -> None:
    title = "[CNY] Overlord 01-52 (S01+S02+S03+S04) German [BD 1080p]"
    episodes = german.covered(title, 1, None)
    assert len(episodes) == 52 and episodes[0] == (1, 1) and episodes[-1] == (4, 13)
    assert german.entries_of({"anilist_id": 1, "title": title}) == [1, 2, 3, 4]


def test_a_pack_s_files_are_each_their_episode(overlord) -> None:
    row = {"anilist_id": 1, "title": "Overlord S01-S04 German Dub"}
    files = [{"path": "Overlord/Overlord.S03E05.mkv"}, {"path": "Overlord/Overlord.S01E01.mkv"},
             {"path": "Overlord/Overlord.S03E05.ger.ass"}, {"path": "Overlord/Overlord.S09E01.mkv"}]
    assert german.assignments(files, row) == [
        {"file": "Overlord/Overlord.S03E05.mkv", "anilist_id": 3, "anilist_episode": 5},
        {"file": "Overlord/Overlord.S01E01.mkv", "anilist_id": 1, "anilist_episode": 1},
    ]
    # Numbered on through the run, no season in the names.
    row = {"anilist_id": 1, "title": "[CNY] Overlord 01-52 (S01+S02+S03+S04)"}
    assert german.assignments([{"path": "[CNY] Overlord - 27.mkv"}], row) == [
        {"file": "[CNY] Overlord - 27.mkv", "anilist_id": 3, "anilist_episode": 1},
    ]


def test_a_queued_release_leaves_when_its_download_ends(known, monkeypatch: pytest.MonkeyPatch) -> None:
    """Done: off the page; failed: back in the review with why; running: still queued."""
    outcomes = {"a": ("done", None), "b": ("failed", "no seeders"), "c": None}
    monkeypatch.setattr(german, "_outcome", lambda row, *_rest: outcomes[row["id"]])
    german._write({"releases": {
        "a": _release("a", "Frieren S01 GerDub", 1, status="queued"),
        "b": _release("b", "Half Dubbed S01 German Dub", 3, status="queued"),
        "c": _release("c", "Owned Dubbed S01 German Dub", 2, status="queued"),
    }})
    assert german.settle() == 2
    rows = german.load()["releases"]
    assert rows["a"]["status"] == "done" and rows["c"]["status"] == "queued"
    assert rows["b"]["status"] == "review" and rows["b"]["failed"] == "no seeders"
    german.mark_queued("b", "job")
    assert german.load()["releases"]["b"]["failed"] is None


def test_anirena_s_german_releases_with_their_info_hash_asked_once(monkeypatch: pytest.MonkeyPatch) -> None:
    from bankai.web import anirena

    def entry(ident: str, title: str) -> dict:
        return {"id": ident, "title": title, "size_bytes": 5, "seeders": 2, "leechers": 0, "published_at": None,
                "detail_url": anirena.detail_url(ident), "download_url": anirena.torrent_url(ident)}

    listed = [
        entry("019d5dfe-076e-7d90-9eed-dab3a972fe38", "My Star - Oshi no Ko S2 Ger Dub HDR (1080p)"),
        entry("019d5dfe-0000-7d90-9eed-dab3a972fe38", "[Kitsune] Papillon Rose (sub Ita, Eng, Ger)"),
        entry("019d5dfe-1111-7d90-9eed-dab3a972fe38", "[SubsPlease] Frieren - 05 (1080p)"),
    ]
    asked: list[str] = []

    async def listing(query, *, page=0, client=None):
        return listed, False, ""

    async def magnet(ident, *, client=None):
        asked.append(ident)
        return f"magnet:?xt=urn:btih:{'b' * 40}", "b" * 40

    monkeypatch.setattr(anirena, "listing", listing)
    monkeypatch.setattr(anirena, "magnet", magnet)
    data = {"anirena_hashes": {}}
    found: dict = {}
    unsure: list = []
    asyncio.run(german._anirena(data, found, unsure))
    (row,) = found.values()
    assert row["source"] == "anirena" and row["info_hash"] == "b" * 40 and row["german_by"] == "name"
    assert row["source_id"] == listed[0]["id"] and row["magnet_uri"].startswith("magnet:?xt=urn:btih:" + "b" * 40)
    assert listed[1]["title"] in [entry["title"] for entry in unsure]
    # Every query lists them again: each magnet asked once.
    assert len(asked) == len(set(asked)) == 2


@pytest.mark.parametrize(
    ("title", "evidence"),
    [
        ("My Star - Oshi no Ko S2 Ger Dub HDR (1080p)", "name"),
        ("Show S01 GerDub 1080p", "name"),
        ("Title.2019.German.DL.1080p.x264.AC3", "name"),
        ("Dark (2017) S01 720p NF WEB-DL Dual Audio [English + German]", "name"),
        ("Show.S01.German.AC3.1080p", "name"),
        ("Frieren S01 German 1080p WEB x264", "name"),  # a scene name: subtitles would say Subbed
        ("Chainsaw Man the Movie Reze Arc 1080p.JAP.ENG.GER H.265 10bit", "weak"),  # a list of languages
        ("Frieren S01 [GER] 1080p", "weak"),  # a tag
        ("[Erai-raws] Made in Abyss - 01 ~ 13 [1080p][GER]", None),  # Erai-raws' tag for German subtitles
        ("[Group] Show - 05 [GerSub]", None),
    ],
)
def test_what_a_name_says_of_german_audio(title: str, evidence) -> None:
    assert german.name_evidence(title) == evidence


def test_a_release_kept_by_the_looser_reading_is_read_again(known) -> None:
    german._write({"releases": {
        "a": {**_release("a", "[Erai-raws] Frieren - 01 ~ 28 [1080p][GER]", 1), "german_by": "name"},
        "b": {**_release("b", "Frieren 1080p.JAP.ENG.GER", 1), "german_by": "name"},
    }})
    (card,) = german.review()["titles"]
    assert [(release["id"], release["german_by"]) for release in card["releases"]] == [("b", "unsure")]


def test_multi_audio_names_have_their_pages_read(monkeypatch: pytest.MonkeyPatch) -> None:
    """"[ToonsHub] ... MULTi ... (Multi-Audio)" says no language: its page does, and an older page's release waits
    until it is read."""
    from types import SimpleNamespace

    from bankai.web import anime

    def entry(ident: int, title: str) -> SimpleNamespace:
        return SimpleNamespace(title=title, size_bytes=1, seeders=9, leechers=0, published_at=None, magnet_uri="magnet:?x",
                               detail_url=f"https://nyaa.si/view/{ident}", download_url="", info_hash=f"{ident:040x}")

    async def search(query, category, page):
        return SimpleNamespace(items=[] if page else [
            entry(1, "[ToonsHub] Show S01E01 1080p WEB-DL MULTi (Multi-Audio, Multi-Subs)"),
            entry(2, "[ToonsHub] Other S01E01 1080p WEB-DL MULTi (Multi-Audio, Multi-Subs)"),
            entry(3, "Third S01E01 1080p WEB-DL Multi-Subs"),
        ])

    pages = {"1": "**Audio:** Japanese, English, German\n**Subtitles:** English", "2": "**Audio:** Japanese, English\n**Subtitles:** German"}

    async def detail(url):
        return pages[url.rsplit("/", 1)[1]], "", ""

    monkeypatch.setattr(anime, "search", search)
    monkeypatch.setattr(anime, "detail", detail)
    monkeypatch.setattr(german, "DESCRIPTION_SPACING", 0)
    data = {"cursors": {}, "pending": {}, "descriptions": {}, "releases": {}}
    found: dict = {}
    asyncio.run(german._nyaa_multi(data, found))
    assert len(data["pending"]) == 2 and not found
    assert asyncio.run(german._read_descriptions(data, found, [])) == 2
    assert [row["title"].split()[1] for row in found.values()] == ["Show"] and data["pending"] == {}
    # Read once; found again, a German one is kept up to date.
    found.clear()
    asyncio.run(german._nyaa_multi(data, found))
    assert len(found) == 1 and data["pending"] == {}

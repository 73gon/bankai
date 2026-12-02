"""Erai-raws' own subtitle lists, read from its token feeds."""

from __future__ import annotations

import asyncio

import pytest

from bankai.web import erai, erai_site

FEED = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:erai="https://www.erai-raws.info/rss-page/"><channel>
<item>
  <title>[Torrent] Meitantei Precure - 35 (HEVC) [1080p CR WEBRip HEVC AAC][us][de][Encoded]</title>
  <pubDate>Mon, 28 Sep 2026 01:31:54 +0000</pubDate>
  <erai:resolution>1080p</erai:resolution>
  <erai:size>562.52MB</erai:size>
  <erai:infohash>84B20CA269C0E67680BAC521B13C699CC3D031C1</erai:infohash>
  <erai:subtitles>[us][br][de][it]</erai:subtitles>
  <erai:category>[Encoded]</erai:category>
  <description><![CDATA[<a href="https://www.erai-raws.info/encodes/meitantei-precure-35-hevc/">[Erai-raws] Meitantei Precure - 35 [1080p CR WEBRip HEVC AAC][MultiSub][CDE6232F].mkv</a> | Subtitles: [us][de]]]></description>
</item>
<item>
  <title>[Torrent] Other Show - 02 [1080p]</title>
  <erai:infohash>1111111111111111111111111111111111111111</erai:infohash>
  <erai:subtitles>[us][br]</erai:subtitles>
  <description><![CDATA[<a href="https://www.erai-raws.info/episodes/other-show-02/">[Erai-raws] Other Show - 02 [1080p][MultiSub].mkv</a>]]></description>
</item>
<item><title>no hash</title></item>
</channel></rss>"""


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(erai_site, "_store", lambda: tmp_path / "erai_site.json")
    monkeypatch.setattr(erai, "_state_path", lambda: tmp_path / "erai_automation.json")
    monkeypatch.setattr(erai_site, "configured", lambda: True)
    monkeypatch.setattr(erai_site, "_LOADED", None)
    return tmp_path


def test_a_feed_item_carries_its_hash_and_subtitles():
    rows = erai_site.parse_feed(FEED)
    assert [row["hash"] for row in rows] == [
        "84b20ca269c0e67680bac521b13c699cc3d031c1",
        "1111111111111111111111111111111111111111",
    ]
    first = rows[0]
    assert first["subs"] == ["us", "br", "de", "it"]
    assert first["name"] == "[Erai-raws] Meitantei Precure - 35 [1080p CR WEBRip HEVC AAC][MultiSub][CDE6232F].mkv"
    assert first["title"] == "Meitantei Precure - 35 (HEVC)"
    assert first["page"] == "https://www.erai-raws.info/encodes/meitantei-precure-35-hevc/"
    assert first["published"] > 0


def test_german_is_known_per_torrent(store):
    erai_site._merge(erai_site.parse_feed(FEED))
    assert erai_site.german("84B20CA269C0E67680BAC521B13C699CC3D031C1") is True
    assert erai_site.german("1" * 40) is False
    assert erai_site.german("2" * 40) is None  # not listed: nothing is known


def test_a_show_is_found_by_its_page_address():
    assert erai_site.show_slug("Meitantei Precure") == "meitantei-precure"
    assert erai_site.show_slug("Oshi no Ko: Season 2!") == "oshi-no-ko-season-2"


def test_held_releases_are_settled_by_erai_raws(store, monkeypatch):
    erai_site._merge(erai_site.parse_feed(FEED))

    async def no_feed(name):
        return 0

    monkeypatch.setattr(erai_site, "fill_show", no_feed)
    monkeypatch.setattr(erai, "_catalog_entries", lambda state: {})
    state = erai._default_state()
    reason = "Nyaa description does not explicitly list German subtitles"
    state["releases"] = {
        "84b20ca269c0e67680bac521b13c699cc3d031c1": {"status": "held", "title": "[Erai-raws] Meitantei Precure - 35", "reason": reason},
        "1" * 40: {"status": "held", "title": "[Erai-raws] Other Show - 02", "reason": reason},
        "3" * 40: {"status": "held", "title": "[Erai-raws] Unknown - 01", "reason": reason},
    }

    assert asyncio.run(erai._recheck_german_holds(state)) == 2
    releases = state["releases"]
    assert releases["84b20ca269c0e67680bac521b13c699cc3d031c1"]["reason"].startswith("Erai-raws lists German")
    assert releases["1" * 40]["reason"] == "Erai-raws lists no German subtitles"
    assert releases["3" * 40]["reason"] == reason  # Erai-raws has not said
    assert set(erai._load_retry_requests()) == {"84b20ca269c0e67680bac521b13c699cc3d031c1"}


def test_the_whole_feed_link_can_be_pasted_as_the_token():
    from bankai.web.app import _validate_setting_value

    link = "https://www.erai-raws.info/anime-list/x/feed/?token=0123456789abcdef0123456789abcdef&res=1080p&type=torrent"
    assert _validate_setting_value("anime.erai_feed_token", link) == "0123456789abcdef0123456789abcdef"
    assert _validate_setting_value("anime.erai_feed_token", " 0123456789abcdef0123456789abcdef ") == "0123456789abcdef0123456789abcdef"
    with pytest.raises(ValueError):
        _validate_setting_value("anime.erai_feed_token", "not a token!")


def test_a_refused_token_is_reported_without_the_token(store, monkeypatch):
    import httpx

    def refuse(request):
        return httpx.Response(403, request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(refuse)))
    result = asyncio.run(erai_site.refresh())
    assert "refused the feed token" in result["error"]
    summary = erai_site.summary()
    assert "refused" in summary["error"] and "token=" not in summary["error"]


def test_a_romaji_english_name_is_looked_up_under_its_romaji_half():
    assert erai_site.show_slugs("Ao no Miburo | Blue Miburo") == ["ao-no-miburo", "blue-miburo", "ao-no-miburo-blue-miburo"]
    assert erai_site.show_slugs("Dragon Raja (CA)") == ["dragon-raja"]
    assert erai_site.show_slugs("Arifureta Shokugyou de Sekai Saikyou 2nd Season") == [
        "arifureta-shokugyou-de-sekai-saikyou-2nd-season"
    ]


def test_a_search_brings_a_shows_older_seasons_into_the_index(store, monkeypatch):
    import httpx

    asked = []

    def answer(request):
        asked.append(dict(request.url.params))
        return httpx.Response(200, text=FEED, request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(answer)))
    assert asyncio.run(erai_site.search("Meitantei  Precure")) == 2
    assert asked[0]["s"] == "meitantei precure" and asked[0]["feed"] == "rss2"
    assert erai_site.german("1" * 40) is False
    # Asked once an hour per term.
    assert asyncio.run(erai_site.search("meitantei precure")) == 0
    assert len(asked) == 1


PAIR = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:erai="https://www.erai-raws.info/rss-page/"><channel>
<item><title>[Torrent] Sono Bisque Doll wa Koi o Suru Season 2 - 01 (HEVC)</title>
  <erai:resolution>1080p</erai:resolution>
  <erai:infohash>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</erai:infohash>
  <erai:subtitles>[us][br][fr][it]</erai:subtitles>
  <description><![CDATA[<a href="https://x/1">[Erai-raws] Sono Bisque Doll wa Koi o Suru Season 2 - 01 [1080p CR WEBRip HEVC AAC][MultiSub][1].mkv</a>]]></description></item>
<item><title>[Torrent] Sono Bisque Doll wa Koi o Suru Season 2 - 01</title>
  <erai:resolution>1080p</erai:resolution>
  <erai:infohash>bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</erai:infohash>
  <erai:subtitles>[us][br][fr][de][it]</erai:subtitles>
  <description><![CDATA[<a href="https://x/2">[Erai-raws] Sono Bisque Doll wa Koi o Suru Season 2 - 01 [1080p CR WEB-DL AVC AAC][MultiSub][2].mkv</a>]]></description></item>
<item><title>[Torrent] Sono Bisque Doll wa Koi o Suru Season 2 - 01</title>
  <erai:resolution>720p</erai:resolution>
  <erai:infohash>cccccccccccccccccccccccccccccccccccccccc</erai:infohash>
  <erai:subtitles>[us][de]</erai:subtitles>
  <description><![CDATA[<a href="https://x/3">[Erai-raws] Sono Bisque Doll wa Koi o Suru Season 2 - 01 [720p CR WEB-DL AVC AAC][MultiSub][3].mkv</a>]]></description></item>
</channel></rss>"""


def test_the_encode_with_german_is_found_for_one_without(store):
    erai_site._merge(erai_site.parse_feed(PAIR))
    found = erai_site.german_sibling("a" * 40)
    # The same episode at the same resolution; not the 720p one.
    assert found is not None and found[0] == "b" * 40
    assert erai_site.german_sibling("b" * 40) is None  # has German itself, nothing else at 1080p with it


def test_a_no_german_hold_with_a_german_sibling_is_retried(store, monkeypatch):
    from bankai.config import Settings

    erai_site._merge(erai_site.parse_feed(PAIR))
    settings = Settings(anime={"german_avc_fallback": True})
    monkeypatch.setattr(erai, "get_settings", lambda: settings)
    monkeypatch.setattr(erai, "_catalog_entries", lambda state: {})
    state = erai._default_state()
    state["releases"] = {
        "a" * 40: {"status": "held", "title": "[Erai-raws] Sono Bisque Doll wa Koi o Suru Season 2 - 01", "reason": "Erai-raws lists no German subtitles"},
    }
    assert asyncio.run(erai._recheck_german_holds(state)) == 1
    assert state["releases"]["a" * 40]["reason"].startswith("Erai-raws lists German for another encode")
    assert set(erai._load_retry_requests()) == {"a" * 40}


def test_no_request_ever_goes_to_a_guessed_address(store, monkeypatch):
    """A wrong guess is a 404, and WP Defender locks out an address that asks for missing pages."""
    import httpx

    asked = []

    def answer(request):
        asked.append(request.url.path)
        return httpx.Response(200, text=FEED, request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(answer)))

    asyncio.run(erai_site.fill_show("Hige o Soru. Soshite Joshikousei o Hirou."))
    assert asyncio.run(erai_site.empty_show("Hige o Soru. Soshite Joshikousei o Hirou.")) is None
    # Only the search feed, an address that exists whatever the name.
    assert asked == ["/"]


def test_a_show_page_found_earlier_is_still_offered(store):
    erai_site._merge([], pages={"hige-o-soru-soshite-joshikousei-o-hirou": {"checked": 1.0, "exists": True}})
    found = asyncio.run(erai_site.empty_show("Hige o Soru. Soshite Joshikousei o Hirou."))
    assert found == erai_site.BASE_URL + "/anime-list/hige-o-soru-soshite-joshikousei-o-hirou/"


def test_the_bot_protection_pauses_every_request_and_nothing_is_remembered_as_empty(store, monkeypatch):
    import httpx

    asked = []

    def guard(request):
        asked.append(request.url.path)
        return httpx.Response(403, headers={"server": "ddos-guard"}, text="", request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(guard)))

    assert asyncio.run(erai_site.fill_show("Meitantei Precure")) == 0
    assert erai_site.blocked()
    # Not remembered as read: once the pause is over it is asked again.
    assert not (erai_site.load().get("shows") or {}).get("meitantei-precure")
    assert not (erai_site.load().get("searches") or {})
    # Paused: no request goes out at all.
    before = len(asked)
    assert asyncio.run(erai_site.search("meitantei precure")) == 0
    assert asyncio.run(erai_site.empty_show("Meitantei Precure")) is None
    with pytest.raises(erai_site.FeedError, match="bot protection"):
        asyncio.run(erai_site._refresh())
    assert len(asked) == before


def test_a_page_that_is_not_a_feed_is_the_bot_protection_not_an_empty_show(store, monkeypatch):
    import httpx

    def challenge(request):
        return httpx.Response(200, text="<!DOCTYPE html><html><title>DDoS-Guard</title></html>", request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(challenge)))

    assert asyncio.run(erai_site.fill_show("Kaguya-sama wa Kokurasetai: Ultra Romantic")) == 0
    assert erai_site.blocked()
    assert not (erai_site.load().get("shows") or {})


def test_a_history_page_past_the_end_ends_the_backfill_instead_of_being_asked_again(store, monkeypatch):
    import httpx

    def answer(request):
        if request.url.params.get("paged") == "3":
            return httpx.Response(404, text="", request=request)
        return httpx.Response(200, text=FEED, request=request)

    monkeypatch.setattr(erai_site, "_client", lambda: httpx.AsyncClient(base_url=erai_site.BASE_URL, transport=httpx.MockTransport(answer)))
    monkeypatch.setattr(erai_site, "_PAGE_DELAY_SECONDS", 0)
    erai_site._merge([], backfill_next=3, complete=False)

    asyncio.run(erai_site.refresh())
    assert erai_site.load()["complete"] is True


@pytest.mark.parametrize(
    ("category", "expected"),
    [
        ("Airing", {"airing"}),
        ("Finale", {"airing"}),
        ("Encoded", {"encoded"}),
        ("Batch", {"batch"}),
        ("Batch][Encoded", {"batch", "encoded"}),
        ("[Batch][Movie or Special Episode]", {"batch", "special"}),
        ("Finale][Movie or Special Episode", {"airing", "special"}),
        ("Movie or Special Episode", {"special"}),
        ("", set()),
    ],
)
def test_the_listing_filter_reads_what_a_release_is_from_its_category(category, expected):
    assert erai_site.kinds(category) == expected


def test_a_merge_that_changes_nothing_writes_nothing(monkeypatch) -> None:
    """The index is 20 MB: a feed page of releases it knew rewrote it all, on the event loop."""
    from bankai.web import erai_site

    row = {"hash": "a" * 40, "title": "[Erai-raws] Show - 01 [1080p]", "published": 1.0}
    assert erai_site._merge([dict(row)]) == 1
    writes: list[int] = []
    real = erai_site._save
    monkeypatch.setattr(erai_site, "_save", lambda index: writes.append(1) or real(index))
    assert erai_site._merge([dict(row)]) == 0 and writes == []
    erai_site._merge([], complete=False)
    assert writes == [] if erai_site.load().get("complete") is False else writes == [1]
    erai_site._merge([{**row, "title": "[Erai-raws] Show - 01v2 [1080p]"}])
    assert writes and erai_site.lookup("a" * 40)["title"].endswith("01v2 [1080p]")

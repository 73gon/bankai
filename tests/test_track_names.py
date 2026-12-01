"""Tracks named in their own language; commentary, audio description and SDH out while a language keeps one."""

from __future__ import annotations

from bankai.web import track_names as n


def _a(lang, name="", **kw):
    return {"kind": "audio", "lang": lang, "name": name, **kw}


def _s(lang, name="", **kw):
    return {"kind": "subtitles", "lang": lang, "name": name, **kw}


def test_a_track_is_named_in_its_own_language() -> None:
    assert n.wanted_name(_a("jpn", "[Erai-raws]_AAC_CR"), "anime") == "日本語 [Original]"
    assert n.wanted_name(_a("jpn", "Japanese 2.0"), "movies") == "日本語"
    assert n.wanted_name(_a("ger", "Deutsche Synchronisation (2.0 Opus) [GER BD]"), "anime") == "Deutsch"
    assert n.wanted_name(_s("eng", "DSNP_English"), "shows") == "English"
    assert n.wanted_name(_s("ger", "Signs & Songs"), "anime") == "Deutsch (Signs & Songs)"
    assert n.wanted_name(_s("eng", "", forced=True), "anime") == "English (Forced)"
    assert n.wanted_name(_s("spa", "Spanish (Latin America)"), "shows") == "Español (Latinoamérica)"
    assert n.wanted_name(_s("und", "Track 3"), "shows") is None


def test_extras_go_while_their_language_keeps_one() -> None:
    entry = {"tracks": [
        _a("eng"), _a("eng", "Commentary with the director"), _a("eng", "English [Audio Description]"),
        _s("eng", "English"), _s("eng", "English (SDH)"), _s("ger", "SDH"), _s("ger", "Forced", forced=True),
    ]}
    # German's SDH is its only full subtitle (forced is no language's subtitles): it stays.
    assert n.unwanted(entry) == [("audio", 2), ("audio", 3), ("subtitles", 2)]
    # A file's last audio is never taken.
    assert n.unwanted({"tracks": [_a("eng", "Commentary")]}) == []


def test_only_names_that_differ_are_changed() -> None:
    entry = {"tracks": [_a("jpn", "日本語 [Original]"), _s("ger", "CR_German"), _s("ger", "Deutsch (Forced)", forced=True)]}
    assert n.renames(entry, "anime") == [("subtitles", 1, "Deutsch", False)]

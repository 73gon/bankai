"""Replace with magnet link: ticked anime episodes replaced by a magnet's torrent."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from bankai.web import anime_files, erai

MAGNET = "magnet:?xt=urn:btih:" + "a" * 40 + "&dn=%5BGroup%5D%20Show%20-%2003"


def test_a_magnet_link_is_read_for_its_hash_and_name():
    assert erai.magnet_parts(MAGNET) == ("a" * 40, "[Group] Show - 03")
    with pytest.raises(ValueError):
        erai.magnet_parts("https://nyaa.si/view/1")


def test_one_magnet_replaces_ticked_episodes_of_several_entries_by_the_library_numbers(tmp_path, monkeypatch):
    """Attack on Titan's Season 4 is two parts and two specials, S04E01-E30; its pack is one torrent."""
    files = {
        tmp_path / "Show - S04E16.mkv": [(110277, 16)],
        tmp_path / "Show - S04E17.mkv": [(131681, 1)],
        tmp_path / "Show - S04E29.mkv": [(146984, 1)],
    }
    for path in files:
        path.write_bytes(b"x")
    added, saved = [], {}

    class Qbit:
        async def login(self):
            pass

        async def add(self, **kwargs):
            added.append(kwargs)

        async def aclose(self):
            pass

    async def index():
        return None

    async def anime(aid):
        return SimpleNamespace(id=aid, name=f"Part {aid}", episodes=16)

    monkeypatch.setattr(anime_files, "of", lambda path: files.get(Path(path), []))
    monkeypatch.setattr(erai, "_has_german", lambda path, **_: False)
    monkeypatch.setattr(erai.anilist, "index", index)
    monkeypatch.setattr(erai.anilist, "anime", anime)
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {}, "canonical": {}})
    monkeypatch.setattr(erai, "_save_state", lambda state: saved.update(state))
    monkeypatch.setattr("bankai.torrent.qbittorrent.QBittorrentClient", Qbit)

    result = asyncio.run(erai.replace_from_magnet([str(path) for path in files], MAGNET))
    assert result["episodes"] == [16, 17, 29] and added[0]["magnet"] == MAGNET
    release = saved["releases"]["a" * 40]
    args = release["args"]
    mapped = [args[i + 1] for i, arg in enumerate(args) if arg == "--episode-map"]
    assert mapped == ["16=110277:16", "17=131681:1", "29=146984:1"]
    assert "--replace-existing" in args and "--publish" in args and release["anilist_id"] == 110277
    assert {key for key in saved["canonical"]} == {"anilist:110277|16", "anilist:131681|1", "anilist:146984|1"}


def test_episodes_of_two_seasons_are_not_one_magnet(tmp_path, monkeypatch):
    one, two = tmp_path / "Show - S01E01.mkv", tmp_path / "Show - S02E01.mkv"
    for path in (one, two):
        path.write_bytes(b"x")
    monkeypatch.setattr(anime_files, "of", lambda path: [(1, 1)] if "S01" in str(path) else [(2, 1)])
    with pytest.raises(ValueError, match="one season"):
        asyncio.run(erai.replace_from_magnet([str(one), str(two)], MAGNET))


def test_files_with_german_are_replaced_only_when_that_is_confirmed(tmp_path, monkeypatch):
    path = tmp_path / "Show - S01E03.mkv"
    path.write_bytes(b"x")
    monkeypatch.setattr(anime_files, "of", lambda p: [(7, 3)])
    monkeypatch.setattr(erai, "_has_german", lambda p, **_: True)
    with pytest.raises(ValueError, match="German"):
        asyncio.run(erai.replace_from_magnet([str(path)], MAGNET))


def test_a_review_card_recheck_names_its_releases_for_the_worker(monkeypatch, tmp_path):
    """With the automation off its cycle never comes: a card's releases are named and checked anyway."""
    path = tmp_path / "erai_cycle_request.json"
    monkeypatch.setattr(erai, "_cycle_request_path", lambda: path)
    erai._request_cycle(retries_only=True, only=["a", "b"])
    erai._request_cycle(retries_only=True, only=["c"])
    request = erai._read_json(path)
    assert request["retries_only"] is True and request["only"] == ["a", "b", "c"]


def test_one_batch_replaces_the_episode_on_disk_and_fills_the_missing_ones(tmp_path, monkeypatch):
    """One episode on disk and two not: one batch for all three, not a replace and a download."""
    on_disk = tmp_path / "Show - S01E01.mkv"
    on_disk.write_bytes(b"x")
    saved: dict = {}

    class Qbit:
        async def login(self):
            pass

        async def add(self, **kwargs):
            pass

        async def aclose(self):
            pass

    async def index():
        return None

    async def anime(aid):
        return SimpleNamespace(id=aid, name="Show", episodes=12)

    monkeypatch.setattr(anime_files, "of", lambda path: [(5, 1)] if Path(path) == on_disk else [])
    monkeypatch.setattr(erai, "_has_german", lambda path, **_: False)
    monkeypatch.setattr(erai.anilist, "index", index)
    monkeypatch.setattr(erai.anilist, "anime", anime)
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {}, "canonical": {}})
    monkeypatch.setattr(erai, "_save_state", lambda state: saved.update(state))
    monkeypatch.setattr("bankai.torrent.qbittorrent.QBittorrentClient", Qbit)
    missing = [
        {"anilist_id": 5, "anilist_episode": number, "season_number": 1, "episode": number} for number in (2, 3)
    ]

    result = asyncio.run(erai.replace_from_magnet([str(on_disk)], MAGNET, missing=missing))

    assert result["episodes"] == [1, 2, 3] and result["files_to_replace"] == 1 and result["episodes_to_fill"] == 2
    args = saved["releases"]["a" * 40]["args"]
    assert [args[i + 1] for i, arg in enumerate(args) if arg == "--episode-map"] == ["1=5:1", "2=5:2", "3=5:3"]
    # Only missing ones ticked: a download alone.
    saved.clear()
    result = asyncio.run(erai.replace_from_magnet([], MAGNET, missing=missing))
    assert result["episodes"] == [2, 3] and result["files_to_replace"] == 0


def test_a_matching_adjusted_by_hand_takes_each_file_as_its_picked_episode(tmp_path, monkeypatch):
    """The Replace dialog's picks: these files of the torrent and no others, each as the episode picked for
    it (Re:ZERO S02E14 as Season 2 Part 2's first); the library files of those episodes are replaced."""
    on_disk = tmp_path / "ReZero - S02E14.mkv"
    on_disk.write_bytes(b"x")
    saved: dict = {}

    class Qbit:
        async def login(self):
            pass

        async def add(self, **kwargs):
            pass

        async def aclose(self):
            pass

    async def index():
        return None

    async def anime(aid):
        return SimpleNamespace(id=aid, name="Re:ZERO", episodes=12)

    monkeypatch.setattr(anime_files, "of", lambda path: [(119661, 1)] if Path(path) == on_disk else [])
    monkeypatch.setattr(anime_files, "library_episodes", lambda aids: ({119661: {1: [on_disk]}}, {}))
    monkeypatch.setattr(erai, "_has_german", lambda path, **_: False)
    monkeypatch.setattr(erai.anilist, "index", index)
    monkeypatch.setattr(erai.anilist, "anime", anime)
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {}, "canonical": {}})
    monkeypatch.setattr(erai, "_save_state", lambda state: saved.update(state))
    monkeypatch.setattr("bankai.torrent.qbittorrent.QBittorrentClient", Qbit)
    picks = [
        {"file": "Re.ZERO.S02/Re.ZERO.S02E14.mkv", "anilist_id": 119661, "anilist_episode": 1},
        {"file": "Re.ZERO.S02/Re.ZERO.S02E15.mkv", "anilist_id": 119661, "anilist_episode": 2},  # not on disk: filled
    ]

    result = asyncio.run(erai.replace_from_magnet([], MAGNET, assignments=picks))

    assert result["files_to_replace"] == 1 and result["episodes_to_fill"] == 1
    args = saved["releases"]["a" * 40]["args"]
    assert "--episode-map" not in args
    assert [args[i + 1] for i, arg in enumerate(args) if arg == "--file-map"] == [
        "Re.ZERO.S02/Re.ZERO.S02E14.mkv=119661:1", "Re.ZERO.S02/Re.ZERO.S02E15.mkv=119661:2",
    ]
    # One episode picked for two files is refused.
    with pytest.raises(ValueError, match="twice|two files"):  # noqa: RUF043
        asyncio.run(erai.replace_from_magnet([], MAGNET, assignments=[picks[0], {**picks[1], "anilist_episode": 1}]))


def test_a_picked_file_is_found_by_its_path_in_the_torrent():
    from bankai.processor.anime import picked_episode

    picks = {"Re.ZERO.S02/Re.ZERO.S02E14.mkv": (119661, 1), "Loose.mkv": (5, 3)}
    assert picked_episode(Path("/mnt/g/qbit/Re.ZERO.S02/Re.ZERO.S02E14.mkv"), picks) == (119661, 1)
    assert picked_episode(Path("/mnt/g/qbit/Loose.mkv"), picks) == (5, 3)
    assert picked_episode(Path("/mnt/g/qbit/Re.ZERO.S02/Re.ZERO.S02E16.mkv"), picks) is None


def test_the_preview_shows_which_torrent_files_fill_missing_episodes():
    from bankai.web import magnet_preview

    files = [{"path": f"Show/[Group] Show - {number:02d} [1080p].mkv", "size": 1} for number in (1, 2, 3, 4)]
    rows = magnet_preview.plan(
        files, ["/lib/Show/Season 01/Show - S01E01.mkv"], "anime",
        [{"anilist_id": 5, "anilist_episode": 2, "season_number": 1, "episode": 2}],
    )

    by_episode = {row["episode"]: row for row in rows}
    assert by_episode[1]["replaces"] == "Show - S01E01.mkv" and not by_episode[1]["fills"]
    assert by_episode[2]["replaces"] == "S01E02" and by_episode[2]["fills"]
    assert by_episode[3]["replaces"] is None


def test_a_german_dub_replaces_files_with_german_subtitles_alone_without_asking(tmp_path, monkeypatch):
    """SPY x FAMILY's episodes, Japanese audio and German subtitles, refused the German dubs meant for them."""
    from bankai.web import anime_library

    path = tmp_path / "Show - S01E17.mkv"
    path.write_bytes(b"x")
    monkeypatch.setattr(anime_library, "_load_codec_cache", lambda: {str(path): {"subtitle_langs": ["ger"], "audio_langs": ["jpn"]}})
    monkeypatch.setattr(anime_library, "has_german_subtitles", lambda cached: True)
    monkeypatch.setattr(anime_library, "has_german_audio", lambda cached: False)
    monkeypatch.setattr(anime_library, "german_sidecar", lambda p: None)
    assert erai._has_german(path) is True
    assert erai._has_german(path, audio_only=True) is False

    monkeypatch.setattr(anime_library, "has_german_audio", lambda cached: True)
    monkeypatch.setattr(anime_files, "of", lambda p: [(7, 17)])
    with pytest.raises(ValueError, match="German audio"):
        asyncio.run(erai.replace_from_magnet([str(path)], MAGNET, german_dub=True))

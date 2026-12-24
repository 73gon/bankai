"""Fingerprints of library files by their picture (web.fingerprints): alike, duplicates, moves."""

from __future__ import annotations

import random

from bankai.web import fingerprints


def _frames(seed: int) -> list[str]:
    rng = random.Random(seed)
    return [f"{rng.getrandbits(fingerprints.BITS):0{fingerprints.BITS // 4}x}" for _ in range(fingerprints.FRAMES)]


def _flip(frame: str, bits: int, seed: int = 0) -> str:
    rng = random.Random(seed)
    value = int(frame, 16)
    for bit in rng.sample(range(fingerprints.BITS), bits):
        value ^= 1 << bit
    return f"{value:0{fingerprints.BITS // 4}x}"


def _print(seed: int, duration: float = 1400.0, size: int = 1000, **extra) -> dict:
    return {"size": size, "mtime": 1, "duration": duration, "frames": _frames(seed), **extra}


def test_an_encode_of_the_same_picture_is_the_same():
    a = _print(1)
    b = {**a, "size": 400, "duration": 1400.4, "frames": [_flip(f, 12, i) for i, f in enumerate(a["frames"])]}
    assert fingerprints.same(a, b)


def test_another_episode_is_not():
    assert not fingerprints.same(_print(1), _print(2))


def test_a_different_length_is_not_the_same():
    a = _print(1)
    assert not fingerprints.same(a, {**a, "duration": 1430.0})


def test_black_pictures_say_nothing():
    black = "0" * (fingerprints.BITS // 4)
    a = {**_print(1), "frames": [black] * 6 + _frames(1)[:2]}
    b = {**_print(2), "frames": [black] * 6 + _frames(2)[:2]}
    assert not fingerprints.same(a, b)


def test_duplicates_group_the_same_picture(monkeypatch):
    a = _print(1, size=900)
    data = {"files": {
        "/g/x.mkv": a,
        "/e/x copy.mkv": {**a, "size": 400, "duration": 1400.7},
        "/g/other.mkv": _print(5),
        "/g/broken.mkv": {"size": 1, "mtime": 1, "duration": 0, "frames": [], "failed": True},
    }, "gone": {}, "moved": {}}
    monkeypatch.setattr(fingerprints, "load", lambda: data)
    found = fingerprints.duplicates()
    assert len(found) == 1
    assert sorted(row["path"] for row in found[0]["files"]) == ["/e/x copy.mkv", "/g/x.mkv"]
    assert found[0]["spare_bytes"] == 400


def test_the_sweep_fingerprints_new_files_and_finds_moves(monkeypatch):
    from bankai.web import track_cleanup

    inventory = {"/g/a.mkv": {"size": 10, "mtime": 5}, "/g/b.mkv": {"size": 20, "mtime": 6}}
    monkeypatch.setattr(track_cleanup, "load_inventory", lambda: inventory)
    made = {"/g/a.mkv": _print(1, size=10, mtime=5), "/g/b.mkv": _print(2, size=20, mtime=6)}
    monkeypatch.setattr(fingerprints, "take", lambda path, duration=None: dict(made[str(path)]))
    result = fingerprints.sweep()
    assert result["taken"] == 2 and result["remaining"] == 0
    assert fingerprints.waiting(inventory) == []
    # b.mkv moved to a new folder: gone from one path, the same picture at another.
    inventory.pop("/g/b.mkv")
    inventory["/g/new/b.mkv"] = {"size": 20, "mtime": 6}
    made["/g/new/b.mkv"] = made["/g/b.mkv"]
    result = fingerprints.sweep()
    assert result["moved"] == 1
    assert fingerprints.moved()["/g/new/b.mkv"]["from"] == "/g/b.mkv"
    assert "/g/b.mkv" not in fingerprints.load()["files"]


def test_an_unreadable_file_is_not_tried_again_until_it_changes(monkeypatch):
    from bankai.web import track_cleanup

    inventory = {"/g/bad.mkv": {"size": 10, "mtime": 5}}
    monkeypatch.setattr(track_cleanup, "load_inventory", lambda: inventory)
    monkeypatch.setattr(fingerprints, "take", lambda path, duration=None: None)
    assert fingerprints.sweep()["failed"] == 1
    assert fingerprints.waiting(inventory) == []
    inventory["/g/bad.mkv"] = {"size": 11, "mtime": 9}
    assert fingerprints.waiting(inventory) == ["/g/bad.mkv"]


def test_the_same_video_is_kept_by_path_and_brought_up_to_date(monkeypatch):
    a = _print(1)
    data = {"files": {"/x/S01E01.mkv": a, "/x/S02E01.mkv": a, "/x/S01E02.mkv": _print(5)}, "gone": {}, "moved": {}}
    monkeypatch.setattr(fingerprints, "load", lambda: data)
    fingerprints.note_twice([])
    assert fingerprints.twice() == {"/x/S01E01.mkv": ["/x/S02E01.mkv"], "/x/S02E01.mkv": ["/x/S01E01.mkv"]}
    data["files"]["/x/S01E02.mkv"] = a
    fingerprints.note_twice(["/x/S01E02.mkv"])
    assert fingerprints.twice()["/x/S01E02.mkv"] == ["/x/S01E01.mkv", "/x/S02E01.mkv"]
    # The right episode came in for the wrong one.
    data["files"]["/x/S01E02.mkv"] = _print(5)
    del data["files"]["/x/S02E01.mkv"]
    fingerprints.note_twice(["/x/S01E02.mkv"])
    assert fingerprints.twice() == {}


def test_the_episode_check_says_which_of_two_is_filed_wrongly(monkeypatch):
    from bankai.web import anime_files, anime_verify

    monkeypatch.setattr(anime_files, "key", lambda path: str(path))
    monkeypatch.setattr(fingerprints, "twice", lambda: {"/S01E05.mkv": ["/S02E05.mkv"], "/S02E05.mkv": ["/S01E05.mkv"], "/S03E01.mkv": ["/S03E02.mkv"]})
    monkeypatch.setattr(anime_verify, "results", lambda: {
        "/S01E05.mkv": {"picture": {"is": [2, 5], "state": "wrong"}}, "/S02E05.mkv": {"picture": {"is": [2, 5], "state": "ok"}}})
    rows = [{"path": "/S01E05.mkv", "anilist_id": 1, "anilist_episode": 5}, {"path": "/S02E05.mkv", "anilist_id": 2, "anilist_episode": 5},
            {"path": "/S03E01.mkv", "anilist_id": 3, "anilist_episode": 1}, {"path": "/S03E03.mkv", "anilist_id": 3, "anilist_episode": 3}]
    assert anime_verify.annotate_twice(rows) == {"twice_count": 3, "twice_wrong": 1}
    assert rows[0]["twice"] == {"with": ["S02E05"], "wrong": True, "sure": True}
    assert rows[1]["twice"]["wrong"] is False
    assert rows[2]["twice"]["wrong"] is None and "twice" not in rows[3]

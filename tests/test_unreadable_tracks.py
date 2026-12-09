import time
from pathlib import Path

from bankai.web import anime, track_cleanup


def test_an_unreadable_file_is_unknown_not_without_german():
    """Jujutsu Kaisen S3: ffprobe timed out once, and the review took the German dub for missing (Dec 2026)."""
    path = Path("/lib/JUJUTSU KAISEN - S03E01.mkv")
    inventory = {str(path): {"scope": "anime", "tracks": [], "unreadable": True}}
    assert anime._episode_languages([path], {}, inventory) is None


def test_an_unreadable_file_is_read_again_a_day_later(monkeypatch):
    row = {"path": "/lib/a.mkv", "size": 1, "mtime": 1.0}
    old = {"scope": "anime", "size": 1, "mtime": 1.0, "tracks": [], "video": None, "unreadable": True}
    monkeypatch.setattr(track_cleanup, "_listed", lambda: {row["path"]: ("anime", row)})
    store: dict = {row["path"]: dict(old, read_at=time.time())}
    monkeypatch.setattr(track_cleanup, "load_inventory", lambda: store)
    monkeypatch.setattr(track_cleanup, "_save_inventory", lambda inventory: store.update(inventory))
    monkeypatch.setattr(track_cleanup, "queue_unreadable", lambda read: 0)
    seen: list[Path] = []
    monkeypatch.setattr(track_cleanup, "inspect_file", lambda path: seen.append(path) or {"tracks": [{"kind": "audio", "lang": "ger", "channels": 2}]})

    track_cleanup.read_tracks()
    assert seen == []  # read an hour ago: not yet
    store[row["path"]]["read_at"] = time.time() - 2 * 86400
    track_cleanup.read_tracks()
    assert seen == [Path(row["path"])]
    assert not store[row["path"]].get("unreadable")

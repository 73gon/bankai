"""The Dashboard's drive load: Windows' counters read through PowerShell, and what Jellyfin plays from where."""

from __future__ import annotations

import json

from bankai.web import disk_load


def _line(ticks: int, transfers: int, idle: int = 40) -> str:
    return json.dumps({"disks": [{"name": "0 G:", "idle": idle, "read": 1000, "write": 2000, "queue": 2,
                                  "ticks": ticks, "base": transfers, "freq": 10_000_000}]})


def test_busy_rates_and_response_time_from_two_lines() -> None:
    last: dict = {}
    (first,) = disk_load.parse(_line(1_000_000, 100), last)
    assert first["letters"] == ["G"] and first["busy"] == 60 and first["latency_ms"] is None
    # 500,000 ticks (50 ms) over 10 transfers: 5 ms each.
    (second,) = disk_load.parse(_line(1_500_000, 110), last)
    assert second["latency_ms"] == 5.0 and (second["read"], second["write"], second["queue"]) == (1000, 2000, 2)


def test_the_tick_count_wraps_at_32_bits() -> None:
    last: dict = {}
    disk_load.parse(_line((1 << 32) - 100_000, 50), last)
    (row,) = disk_load.parse(_line(100_000, 52), last)
    assert row["latency_ms"] == 10.0


def test_one_disk_comes_as_an_object_and_two_letters_as_one_disk() -> None:
    line = json.dumps({"disks": {"name": "1 D: E:", "idle": 100, "read": 0, "write": 0, "queue": 0, "ticks": 0, "base": 0, "freq": 1}})
    (row,) = disk_load.parse(line, {})
    assert row["letters"] == ["D", "E"] and row["busy"] == 0


def test_without_windows_nothing_is_started(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(disk_load, "POWERSHELL", tmp_path / "missing.exe")
    assert disk_load.sample() is None and disk_load._STATE["process"] is None


def test_what_each_drive_holds_comes_from_the_paths(monkeypatch) -> None:
    from types import SimpleNamespace

    from bankai.web import storage

    settings = SimpleNamespace(
        transfer=SimpleNamespace(anime_shows_dir="/mnt/g/media/shows_anime", movies_dir="/mnt/g/media/movies", shows_dir="/mnt/e/shows"),
        output=SimpleNamespace(directory="/home/x/staging"), paths=SimpleNamespace(downloads_dir="/mnt/g/qbit"),
    )
    monkeypatch.setattr(disk_load, "get_settings", lambda: settings)
    monkeypatch.setattr(storage, "_more_roots", lambda: [("manga", "Manga", "/mnt/d/manga", None)])
    assert disk_load.holds() == {"G": ["Anime library", "Movies", "qBittorrent downloads"], "E": ["Shows"], "D": ["Manga"]}


def test_now_playing_says_the_drive_and_how(monkeypatch) -> None:
    import asyncio

    import httpx

    from bankai.web import jellyfin, players

    sessions = [
        {"UserName": "malik", "Client": "ZonTV", "DeviceName": "TV", "PlayState": {"IsPaused": False, "PlayMethod": "Transcode", "PositionTicks": 600_000_000},
         "TranscodingInfo": {"IsVideoDirect": False, "TranscodeReasons": ["VideoCodecNotSupported"], "Framerate": 31.5},
         "NowPlayingItem": {"Name": "Pilot", "SeriesName": "Dogs of Berlin", "ParentIndexNumber": 1, "IndexNumber": 1,
                            "Path": "G:\\media\\shows\\Dogs of Berlin\\S01E01.mkv", "RunTimeTicks": 36_000_000_000}},
        {"UserName": "idle", "PlayState": {}},
    ]
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json=sessions))
    monkeypatch.setattr(jellyfin, "configured", lambda: True)
    monkeypatch.setattr(jellyfin, "_client", lambda: httpx.AsyncClient(transport=transport, base_url="http://jellyfin"))
    (row,), silent = asyncio.run(players.playing())
    assert silent == []
    assert row["title"] == "Dogs of Berlin S01E01 Pilot" and row["drive"] == "G" and row["method"] == "Transcode"
    assert row["path"] == "/mnt/g/media/shows/Dogs of Berlin/S01E01.mkv" and row["position_seconds"] == 60
    assert row["transcode"]["reasons"] == ["VideoCodecNotSupported"] and row["transcode"]["video_direct"] is False

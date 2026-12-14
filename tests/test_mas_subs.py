"""German subtitles for German-dubbed films and shows (web.mas_subs): which files, the fit, the pass."""

from __future__ import annotations

import asyncio
import random
from pathlib import Path

import httpx

from bankai.web import mas_subs


def _speech(total: float = 3000.0, seed: int = 3) -> tuple[list[tuple[float, float]], float, list[tuple[float, float, str]]]:
    """Silences between irregular stretches of speech, and cues on that speech."""
    rng = random.Random(seed)
    quiet, cues, t = [], [], 5.0
    while t < total - 20:
        talk = rng.uniform(1.0, 6.0)
        cues.append((t, t + talk, f"Zeile {len(cues)}"))
        gap = rng.uniform(0.5, 12.0)
        quiet.append((t + talk, t + talk + gap))
        t += talk + gap
    return [(0.0, 5.0), *quiet], total, cues


def test_a_subtitle_on_the_speech_fits_at_its_offset():
    quiet, total, cues = _speech()
    late = [(s - 14.5, e - 14.5, b) for s, e, b in cues]  # the subtitle's release starts 14.5 s later
    verdict = mas_subs.fit(quiet, total, late)
    assert verdict["ok"], verdict
    assert abs(verdict["offset"] - 14.5) < 0.2 and verdict["scale"] == 1.0


def test_a_pal_subtitle_fits_with_the_speed_change():
    quiet, total, cues = _speech()
    scale = 25 / 23.976
    pal = [(s / scale, e / scale, b) for s, e, b in cues]
    verdict = mas_subs.fit(quiet, total, pal)
    assert verdict["ok"], verdict
    assert verdict["scale"] == scale and abs(verdict["offset"]) < 0.2


def test_another_cut_is_not_taken():
    quiet, total, cues = _speech()
    half = len(cues) // 2
    cut = [(s + (30 if i > half else 0), e + (30 if i > half else 0), b) for i, (s, e, b) in enumerate(cues)]
    verdict = mas_subs.fit(quiet, total, cut)
    assert not verdict["ok"]


def test_another_film_is_not_taken():
    quiet, total, _ = _speech(seed=3)
    _, _, other = _speech(seed=9)
    assert not mas_subs.fit(quiet, total, other)["ok"]


def test_srt_ads_are_dropped_and_times_shifted():
    text = (
        "1\r\n00:00:01,000 --> 00:00:02,500\r\nAdvertise your product or brand here\r\nwww.example.org\r\n\r\n"
        "2\r\n00:00:10,000 --> 00:00:12,000\r\nHallo.\r\n\r\n"
        "3\r\n00:01:00,000 --> 00:01:02,000\r\nTry tryray.app now\r\n"
    )
    cues = mas_subs.parse_srt(text)
    assert cues == [(10.0, 12.0, "Hallo.")]
    assert mas_subs.write_srt(cues, offset=-11.0) == "1\n00:00:00,000 --> 00:00:01,000\nHallo.\n"


def test_decode_takes_the_subtitle_s_encoding():
    assert mas_subs.decode("Größe".encode("cp1252"), "CP1252") == "Größe"
    assert mas_subs.decode("Größe".encode()) == "Größe"


def _audio(lang: str) -> dict:
    return {"kind": "audio", "lang": lang, "channels": 6}


def test_targets_are_german_dubbed_files_without_german_subtitles():
    library = {
        "movies": [
            {"tmdb_id": 1, "title": "Dubbed", "files": [{"path": "/m/a.mkv"}]},
            {"tmdb_id": 2, "title": "Has subs", "files": [{"path": "/m/b.mkv"}]},
            {"tmdb_id": 3, "title": "English", "files": [{"path": "/m/c.mkv"}]},
            {"tmdb_id": None, "title": "Unknown", "files": [{"path": "/m/d.mkv"}]},
        ],
        "shows": [{"tmdb_id": 7, "title": "Show", "episodes": [
            {"path": "/s/e1.mkv", "season_number": 1, "episode": 1},
            {"path": None, "season_number": 1, "episode": 2, "missing": True},
        ]}],
    }
    inventory = {
        "/m/a.mkv": {"tracks": [_audio("eng"), _audio("ger"), {"kind": "subtitles", "lang": "eng"}]},
        "/m/b.mkv": {"tracks": [_audio("ger"), {"kind": "subtitles", "lang": "ger"}]},
        "/m/c.mkv": {"tracks": [_audio("eng")]},
        "/m/d.mkv": {"tracks": [_audio("ger")]},
        "/s/e1.mkv": {"tracks": [_audio("ger")]},
    }
    found = mas_subs.targets(library, inventory)
    assert [(row["path"], row["kind"]) for row in found] == [("/m/a.mkv", "movie"), ("/s/e1.mkv", "show")]
    assert found[1]["season"] == 1 and found[1]["episode"] == 1


def test_the_german_track_is_found_among_the_audio():
    tracks = [_audio("eng"), {"kind": "subtitles", "lang": "ger"}, _audio("tur"), {**_audio("ger"), "channels": 2}]
    assert mas_subs._audio_index(tracks) == (2, 2)


def test_the_pass_writes_a_fitted_subtitle_beside_the_film(tmp_path, monkeypatch):
    film = tmp_path / "Film (2017).mkv"
    film.write_bytes(b"x")
    quiet, total, cues = _speech()
    late = [(s - 14.5, e - 14.5, b) for s, e, b in cues]
    srt = mas_subs.write_srt(late)
    library = {"movies": [{"tmdb_id": 5, "title": "Film", "files": [{"path": str(film)}]}], "shows": []}
    inventory = {str(film): {"tracks": [_audio("ger")]}}
    queued: list = []

    from bankai.web import jellyfin, track_cleanup

    monkeypatch.setattr(track_cleanup, "load_inventory", lambda: inventory)
    monkeypatch.setattr(jellyfin, "queue", lambda paths, **_: queued.extend(paths) or 1)
    monkeypatch.setattr(mas_subs, "read_speech", lambda path, tracks: (quiet, total))

    async def imdb(http, kind, tmdb_id):
        return "1856101"
    monkeypatch.setattr(mas_subs, "imdb_id", imdb)
    monkeypatch.setattr(mas_subs, "SEARCH_PAUSE", 0.0)

    def handler(request: httpx.Request) -> httpx.Response:
        if "search" in str(request.url):
            return httpx.Response(200, json=[
                {"IDSubtitleFile": "11", "SubDownloadLink": "https://dl.example/11.gz", "MovieReleaseName": "R",
                 "SubForeignPartsOnly": "0", "SubFormat": "srt", "SubDownloadsCnt": "9"},
            ])
        import gzip
        return httpx.Response(200, content=gzip.compress(srt.encode()))

    real = httpx.AsyncClient
    monkeypatch.setattr(mas_subs.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    result = asyncio.run(mas_subs.run(library))
    assert result["added"] == 1 and result["downloaded"] == 1, result
    side = tmp_path / "Film (2017).de.srt"
    last = mas_subs.parse_srt(side.read_text(encoding="utf-8"))[-1]
    assert abs(last[0] - cues[-1][0]) < 0.2  # back on the film's own time
    assert queued == [film]
    assert mas_subs.overview()["added"] == 1
    # Done: the next pass leaves it alone.
    assert asyncio.run(mas_subs.run(library))["waiting"] == 0


def test_a_bot_check_stops_downloads_for_hours(tmp_path, monkeypatch):
    film = tmp_path / "Film.mkv"
    film.write_bytes(b"x")
    quiet, total, _ = _speech()
    library = {"movies": [{"tmdb_id": 5, "title": "Film", "files": [{"path": str(film)}]}], "shows": []}
    from bankai.web import track_cleanup

    monkeypatch.setattr(track_cleanup, "load_inventory", lambda: {str(film): {"tracks": [_audio("ger")]}})
    monkeypatch.setattr(mas_subs, "read_speech", lambda path, tracks: (quiet, total))

    async def imdb(http, kind, tmdb_id):
        return "1"
    monkeypatch.setattr(mas_subs, "imdb_id", imdb)
    monkeypatch.setattr(mas_subs, "SEARCH_PAUSE", 0.0)

    def handler(request: httpx.Request) -> httpx.Response:
        if "search" in str(request.url):
            return httpx.Response(200, json=[{"IDSubtitleFile": "1", "SubDownloadLink": "https://dl.example/1.gz"}])
        return httpx.Response(401, text="<html>not a bot</html>")

    real = httpx.AsyncClient
    monkeypatch.setattr(mas_subs.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    result = asyncio.run(mas_subs.run(library))
    assert "refused" in result["error"]
    assert mas_subs.overview()["blocked_until"]
    assert not Path(f"{film.with_suffix('')}.de.srt").exists()


def test_bluray_and_web_releases_are_tried_before_dvd_ones(monkeypatch):
    rows = [
        {"IDSubtitleFile": "1", "SubDownloadLink": "a", "MovieReleaseName": "Film.1957.DVDRip.XviD", "SubDownloadsCnt": "900"},
        {"IDSubtitleFile": "2", "SubDownloadLink": "b", "MovieReleaseName": "Film.1957.720p.BluRay.x264", "SubDownloadsCnt": "50"},
        {"IDSubtitleFile": "3", "SubDownloadLink": "c", "MovieReleaseName": "Film.1957.1080p.BluRay", "SubDownloadsCnt": "70",
         "SubForeignPartsOnly": "1"},
    ]
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json=rows))

    async def go():
        async with httpx.AsyncClient(transport=transport) as http:
            return await mas_subs.search_opensubtitles(http, "50083")

    assert [c["id"] for c in asyncio.run(go())] == ["2", "1", "3"]


def test_a_subtitle_downloaded_once_is_not_downloaded_again():
    candidate = {"source": "opensubtitles", "id": "77", "link": "https://dl.example/77.gz", "encoding": None}
    calls: list = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url)
        import gzip
        return httpx.Response(200, content=gzip.compress(b"1\n00:00:01,000 --> 00:00:02,000\nHallo\n"))

    async def twice():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return [await mas_subs.download(http, candidate) for _ in range(2)]

    first, second = asyncio.run(twice())
    assert first == second and len(calls) == 1

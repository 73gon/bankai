"""Replace in the Movies & Shows review: the new file is checked, swapped in, and the old one kept a week."""

from __future__ import annotations

import time
from pathlib import Path

import pytest

from bankai.processor import direct as job
from bankai.web import direct, file_probe, kept_files


@pytest.fixture
def library(tmp_path, monkeypatch):
    folders = {"movies": [tmp_path / "g" / "movies", tmp_path / "g" / "movies_en", tmp_path / "e" / "movies"],
               "shows": [tmp_path / "g" / "shows"]}
    for paths in folders.values():
        for path in paths:
            path.mkdir(parents=True)
    monkeypatch.setattr("bankai.web.track_cleanup.roots", lambda scope: [str(p) for p in folders.get(scope, [])])
    monkeypatch.setattr(direct, "audio_languages", lambda path, probe=True: ["ger|"])
    monkeypatch.setattr(direct, "has_german", lambda path, release_title="", probe=True: True)
    monkeypatch.setattr(file_probe, "read", lambda path: {"duration": 6000.0})
    return tmp_path


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def _swap(library, source: Path, destination: Path, old: list[Path]):
    return job._swap_in(source, destination, old, title="Dune (2021)", release="Dune.2160p", start=0, end=100,
                        roots=[Path(row["root"]) for row in direct.targets()])


def test_the_new_file_goes_in_and_the_old_one_comes_back_when_asked(library):
    folder = library / "g" / "movies" / "Dune Part One (2021)"
    old = _write(folder / "Dune Part One (2021).mkv", "old")
    subtitles = _write(folder / "Dune Part One (2021).de.srt", "old subtitles")
    poster = _write(folder / "poster.jpg", "poster")
    source = _write(library / "g" / "dl" / "Dune.mkv", "new")
    _swap(library, source, old, [old])
    assert old.read_text() == "new" and not subtitles.exists() and poster.exists()
    [kept] = kept_files.listing()
    assert kept["title"] == "Dune (2021)" and kept["until"] - time.time() > 6 * 86400
    # Nothing of it inside a library folder.
    assert [path.name for path in (library / "g" / "movies").rglob("*.mkv")] == ["Dune Part One (2021).mkv"]

    kept_files.restore(kept["id"])
    assert old.read_text() == "old" and subtitles.read_text() == "old subtitles"
    # What replaced it is kept now, so nothing is lost by changing one's mind.
    [again] = kept_files.listing()
    assert Path(kept_files.load()[again["id"]]["moves"][0][1]).read_text() == "new"


def test_an_mkv_in_place_of_an_mp4_of_the_same_name(library):
    old = _write(library / "g" / "movies" / "Film (2020)" / "Film (2020).mp4", "old")
    source = _write(library / "g" / "dl" / "Film.mkv", "new")
    _swap(library, source, old.with_suffix(".mkv"), [old])
    assert old.with_suffix(".mkv").read_text() == "new" and not old.exists()


def test_the_older_replace_no_longer_deletes_the_file_it_just_put_in(tmp_path):
    old = _write(tmp_path / "Film (2020)" / "Film (2020).mp4", "old")
    new = _write(tmp_path / "Film (2020)" / "Film (2020).mkv", "new")
    direct.remove_with_sidecars(old, stop=tmp_path, keep=new)
    assert new.exists() and not old.exists()


def test_a_german_copy_for_an_english_one_leaves_no_empty_folder(library):
    old = _write(library / "g" / "movies_en" / "Film (2020)" / "Film (2020).mkv", "old")
    _write(old.parent / "poster.jpg", "poster")
    source = _write(library / "g" / "dl" / "Film.mkv", "new")
    destination = library / "g" / "movies" / "Film (2020)" / "Film (2020).mkv"
    _swap(library, source, destination, [old])
    assert destination.read_text() == "new" and not old.parent.exists() and (library / "g" / "movies_en").is_dir()


def test_a_swap_that_fails_leaves_everything_as_it_was(library, monkeypatch):
    old = _write(library / "g" / "movies" / "Film (2020)" / "Film (2020).mkv", "old")
    blocked = _write(library / "g" / "movies" / "Film (2020)" / "Film (2020).de.forced.ass", "x")
    source = _write(library / "g" / "dl" / "new.mkv", "new")
    with pytest.raises(FileExistsError):
        kept_files.swap([old], [(source, blocked)], root=library / "g" / "movies", title="Film", release="r")
    assert old.read_text() == "old" and source.exists() and kept_files.load() == {}


def test_a_swap_cut_off_half_way_is_taken_back(library):
    root = library / "g" / "movies"
    old = root / "Film (2020)" / "Film (2020).mkv"
    old.parent.mkdir()
    aside = _write(kept_files.folder(root) / "abc" / "000" / "Film (2020).mkv", "old")
    kept_files._change("abc", {"at": time.time() - 3600, "title": "Film", "release": "r", "state": "moving",
                               "moves": [[str(old), str(aside)]], "new": [str(old)], "bytes": 3})
    assert kept_files.tidy()["mended"] == 1
    assert old.read_text() == "old" and kept_files.load() == {}


def test_after_a_week_the_old_file_goes_but_not_when_its_replacement_is_missing(library):
    old = _write(library / "g" / "movies" / "Film (2020)" / "Film (2020).mkv", "old")
    source = _write(library / "g" / "dl" / "new.mkv", "new")
    _swap(library, source, old, [old])
    [row] = kept_files.load().values()
    aside = Path(row["moves"][0][1])
    assert kept_files.tidy(time.time() + 6 * 86400)["deleted"] == 0
    old.unlink()
    assert kept_files.tidy(time.time() + 8 * 86400)["deleted"] == 0 and aside.exists()
    old.write_text("new")
    assert kept_files.tidy(time.time() + 8 * 86400)["deleted"] == 1
    assert not aside.exists() and old.read_text() == "new" and kept_files.listing() == []


@pytest.mark.parametrize(
    ("german", "new", "why"),
    [(True, 6000, None), (True, 6200, None), (True, 5760, None), (True, 7500, None),
     (False, 6000, "no German audio"), (True, 3000, "runs 50 minutes"), (True, 12000, "runs 200 minutes")],
)
def test_only_a_file_that_fits_takes_the_place_of_the_librarys(library, monkeypatch, german, new, why):
    monkeypatch.setattr(direct, "has_german", lambda path, release_title="", probe=True: german)
    monkeypatch.setattr(file_probe, "read", lambda path: {"duration": new if path.name == "new.mkv" else 6000})
    found = job.unfit(Path("/dl/new.mkv"), [Path("/lib/old.mkv")])
    assert found is None if why is None else why in found


def test_a_file_that_does_not_fit_is_left_out_and_the_old_one_stays(library, monkeypatch):
    old = _write(library / "g" / "movies" / "Film (2020)" / "Film (2020).mkv", "old")
    source = _write(library / "g" / "dl" / "Film.2020.mkv", "new")
    monkeypatch.setattr(job, "unfit", lambda source, old, any_language=False: "it has no German audio")
    by_language = {"German": direct.target(str(library / "g" / "movies"), "movie"), "English": direct.target(str(library / "g" / "movies_en"), "movie")}
    placed, left, replaces = job._by_language(
        [source], release_title="Film.2020.German", kind="movie", by_language=by_language, title="Film", year=2020,
        season=None, only=None, names=(), replace_paths=(old,), keep_old=True,
    )
    assert placed == [] and replaces == {} and "no German audio" in left[0][1]


def test_replace_goes_into_the_folder_the_file_is_in_whatever_tmdb_calls_it(library, monkeypatch):
    """Dune is "Dune Part One (2021)" on E:, and its English-only neighbour would go to the German folder."""
    from fastapi.testclient import TestClient

    from bankai.web import app as app_mod
    from bankai.web import jobs as webjobs
    from bankai.web import mas_owned, mas_releases

    old = _write(library / "e" / "movies" / "Dune Part One (2021)" / "Dune Part One (2021).mkv", "old")
    mas_releases._write({"releases": {"r": {
        "id": "r", "title": "Dune.2021.2160p.GER.H265", "size_bytes": 70 * 10**9, "status": "review", "kind": "movie", "key": "k",
        "seeders": 5, "magnet_uri": "magnet:?xt=urn:btih:aa", "guess": {"title": "Dune", "year": 2021}}},
        "matches": {"k": {"tmdb_id": 438631, "name": "Dune", "year": 2021, "german_title": "Dune"}}})
    monkeypatch.setattr(mas_owned, "library", lambda: {("movie", 438631): [{
        "path": str(old), "root": str(library / "e" / "movies"), "size": 3 * 10**10, "duration": 9300, "codec": "hevc",
        "quality": "2160p", "hdr": "HDR10", "german": True, "languages": ["ger"], "season": None, "episodes": []}]})
    asked = {}
    monkeypatch.setattr(webjobs, "enqueue", lambda **kw: asked.update(kw) or {"id": "job"})
    client = TestClient(app_mod.create_app())

    assert client.post("/api/mas/review/r/download").status_code == 409  # there already: Replace, not a second copy
    assert asked == {}
    assert client.post("/api/mas/review/r/download?replace=true").json()["id"] == "job"
    args = asked["args"]

    def value(option):
        return args[args.index(option) + 1]

    assert value("--title") == "Dune Part One" and value("--year") == "2021"
    assert value("--root-german") == str(library / "e" / "movies")
    assert value("--replace-path") == str(old) and "--keep-old" in args
    placed, _left = direct.placements([Path("/dl/x.mkv")], kind="movie", root=Path(value("--root-german")), title=value("--title"), year=2021)
    assert placed[0][1] == old
    assert mas_releases.load()["releases"]["r"]["status"] == "queued"
    old.unlink()
    mas_releases._set(["r"], status="review")
    assert client.post("/api/mas/review/r/download?replace=true").status_code == 409

"""NFO files of films and shows (web/mas_nfo.py): from the index, only what is bankai's own."""

from __future__ import annotations

import sqlite3
from xml.etree import ElementTree

import pytest

from bankai.web import library_index, mas_artwork, mas_nfo


@pytest.fixture
def library(tmp_path, monkeypatch):
    index = tmp_path / "library.db"
    monkeypatch.setattr(library_index, "path", lambda: index)
    monkeypatch.setattr(mas_nfo, "_store", lambda: tmp_path / "mas_nfo.json")
    monkeypatch.setattr(mas_artwork, "_ROOT_LANGUAGES", {})
    with library_index._writer() as db:
        movies, shows = tmp_path / "movies", tmp_path / "shows_en"
        put = lambda table, **row: library_index._insert(db, table, row)  # noqa: E731
        put("titles", id="tmdb:movie:1", kind="movie", library="movies", name="The Wave", tmdb_id=1, imdb_id="tt1", year=2008,
            age_rating="FSK-12", genres='["Drama", "Thriller"]', keywords='["school"]', collection_name="A & B Filmreihe", added_at="2026-03-28T22:09:31Z")
        put("titles", id="tmdb:movie:2", kind="movie", library="movies", name="Two", tmdb_id=2)
        put("titles", id="tmdb:tv:3", kind="show", library="shows", name="Show", tmdb_id=3)
        put("titles", id="anime:4", kind="show", library="anime", name="Anime")
        put("title_text", title_id="tmdb:movie:1", lang="de", title="Die Welle", plot="Böse\x0b <Zeichen> & mehr")
        put("title_text", title_id="tmdb:movie:1", lang="en", title="The Wave", plot="plot", tagline="Only here")
        put("people", title_id="tmdb:movie:1", ord=0, role="director", name="D")
        put("people", title_id="tmdb:movie:1", ord=1, role="cast", name="A", character="R", tmdb_person_id=77)
        put("people", title_id="tmdb:movie:1", ord=2, role="creator", name="C")
        put("seasons", id="tmdb:tv:3:s1", title_id="tmdb:tv:3", number=1, name_en="Season 1", name_de="Staffel 1")
        put("episodes", id="tmdb:tv:3:s1e2", title_id="tmdb:tv:3", season=1, number=2, number_last=3, air_date="2020-01-02")
        put("episode_text", episode_id="tmdb:tv:3:s1e2", lang="en", title="Second")
        for path, title, episode, root in (
            (movies / "Wave (2008)" / "wave.mkv", "tmdb:movie:1", None, movies), (movies / "two.v2.mkv", "tmdb:movie:2", None, movies),
            (shows / "Show" / "Season 01" / "Show S01E02-E03.mkv", "tmdb:tv:3", "tmdb:tv:3:s1e2", shows),
        ):
            path.parent.mkdir(parents=True, exist_ok=True)
            put("files", path=str(path), title_id=title, episode_id=episode, root=str(root))
        db.execute("COMMIT") if db.in_transaction else None
    return tmp_path


def test_a_film_in_its_folders_language_is_valid_and_complete(library) -> None:
    ((path, text),) = mas_nfo.plan("tmdb:movie:1").items()
    assert path == library / "movies" / "Wave (2008)" / "movie.nfo"
    root = ElementTree.fromstring(text.encode())
    said = {tag: root.findtext(tag) for tag in ("title", "plot", "tagline", "mpaa", "dateadded", "set/name", "director", "actor/role", "actor/tmdbid", "credits", "tag")}
    assert root.tag == "movie" and said == {
        "title": "Die Welle", "plot": "Böse <Zeichen> & mehr", "tagline": None, "mpaa": "FSK-12",
        "dateadded": "2026-03-28T22:09:31Z", "set/name": "A & B Filmreihe", "director": "D", "actor/role": "R",
        "actor/tmdbid": "77", "credits": "C", "tag": "school"}
    assert [genre.text for genre in root.iter("genre")] == ["Drama", "Thriller"]
    assert {item.get("type"): (item.text, item.get("default")) for item in root.iter("uniqueid")} == {"tmdb": ("1", "true"), "imdb": ("tt1", None)}


def test_a_film_loose_in_the_root_is_named_after_its_file(library) -> None:
    assert list(mas_nfo.plan("tmdb:movie:2")) == [library / "movies" / "two.v2.nfo"]


def test_a_show_its_season_and_a_double_episode(library) -> None:
    files = {path.name: ElementTree.fromstring(text.encode()) for path, text in mas_nfo.plan("tmdb:tv:3").items()}
    assert set(files) == {"tvshow.nfo", "season.nfo", "Show S01E02-E03.nfo"}
    assert files["season.nfo"].findtext("title") == "Season 1"
    episode = files["Show S01E02-E03.nfo"]
    assert [episode.findtext(tag) for tag in ("title", "season", "episode", "episodenumberend")] == ["Second", "1", "2", "3"]


def test_anime_and_unknown_titles_are_refused(library) -> None:
    for title in ("anime:4", "tmdb:movie:99"):
        with pytest.raises(KeyError):
            mas_nfo.plan(title)


def test_only_changes_are_written_and_never_over_somebody_elses(library) -> None:
    files = mas_nfo.plan("tmdb:movie:1")
    (path,) = files
    assert mas_nfo.write(files)["written"] == [str(path)]
    assert mas_nfo.write(files)["same"] == [str(path)]
    assert mas_nfo.write({path: "<movie>new</movie>"})["written"] == [str(path)]
    path.write_text("<movie>by hand</movie>")
    assert mas_nfo.write(files)["left"] == [str(path)] and "by hand" in path.read_text()
    foreign = library / "movies" / "two.v2.nfo"
    foreign.write_text("release notes")
    assert mas_nfo.write(mas_nfo.plan("tmdb:movie:2"))["left"] == [str(foreign)]
    assert not list(library.rglob("*.tmp"))


def test_no_folder_is_made_for_a_title_that_moved(library) -> None:
    gone = library / "movies" / "Gone" / "movie.nfo"
    assert mas_nfo.write({gone: "x"})["failed"] == [str(gone)] and not gone.parent.exists()


def test_the_index_is_only_read(library) -> None:
    before = sqlite3.connect(library / "library.db").execute("SELECT COUNT(*) FROM changes").fetchone()
    mas_nfo.plan("tmdb:tv:3")
    assert sqlite3.connect(library / "library.db").execute("SELECT COUNT(*) FROM changes").fetchone() == before

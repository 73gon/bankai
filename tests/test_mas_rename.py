"""A Movies & Shows title matched by hand takes its name on disk, as a download of it would."""

from __future__ import annotations

from pathlib import Path

import pytest

from bankai.web import mas_rename


def _touch(path: Path, data: bytes = b"x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


@pytest.fixture()
def quiet(monkeypatch: pytest.MonkeyPatch):
    """Nothing of bankai's own records or Jellyfin to tell in a test; nothing being rewritten."""
    from bankai.web import library_moves

    monkeypatch.setattr(library_moves, "_busy_paths", lambda: [])
    monkeypatch.setattr(mas_rename, "_follow", lambda renamed: None)
    monkeypatch.setattr(mas_rename, "_refresh", lambda roots, changed: None)


def test_a_film_folder_and_its_file_take_the_title_s_name(tmp_path: Path, quiet) -> None:
    root = tmp_path / "movies"
    film = _touch(root / "wrong.name.2009.1080p" / "wrong.name.2009.1080p.mkv", b"x" * 100)
    subtitle = _touch(root / "wrong.name.2009.1080p" / "wrong.name.2009.1080p.en.srt")
    extra = _touch(root / "wrong.name.2009.1080p" / "Featurettes" / "making of.mkv", b"x" * 10)

    result = mas_rename.apply("movie", [film, extra], [root], "Avatar", 2009)

    folder = root / "Avatar (2009)"
    assert (folder / "Avatar (2009).mkv").read_bytes() == b"x" * 100
    assert (folder / "Avatar (2009).en.srt").exists()
    assert (folder / "Featurettes" / "making of.mkv").exists()  # the extra came along with its folder
    assert not (root / "wrong.name.2009.1080p").exists() and not subtitle.exists()
    assert result["folders"] == ["Avatar (2009)"] and result["journal"]

    back = mas_rename.undo(Path(result["journal"]), [root])
    assert back["undone"] == result["moved"]
    assert film.read_bytes() == b"x" * 100 and subtitle.exists() and extra.exists()
    assert not folder.exists()


def test_a_show_s_episodes_go_into_seasons_under_its_name(tmp_path: Path, quiet) -> None:
    root = tmp_path / "shows"
    first = _touch(root / "the office" / "The.Office.S01E01.720p.mkv")
    second = _touch(root / "the office" / "The.Office.S02E03.720p.mkv")
    bonus = _touch(root / "the office" / "Bloopers.mkv")

    result = mas_rename.apply("show", [first, second, bonus], [root], "The Office", 2005)

    show = root / "The Office (2005)"
    assert (show / "Season 01" / "The Office - S01E01.mkv").exists()
    assert (show / "Season 02" / "The Office - S02E03.mkv").exists()
    assert (show / "Bloopers.mkv").exists()  # no episode in its name: stays, with the folder
    assert any("Bloopers" in line for line in result["left"])


def test_nothing_is_written_over(tmp_path: Path, quiet) -> None:
    """A folder of the new name there already: the files move in one by one, never over one there."""
    root = tmp_path / "movies"
    there = _touch(root / "Avatar (2009)" / "Avatar (2009).mkv", b"theirs")
    film = _touch(root / "avatar" / "avatar.mkv", b"mine")

    result = mas_rename.apply("movie", [film], [root], "Avatar", 2009)

    assert there.read_bytes() == b"theirs" and film.read_bytes() == b"mine"
    assert result["moved"] == 0 and result["skipped"]


def test_a_title_being_rewritten_is_left_alone(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, quiet) -> None:
    from bankai.web import library_moves

    root = tmp_path / "movies"
    film = _touch(root / "avatar" / "avatar.mkv")
    monkeypatch.setattr(library_moves, "_busy_paths", lambda: [str(film)])
    with pytest.raises(ValueError, match="being rewritten"):
        mas_rename.apply("movie", [film], [root], "Avatar", 2009)
    assert film.exists()


def test_a_film_with_no_year_is_named_by_its_title_alone(tmp_path: Path, quiet) -> None:
    root = tmp_path / "movies"
    film = _touch(root / "avatar" / "avatar.mkv")
    mas_rename.apply("movie", [film], [root], "Avatar", None)
    assert (root / "Avatar" / "Avatar.mkv").exists()  # not "Avatar (unknown).mkv"

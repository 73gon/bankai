"""manga_contents: which chapters each archive holds, and what is read again when."""



def test_a_checked_folder_s_archives_are_trusted_without_a_stat_each(tmp_path, monkeypatch) -> None:
    """12,000 stats over 9p made the library's first build after a restart take two minutes."""
    import os
    import zipfile

    from bankai.web import manga_contents

    folder = tmp_path / "Series"
    folder.mkdir()
    book = folder / "Vol 01.cbz"
    with zipfile.ZipFile(book, "w") as archive:
        archive.writestr("c001 (v01)/001.jpg", b"x")
    first = manga_contents.chapters([book])
    assert first[str(book)]
    # The folder unchanged: the archive is not looked at again.
    real_stat = type(book).stat
    looked: list[str] = []
    def stat(self, *args, **kwargs):
        if self.suffix == ".cbz":
            looked.append(self.name)
        return real_stat(self, *args, **kwargs)

    monkeypatch.setattr(type(book), "stat", stat)
    assert manga_contents.chapters([book]) == first and looked == []
    # A book added: the folder's time moves and its archives are checked again.
    (folder / "Vol 02.cbz").write_bytes(b"")
    os.utime(folder, ns=(os.stat(folder).st_atime_ns, os.stat(folder).st_mtime_ns + 10**9))
    manga_contents.chapters([book])
    assert "Vol 01.cbz" in looked
    # bankai's own change: forgotten, checked again whatever the time says.
    looked.clear()
    manga_contents.chapters([book])
    assert looked == []
    manga_contents.forget(folder)
    manga_contents.chapters([book])
    assert looked == ["Vol 01.cbz"]

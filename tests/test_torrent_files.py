"""The German review's torrents' files, read ahead (web.torrent_files) and used by the magnet preview."""

from __future__ import annotations

import asyncio

from bankai.web import magnet_preview, torrent_files

HASH = "b" * 40
MAGNET = f"magnet:?xt=urn:btih:{HASH}&dn=Show"


def test_a_nekobt_release_is_read_from_its_api_and_kept_by_hash(monkeypatch):
    asked = []

    async def nekobt(source_id):
        asked.append(source_id)
        return {"name": "Show S01", "files": [{"path": "Show S01/Show - 01.mkv", "length": 5}], "private": False}

    async def swarm(magnet):
        raise AssertionError("a nekobt release needs no swarm")

    monkeypatch.setattr(torrent_files, "_from_nekobt", nekobt)
    monkeypatch.setattr(torrent_files, "_from_swarm", swarm)
    row = {"source": "nekobt", "source_id": "42", "info_hash": HASH, "magnet_uri": MAGNET, "found_at": 1}
    assert asyncio.run(torrent_files.prefetch([row])) == {"files_read": 1, "files_failed": 0}
    assert torrent_files.metadata(HASH)["info"]["files"][0]["path"] == "Show S01/Show - 01.mkv"
    # Known now: neither the pass nor the check reads it again.
    asyncio.run(torrent_files.prefetch([row]))
    asyncio.run(torrent_files.fetch(row))
    assert asked == ["42"]


def test_a_failure_waits_before_it_is_tried_again(monkeypatch):
    calls = []

    async def swarm(magnet):
        calls.append(magnet)
        raise RuntimeError("no peer answered")

    monkeypatch.setattr(torrent_files, "_from_swarm", swarm)
    row = {"source": "nyaa", "info_hash": HASH, "magnet_uri": MAGNET, "found_at": 1}
    assert asyncio.run(torrent_files.prefetch([row]))["files_failed"] == 1
    asyncio.run(torrent_files.prefetch([row]))
    assert len(calls) == 1
    asyncio.run(torrent_files.fetch(row, again=True))
    assert len(calls) == 2


def test_the_preview_answers_from_a_kept_list_without_the_swarm(monkeypatch):
    torrent_files._save({HASH: {"name": "Show S01", "files": [{"path": "Show S01/Show - 03.mkv", "length": 7}], "at": 1}})

    async def swarm(magnet, **kwargs):
        raise AssertionError("asked the swarm")

    monkeypatch.setattr(magnet_preview, "metadata", swarm)
    monkeypatch.setattr(magnet_preview, "known", lambda info_hash: None)
    result = asyncio.run(magnet_preview.preview(MAGNET, ["/lib/Show - S01E03.mkv"], "anime"))
    assert result["pending"] is False
    assert result["files"][0]["replaces"] == "Show - S01E03.mkv"


def test_a_swarm_answer_is_kept_for_the_next_preview(monkeypatch):
    async def swarm(magnet, **kwargs):
        return {"info": {"name": "Show", "files": [{"path": "Show - 01.mkv", "length": 3}]}}

    monkeypatch.setattr(magnet_preview, "metadata", swarm)
    monkeypatch.setattr(magnet_preview, "known", lambda info_hash: None)
    asyncio.run(magnet_preview.preview(MAGNET, [], "anime"))
    assert torrent_files.metadata(HASH)["info"]["files"] == [{"path": "Show - 01.mkv", "length": 3}]


def test_videos_numbered_another_way_are_paired_in_order_with_the_ticked_files():
    """BLEACH TYBW's torrent says S01E42-E43; the library calls them S04E02-E03."""
    files = [{"path": "B/BLEACH.S01E43.mkv", "size": 1}, {"path": "B/BLEACH.S01E42.mkv", "size": 1}, {"path": "B/subs.ass", "size": 1}]
    rows = magnet_preview.plan(files, ["/lib/BLEACH - S04E02.mkv", "/lib/BLEACH - S04E03.mkv"], "anime")
    taken = {row["name"]: row["replaces"] for row in rows if row.get("replaces")}
    assert taken == {"BLEACH.S01E42.mkv": "BLEACH - S04E02.mkv", "BLEACH.S01E43.mkv": "BLEACH - S04E03.mkv"}

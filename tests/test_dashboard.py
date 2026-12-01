"""The dashboard: lanes of workers, what is due, what arrived lately."""

from __future__ import annotations

from bankai.web import dashboard

NOW = 1_800_000_000.0


def _build(**overrides):
    parts = {
        "mas_rows": [],
        "anime_rows": [],
        "operations": [],
        "automation": {"alive": True, "running": False, "activity": {}},
        "passes": [],
        "torrents": [],
        "download_slots": 3,
        "pipeline_slots": 1,
        "publish_slots": 2,
        "retry_pending": None,
        "recent": {"mas": [], "anime": []},
        "now": NOW,
    }
    parts.update(overrides)
    return dashboard.build(**parts)


def _lane(board, key):
    return next(lane for lane in board["lanes"] if lane["key"] == key)


def test_each_slot_is_a_worker_busy_or_idle():
    board = _build(
        mas_rows=[
            {"id": "a", "title": "Heat (1995)", "status": "running", "step_label": "Syncing", "overall_percent": 60},
            {"id": "b", "title": "Ronin (1998)", "status": "queued", "pending": True, "queue_position": 1},
        ],
        anime_rows=[
            {"id": "c", "title": "Frieren S01E05", "status": "running", "step_label": "Publishing"},
            {"id": "d", "title": "Oshi no Ko 01", "status": "queued", "pending": True, "phase": "complete", "updated_at": 5},
            {"id": "e", "title": "Oshi no Ko 02", "status": "queued", "pending": True, "phase": "downloading"},
        ],
    )
    pipelines = _lane(board, "pipelines")
    assert [worker["busy"] for worker in pipelines["workers"]] == [True]
    assert pipelines["workers"][0]["task"]["detail"] == "Syncing"
    assert pipelines["workers"][0]["task"]["percent"] == 60
    publishing = _lane(board, "publishing")
    assert [worker["busy"] for worker in publishing["workers"]] == [True, False]
    due = {group["lane"]: group for group in board["due"]}
    assert [item["title"] for item in due["pipelines"]["items"]] == ["Ronin (1998)"]
    assert [item["title"] for item in due["publishing"]["items"]] == ["Oshi no Ko 01"]
    assert due["backlog"]["items"][0]["count"] == 1
    assert board["summary"]["due_total"] == 3


def test_more_running_than_slots_shows_every_one():
    rows = [{"id": str(n), "title": f"Job {n}", "status": "running"} for n in range(3)]
    assert len(_lane(_build(mas_rows=rows), "pipelines")["workers"]) == 3


def test_the_automation_says_what_it_is_checking():
    board = _build(
        automation={
            "alive": True,
            "running": True,
            "activity": {"phase": "Checking releases", "done": 5, "total": 20, "current": "[Erai-raws] X - 01"},
        }
    )
    worker = _lane(board, "automation")["workers"][0]
    assert worker["busy"]
    assert worker["task"]["title"] == "Checking releases (5 of 20)"
    assert worker["task"]["detail"] == "[Erai-raws] X - 01"
    assert worker["task"]["percent"] == 25


def test_a_worker_that_is_not_reporting_is_down():
    board = _build(automation={"alive": False, "running": True})
    assert _lane(board, "automation")["state"] == "down"
    assert board["summary"]["automation"] == "down"


def test_downloads_fill_qbittorrents_slots_fastest_first():
    board = _build(
        torrents=[
            {"hash": "1", "name": "slow", "state": "downloading", "dlspeed": 10, "progress": 0.5},
            {"hash": "2", "name": "fast", "state": "downloading", "dlspeed": 5_000_000, "progress": 0.1},
            {"hash": "3", "name": "waiting", "state": "queuedDL"},
        ]
    )
    workers = _lane(board, "downloads")["workers"]
    assert [worker["task"]["title"] if worker["task"] else None for worker in workers] == ["fast", "slow", None]
    assert workers[0]["task"]["detail"] == "4.8 MiB/s"


def test_scheduled_passes_list_the_running_one_first():
    board = _build(
        passes=[
            {"label": "Check the libraries", "every_seconds": 60, "due_at": NOW + 30, "running": False},
            {"label": "Publish finished downloads", "every_seconds": 20, "due_at": NOW + 5, "running": True},
        ],
        automation={"alive": True, "running": False, "next_cycle_at": NOW + 400},
    )
    scheduled = next(group for group in board["due"] if group["lane"] == "scheduled")["items"]
    assert [item["title"] for item in scheduled] == [
        "Publish finished downloads",
        "Check the libraries",
        "Anime automation cycle",
    ]
    assert scheduled[1]["detail"] == "Every minute"
    assert _lane(board, "scheduler")["workers"][0]["busy"]


def _file(series: str, name: str, mtime: float, root: str = "/lib") -> dict:
    return {"series": series, "name": name, "mtime": mtime, "root": root}


def test_recent_episodes_of_a_show_are_one_addition():
    files = [
        _file("Frieren", "Frieren - S01E05.mkv", NOW - 10),
        _file("Frieren", "Frieren - S01E04.mkv", NOW - 20),
        _file("Frieren", "Frieren - S01E01.mkv", NOW - 30 * 86400),  # long before: not this addition
        _file("Bleach", "Bleach - S02E01.mkv", NOW - 15),
    ]
    cards = {"Frieren": {"key": "Frieren", "title": "Frieren: Beyond Journey's End", "poster_url": "/p/1"}}
    rows = dashboard.recent_additions(files, cards, kind="show", href="/a/library")
    assert [row["title"] for row in rows] == ["Frieren: Beyond Journey's End", "Bleach"]
    assert rows[0]["count"] == 2
    assert rows[0]["episode_label"] == "S01E04-E05"
    assert rows[0]["poster_url"] == "/p/1"
    assert rows[1]["episode_label"] == "S02E01"


def test_files_encoded_again_are_additions_marked_and_dated_when_encoded():
    files = [
        {**_file("Bleach", "Bleach - S01E05.mkv", NOW - 30 * 86400), "path": "/lib/Bleach/Bleach - S01E05.mkv"},
        {**_file("Bleach", "Bleach - S01E06.mkv", NOW - 30 * 86400), "path": "/lib/Bleach/Bleach - S01E06.mkv"},
        {**_file("Frieren", "Frieren - S01E01.mkv", NOW - 30 * 86400), "path": "/lib/Frieren/Frieren - S01E01.mkv"},
    ]
    times = {"/lib/Bleach/Bleach - S01E05.mkv": NOW - 20, "/lib/Bleach/Bleach - S01E06.mkv": NOW - 10}

    rows = dashboard.recent_additions(dashboard.encodes(files, times), {}, kind="show", href="/a/library", encoded=True)
    episodes = dashboard.recent_episodes(dashboard.encodes(files, times), {}, href="/a/library", encoded=True)

    assert [(row["title"], row["episode_label"], row["added_at"], row["encoded"]) for row in rows] == [("Bleach", "S01E05-E06", NOW - 10, True)]
    assert rows[0]["key"] == "encoded:Bleach"
    assert [(row["episode_label"], row["encoded"]) for row in episodes] == [("S01E06", True), ("S01E05", True)]


def test_recent_additions_stop_at_the_limit():
    files = [_file(f"Movie {n}", f"Movie {n}.mkv", NOW - n) for n in range(30)]
    rows = dashboard.recent_additions(files, {}, kind="movie", href="/mas/library", limit=5)
    assert [row["title"] for row in rows] == [f"Movie {n}" for n in range(5)]
    assert rows[0]["episode_label"] is None


def test_the_dashboard_endpoint_answers(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from bankai.config import reset_settings_cache
    from bankai.web.app import create_app

    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "state"))
    monkeypatch.setenv("BANKAI_QBITTORRENT__URL", "http://127.0.0.1:9")
    reset_settings_cache()
    with TestClient(create_app()) as client:
        body = client.get("/api/dashboard").json()
    assert {lane["key"] for lane in body["lanes"]} >= {"pipelines", "publishing", "automation"}
    assert body["summary"]["workers_total"] >= 3
    assert set(body["recent"]) == {"mas", "mas_episodes", "anime", "anime_episodes", "manga"}
    reset_settings_cache()


def test_slow_torrents_run_outside_qbittorrents_slots():
    board = _build(
        download_slots=2,
        slow_threshold=50 * 1024,
        torrents=[
            {"hash": "1", "name": "fast", "state": "downloading", "dlspeed": 5_000_000},
            {"hash": "2", "name": "stalled", "state": "stalledDL", "dlspeed": 0},
            {"hash": "3", "name": "crawling", "state": "downloading", "dlspeed": 10},
        ],
    )
    lane = _lane(board, "downloads")
    assert [worker["name"] for worker in lane["workers"]] == ["Slot 1", "Slot 2", "Slow", "Slow"]
    assert lane["busy"] == 1  # only "fast" takes a slot
    assert lane["note"].startswith("+2 slow")
    assert board["summary"]["workers_total"] == sum(
        len([w for w in other["workers"] if not w.get("extra")]) for other in board["lanes"]
    )


def test_recent_episodes_are_one_row_each():
    files = [
        _file("Frieren", "Frieren - S01E05.mkv", NOW - 10),
        _file("Frieren", "Frieren - S01E04.mkv", NOW - 20),
    ]
    rows = dashboard.recent_episodes(files, {}, href="/a/library")
    assert [row["episode_label"] for row in rows] == ["S01E05", "S01E04"]
    assert rows[0]["kind"] == "episode"


def test_an_idle_pass_says_when_it_ran_and_what_it_did():
    board = _build(
        passes=[
            {
                "name": "anime_metadata",
                "label": "Keep anime metadata and layout current",
                "every_seconds": 300,
                "last_run": NOW - 720,
                "running": False,
                "summary": "192 collections laid out, 420 posters & artwork downloaded",
            },
            {
                "name": "release_reconcile",
                "label": "Publish finished downloads",
                "every_seconds": 20,
                "last_run": NOW - 5,
                "running": True,
                "progress": None,
            },
        ],
    )
    workers = _lane(board, "scheduler")["workers"]
    assert [worker["busy"] for worker in workers] == [True, False]
    assert workers[1]["task"]["detail"] == "12 min ago: 192 collections laid out, 420 posters & artwork downloaded"


def test_a_running_layout_pass_shows_how_far_the_posters_are():
    board = _build(
        passes=[
            {
                "name": "anime_metadata",
                "label": "Keep anime metadata and layout current",
                "every_seconds": 300,
                "last_run": NOW - 30,
                "running": True,
                "progress": {"step": "Downloading posters and artwork", "done": 105, "total": 420},
            },
        ],
    )
    task = _lane(board, "scheduler")["workers"][0]["task"]
    assert task["detail"] == "Downloading posters and artwork — 105 of 420"
    assert task["percent"] == 25.0


def test_a_service_that_refuses_the_metadata_pass_is_said_not_hidden():
    from bankai.web import jobs

    result = {"laid_out": 0, "fetched": 0, "anilist_error": {"message": "403: temporarily disabled", "since": NOW - 3600}}
    assert jobs._pass_summary("anime_metadata", result) is None
    error = jobs._service_error("anime_metadata", result)
    assert error.startswith("AniList unreachable since ") and error.endswith("403: temporarily disabled")

    board = _build(
        passes=[
            {
                "name": "anime_metadata",
                "label": "Keep anime metadata and layout current",
                "every_seconds": 300,
                "last_run": NOW - 120,
                "running": False,
                "summary": None,
                "error": error,
            },
        ],
    )
    lane = _lane(board, "scheduler")
    assert lane["note"] == "Keep anime metadata and layout current: " + error
    assert lane["workers"][0]["task"]["detail"] == "2 min ago: " + error


def test_a_failing_pass_keeps_its_error(monkeypatch):
    from bankai.web import jobs

    monkeypatch.setattr(jobs, "_PASSES", {})
    try:
        with jobs._pass_running("release_reconcile"):
            raise RuntimeError("qBittorrent unreachable")
    except RuntimeError:
        pass
    rows = {row["name"]: row for row in jobs.scheduled_passes()}
    assert rows["release_reconcile"]["error"] == "RuntimeError: qBittorrent unreachable"
    with jobs._pass_running("release_reconcile"):
        pass
    assert {row["name"]: row for row in jobs.scheduled_passes()}["release_reconcile"]["error"] is None


def test_a_file_tracks_were_taken_out_of_is_a_remuxed_row_dated_when_that_was_done():
    from bankai.web import dashboard

    files = [{"path": "/m/Arrival (2016)/Arrival (2016).mkv", "series": "Arrival (2016)", "name": "Arrival (2016).mkv",
              "root": "/m", "mtime": 1000.0}]
    rows = dashboard.recent_additions(
        dashboard.remuxes(files, {"/m/Arrival (2016)/Arrival (2016).mkv": {"at": 5000.0}}),
        {}, kind="movie", href="/mas/library", change="remuxed",
    )
    assert [(row["change"], row["added_at"], row["encoded"]) for row in rows] == [("remuxed", 5000.0, False)]
    assert rows[0]["key"].startswith("remuxed:")
    added = dashboard.recent_additions(files, {}, kind="movie", href="/mas/library")
    assert added[0]["change"] == "added" and not added[0]["key"].startswith("added:")


def test_a_recently_added_row_links_to_its_title_s_page():
    """The Dashboard opens it in a modal: the library's address with the title in it, not the library alone."""
    from bankai.web import dashboard

    assert dashboard._title_href("/a/library", "show", "OSHI NO KO") == "/a/library?show=OSHI%20NO%20KO"
    assert dashboard._title_href("/mas/library", "movie", "Avatar (2009)") == "/mas/library?movie=Avatar%20%282009%29"
    assert dashboard._title_href("/mas/library", "episode", "Tempest (2025)") == "/mas/library?show=Tempest%20%282025%29"
    assert dashboard._title_href("/a/library", "show", None) == "/a/library"

"""Tests for web job scheduler helpers (transfer column plumbing)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import ClassVar

import pytest

from bankai.web import jobs as webjobs
from bankai.web.jobs import PendingJob, _transfer_target


def test_transfer_target_extracts_path() -> None:
    assert (
        _transfer_target(["transfer-run", "/mnt/media/bankai/Movies/X/X.mkv", "--kind", "movie"])
        == "/mnt/media/bankai/Movies/X/X.mkv"
    )


def test_transfer_target_skips_leading_flags() -> None:
    assert (
        _transfer_target(["transfer-run", "--kind", "show", "/lib/Shows/S/E.mkv"])
        == "/lib/Shows/S/E.mkv"
    )


def test_transfer_target_ignores_non_transfer_jobs() -> None:
    assert _transfer_target(["run", "Movie", "--url", "http://x"]) is None
    assert _transfer_target([]) is None


def test_running_count_excludes_transfers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        webjobs.bgjobs,
        "list_jobs",
        lambda: [
            SimpleNamespace(status="running", kind="movie"),
            SimpleNamespace(status="stopped", kind="show"),
            SimpleNamespace(status="running", kind="transfer"),
            SimpleNamespace(status="running", kind="repack"),
            SimpleNamespace(status="running", kind="torrent_replace"),
            SimpleNamespace(status="done", kind="show"),
        ],
    )

    assert webjobs._running_count() == 2


def test_completed_anime_bypasses_full_download_reserve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    info_hash = "a" * 40
    args = [
        "anime-download",
        "--info-hash",
        info_hash,
        "--require-german-subtitles",
    ]
    monkeypatch.setattr(webjobs, "_completed_anime_hashes", lambda: frozenset({info_hash}))
    monkeypatch.setattr(
        webjobs,
        "_anime_reserve_available",
        lambda: (_ for _ in ()).throw(AssertionError("reserve should not be checked")),
    )

    assert webjobs._anime_storage_ready(args) is True


def test_incomplete_anime_still_obeys_download_reserve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    args = [
        "anime-download",
        "--info-hash",
        "b" * 40,
        "--require-german-subtitles",
    ]
    monkeypatch.setattr(webjobs, "_completed_anime_hashes", lambda: frozenset())
    monkeypatch.setattr(webjobs, "_anime_reserve_available", lambda: False)

    assert webjobs._anime_storage_ready(args) is False


def test_completed_hash_refresh_is_non_blocking_and_updates_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    info_hash = "c" * 40
    targets: list = []

    class Thread:
        def __init__(self, *, target, **_kwargs) -> None:
            targets.append(target)

        def start(self) -> None:
            pass

    monkeypatch.setattr(webjobs, "_QBIT_COMPLETED_CACHE", (0.0, frozenset()))
    monkeypatch.setattr(webjobs, "_QBIT_COMPLETED_REFRESHING", False)
    monkeypatch.setattr(webjobs, "_QBIT_COMPLETED_LAST_ATTEMPT", 0.0)
    monkeypatch.setattr(webjobs.time, "monotonic", lambda: 1000.0)
    monkeypatch.setattr(webjobs.threading, "Thread", Thread)
    monkeypatch.setattr(webjobs, "_fetch_completed_anime_hashes", lambda: frozenset({info_hash}))

    assert webjobs._completed_anime_hashes() == frozenset()
    assert len(targets) == 1
    assert webjobs._QBIT_COMPLETED_REFRESHING

    targets[0]()
    assert webjobs._completed_anime_hashes() == frozenset({info_hash})


def test_queue_scheduler_reconciles_without_browser_poll(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reconciled: list[bool] = []

    async def to_thread(function, *args, **kwargs):
        return function(*args, **kwargs)

    async def stop_after_first(_seconds: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(webjobs, "reconcile", lambda: reconciled.append(True) or 0)
    monkeypatch.setattr(webjobs, "_reconcile_aside", lambda: {})
    monkeypatch.setattr(webjobs, "_archive_jobs", lambda: 0)
    monkeypatch.setattr(webjobs.asyncio, "to_thread", to_thread)
    monkeypatch.setattr(webjobs.asyncio, "sleep", stop_after_first)

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(webjobs.scheduler())
    assert reconciled == [True]


def test_snapshot_hides_detached_operations(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [])
    monkeypatch.setattr(
        webjobs.bgjobs,
        "list_jobs",
        lambda: [
            SimpleNamespace(kind="repack"),
            SimpleNamespace(kind="torrent_replace"),
            SimpleNamespace(kind="transfer"),
        ],
    )

    assert webjobs.snapshot() == []


def test_snapshot_hides_legacy_misclassified_repack(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [])
    monkeypatch.setattr(
        webjobs.bgjobs,
        "list_jobs",
        lambda: [SimpleNamespace(kind="movie", args=["review-repack", "movie.mkv"])],
    )

    assert webjobs.snapshot() == []


def test_pending_snapshot_exposes_priority_order(monkeypatch: pytest.MonkeyPatch) -> None:
    first = PendingJob(
        id="first", kind="movie", title="First", args=["run", "First"], created_at=10
    )
    second = PendingJob(
        id="second", kind="movie", title="Second", args=["run", "Second"], created_at=20
    )
    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [first, second])
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: [])

    rows = {row["id"]: row for row in webjobs.snapshot()}

    assert rows["first"]["queue_position"] == 1
    assert rows["second"]["queue_position"] == 2
    assert rows["first"]["queue_total"] == rows["second"]["queue_total"] == 2


def test_pending_snapshot_exposes_saved_german_source(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = PendingJob(
        id="source1",
        kind="show",
        title="Arcane S02E01",
        args=["run", "Arcane S02E01", "--url", "https://voe.sx/german"],
        created_at=10,
    )
    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [item])
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: [])

    row = webjobs.snapshot()[0]

    assert row["german_source_url"] == "https://voe.sx/german"
    assert row["torrent_source_url"] is None


def test_reorder_pending_changes_persisted_priority(monkeypatch: pytest.MonkeyPatch) -> None:
    items = [
        PendingJob(id="one", kind="movie", title="One", args=["run", "One"]),
        PendingJob(id="two", kind="movie", title="Two", args=["run", "Two"]),
        PendingJob(id="three", kind="movie", title="Three", args=["run", "Three"]),
    ]
    saved: list[PendingJob] = []
    monkeypatch.setattr(webjobs, "_load_pending", lambda: list(items))
    monkeypatch.setattr(webjobs, "_save_pending", lambda value: saved.extend(value))

    position = webjobs.reorder_pending("three", 1)

    assert position == 1
    assert [item.id for item in saved] == ["three", "one", "two"]


def test_force_start_pending_bypasses_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    item = PendingJob(id="queued1", kind="movie", title="Queued", args=["run", "Queued"])
    saved: list[list[PendingJob]] = []
    spawned: list[dict[str, object]] = []
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [item])
    monkeypatch.setattr(webjobs, "_save_pending", lambda value: saved.append(list(value)))
    monkeypatch.setattr(webjobs, "_running_titles", lambda: set())
    monkeypatch.setattr(
        webjobs.bgjobs,
        "spawn",
        lambda **kwargs: spawned.append(kwargs) or SimpleNamespace(id="started", status="running"),
    )

    job = webjobs.force_start_pending("queued1")

    assert job is not None and job.id == "started"
    assert saved == [[]]
    assert spawned == [
        {
            "kind": "movie",
            "title": "Queued",
            "args": ["run", "Queued"],
            "created_at": item.created_at,
            "retry_of": [],
        }
    ]


def test_transfer_starts_immediately_when_pipeline_limit_is_full(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spawned: list[dict[str, object]] = []
    monkeypatch.setattr(
        webjobs,
        "get_settings",
        lambda: SimpleNamespace(web=SimpleNamespace(max_concurrent_jobs=1)),
    )
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [])
    monkeypatch.setattr(webjobs, "_running_titles", lambda: set())
    monkeypatch.setattr(webjobs, "_running_count", lambda: 1)
    monkeypatch.setattr(
        webjobs.bgjobs,
        "spawn",
        lambda **kwargs: spawned.append(kwargs) or SimpleNamespace(id="transfer1"),
    )

    result = webjobs.enqueue(
        kind="transfer",
        title="Transfer Inside Out (2015).mkv",
        args=["transfer-run", "Inside Out (2015).mkv", "--kind", "movie"],
    )

    assert result == {
        "status": "running",
        "id": "transfer1",
        "title": "Transfer Inside Out (2015).mkv",
    }
    assert [call["kind"] for call in spawned] == ["transfer"]


def test_reconcile_promotes_old_transfer_without_free_pipeline_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    transfer = PendingJob(
        id="transfer1",
        kind="transfer",
        title="Transfer Inside Out (2015).mkv",
        args=["transfer-run", "Inside Out (2015).mkv", "--kind", "movie"],
    )
    movie = PendingJob(
        id="movie1",
        kind="movie",
        title="Queued Movie (2026)",
        args=["run", "Queued Movie (2026)"],
    )
    saved: list[PendingJob] = []
    spawned: list[dict[str, object]] = []
    monkeypatch.setattr(
        webjobs,
        "get_settings",
        lambda: SimpleNamespace(web=SimpleNamespace(max_concurrent_jobs=1), anime=SimpleNamespace(max_concurrent_downloads=10)),
    )
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [transfer, movie])
    monkeypatch.setattr(webjobs, "_save_pending", lambda items: saved.extend(items))
    monkeypatch.setattr(webjobs, "_running_titles", lambda: set())
    monkeypatch.setattr(webjobs, "_running_count", lambda: 1)
    monkeypatch.setattr(
        webjobs.bgjobs,
        "spawn",
        lambda **kwargs: spawned.append(kwargs) or SimpleNamespace(id="started"),
    )

    assert webjobs.reconcile() == 1
    assert [call["kind"] for call in spawned] == ["transfer"]
    assert saved == [movie]


def test_reconcile_pauses_pipeline_queue_after_clustered_extraction_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    movie = PendingJob(
        id="movie1",
        kind="movie",
        title="Queued Movie (2026)",
        args=["run", "Queued Movie (2026)"],
    )
    failures = [
        SimpleNamespace(
            id=f"failed{i}",
            kind="movie",
            args=[],
            status="failed",
            finished_at=995.0 + i,
        )
        for i in range(2)
    ]
    saved: list[PendingJob] = []
    spawned: list[dict[str, object]] = []
    monkeypatch.setattr(webjobs.time, "time", lambda: 1000.0)
    monkeypatch.setattr(
        webjobs,
        "get_settings",
        lambda: SimpleNamespace(web=SimpleNamespace(max_concurrent_jobs=3), anime=SimpleNamespace(max_concurrent_downloads=10)),
    )
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [movie])
    monkeypatch.setattr(webjobs, "_save_pending", lambda items: saved.extend(items))
    monkeypatch.setattr(webjobs, "_running_titles", lambda: set())
    monkeypatch.setattr(webjobs, "_running_count", lambda: 0)
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: failures)
    monkeypatch.setattr(webjobs, "_job_reason", lambda job: "no media URL captured")
    monkeypatch.setattr(
        webjobs.bgjobs,
        "spawn",
        lambda **kwargs: spawned.append(kwargs) or SimpleNamespace(id="started"),
    )

    assert webjobs.reconcile() == 0
    assert spawned == []
    assert saved == [movie]


def test_pending_snapshot_reports_stream_recovery_wait(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = PendingJob(id="movie1", kind="movie", title="Movie", args=["run", "Movie"])
    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [item])
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: [])
    monkeypatch.setattr(webjobs, "_stream_failure_cooldown_until", lambda now=None: 1234.0)

    row = next(row for row in webjobs.snapshot() if row["id"] == "movie1")

    assert row["step_label"] == "Waiting for stream source recovery"


def test_dashboard_read_reuses_one_registry_scan(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0

    def list_jobs() -> list:
        nonlocal calls
        calls += 1
        return []

    monkeypatch.setattr(webjobs, "reconcile", lambda: 0)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [])
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", list_jobs)

    with webjobs.dashboard_read():
        assert webjobs.snapshot() == []
        assert webjobs.transfer_states() == {}
        assert webjobs.repack_states() == {}

    assert calls == 1


def test_catalog_titles_does_not_parse_progress_logs(monkeypatch: pytest.MonkeyPatch) -> None:
    jobs = [
        SimpleNamespace(id="done", title="Done Movie", kind="movie", args=[], status="done"),
        SimpleNamespace(id="failed", title="Failed Movie", kind="movie", args=[], status="failed"),
    ]
    pending = PendingJob(id="queued", title="Queued Movie", kind="movie", args=[])
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: jobs)
    monkeypatch.setattr(webjobs, "_load_pending", lambda: [pending])
    monkeypatch.setattr(
        webjobs.bgjobs,
        "progress_snapshot",
        lambda _job: pytest.fail("catalog membership must not parse logs"),
    )

    assert webjobs.catalog_titles() == {"Done Movie", "Queued Movie"}


@pytest.mark.parametrize(
    "status,step_key,expected",
    [
        ("running", "torrent", "downloading"),
        # Both halves of publishing read as one state in the queue.
        ("running", "organize", "transferring"),
        ("running", "transfer", "transferring"),
        # A worker that has not announced a stage yet stays plain "running".
        ("running", None, "running"),
        ("running", "something-new", "running"),
        # Everything that is not running already says what it is.
        ("queued", None, "queued"),
        ("failed", "torrent", "failed"),
        ("done", "transfer", "done"),
    ],
)
def test_phase_narrows_running_to_the_announced_stage(status, step_key, expected):
    assert webjobs._phase(status, step_key) == expected


# Appended to tests/test_webjobs.py. Lines are held as a list so the wrapped
# sample stays readable and needs no escape sequences.

# Copied from a stuck job on the live box: Rich wrapped the stage marker at 80
# columns, so nothing downstream could read it.
_WRAPPED_LINES = [
    '[02:44:19] INFO     BANKAI_STAGE step=1 total=3 key=torrent label="Download    ',
    '                    from Nyaa"                                                 ',
    "[02:44:20] INFO     BANKAI_PROGRESS stage=torrent pct=100.0 speed=0 eta=8640000",
    '           INFO     BANKAI_STAGE step=2 total=3 key=organize label="Organize   ',
    '                    with TVDB"                                                 ',
]

_FLAT_LINES = [
    'BANKAI_STAGE step=1 total=3 key=torrent label="Download from Nyaa"',
    "BANKAI_PROGRESS stage=torrent pct=40.0 speed=1 eta=2",
]


def _snapshot_of(tmp_path, lines):
    from bankai.cli import bgjobs

    log = tmp_path / "log"
    log.write_text("\n".join(lines) + "\n", encoding="utf-8")

    class Job:
        id = "j1"
        kind = "show"
        title = "Test Show S01E01"
        args: ClassVar[list[str]] = ["anime-download"]
        status = "running"
        log_path = log

        def refresh(self):
            return self

    return bgjobs.progress_snapshot(Job())


def test_wrapped_stage_markers_are_still_parsed(tmp_path):
    """Every running job read as "Starting" at 100% because of this."""
    snap = _snapshot_of(tmp_path, _WRAPPED_LINES)
    assert snap.step_key == "organize"
    assert snap.step_label == "Organize with TVDB"
    assert (snap.step, snap.total_steps) == (2, 3)
    # A finished first stage must not make the whole job look finished.
    assert snap.overall_percent is not None
    assert snap.overall_percent < 100.0
    assert webjobs._phase("running", snap.step_key) == "transferring"


def test_unwrapping_leaves_intact_logs_alone(tmp_path):
    from bankai.cli import bgjobs

    assert bgjobs._unwrap_markers(list(_FLAT_LINES)) == _FLAT_LINES
    snap = _snapshot_of(tmp_path, _FLAT_LINES)
    assert snap.step_key == "torrent"
    assert snap.step_label == "Download from Nyaa"


def test_log_console_is_wide_enough_for_markers_when_redirected():
    """Rich defaults a redirected stream to 80 columns; the markers are longer."""
    from bankai import logging as bankai_logging

    console = bankai_logging._log_console()
    assert not console.is_terminal
    assert console.width >= 200


def test_anime_queue_phases_stay_inside_the_release_state_machine():
    """The queue must not invent states the reconciler does not track.

    Publishing is two copies internally, but a reader of the queue should see
    the same vocabulary the release table uses, not an extra stage name.
    """
    from bankai.web import erai

    anime_phases = {webjobs._PHASE_BY_STEP[key] for key in ("torrent", "organize", "transfer")}
    assert anime_phases == {"downloading", "transferring"}
    assert anime_phases <= erai._ACTIVE_RELEASE_STATES



def test_anime_jobs_asked_for_by_hand_wait_once_the_anime_limit_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    """One "Download all" started 76 anime jobs at once: 152 processes, 4.9 GB (Oct 2026)."""
    running = [SimpleNamespace(status="running", kind="show", args=["anime-download", "--episode", str(n)], title=f"Show {n}") for n in range(3)]
    spawned: list[dict[str, object]] = []
    pending: list = []
    monkeypatch.setattr(
        webjobs,
        "get_settings",
        lambda: SimpleNamespace(web=SimpleNamespace(max_concurrent_jobs=1), anime=SimpleNamespace(max_concurrent_downloads=3)),
    )
    monkeypatch.setattr(webjobs, "_load_pending", lambda: list(pending))
    monkeypatch.setattr(webjobs, "_save_pending", lambda rows: pending.__init__(rows))
    monkeypatch.setattr(webjobs, "_anime_storage_ready", lambda args: True)
    monkeypatch.setattr(webjobs.updates, "maintenance_active", lambda: False)
    monkeypatch.setattr(webjobs.bgjobs, "list_jobs", lambda: list(running))
    monkeypatch.setattr(webjobs.bgjobs, "spawn", lambda **kwargs: spawned.append(kwargs) or SimpleNamespace(id="new"))

    result = webjobs.enqueue(kind="show", title="Show 9 - 01", args=["anime-download", "--episode", "1"])

    # Three anime jobs run: the fourth waits, though no pipeline runs at all.
    assert (result["status"], spawned) == ("queued", [])
    running.pop()
    assert webjobs.reconcile() == 1
    assert [call["title"] for call in spawned] == ["Show 9 - 01"] and pending == []


def test_a_pass_interval_changed_on_the_dashboard_is_kept_and_a_shorter_one_runs_sooner(monkeypatch):
    import time

    from bankai.web import jobs as webjobs

    assert webjobs.interval("mas_follow") == webjobs.default_interval("mas_follow") == 600.0
    webjobs._PASSES["mas_follow"] = {"last_run": time.time() - 120, "due_at": time.time() + 480}
    assert webjobs.set_interval("mas_follow", 180) == 180.0
    assert webjobs.interval("mas_follow") == 180.0
    # Last run 2 min ago + 3 min: due in about a minute, not in eight.
    assert webjobs._PASSES["mas_follow"]["due_at"] - time.time() < 70
    assert not webjobs._due("mas_follow", time.monotonic() + 480)
    webjobs._SOONER["mas_follow"] = time.monotonic() - 1
    assert webjobs._due("mas_follow", time.monotonic() + 480)
    webjobs.set_interval("mas_follow", None)
    assert webjobs.interval("mas_follow") == 600.0
    with pytest.raises(ValueError):
        webjobs.set_interval("mas_follow", 1)
    with pytest.raises(KeyError):
        webjobs.set_interval("no_such_pass", 60)
    webjobs._PASSES.pop("mas_follow", None)


def test_failed_anime_downloads_go_when_dead_and_run_again_when_the_failure_was_passing(monkeypatch):
    from types import SimpleNamespace

    from bankai.cli import bgjobs as bg
    from bankai.web import anime_files, erai, reasons
    from bankai.web import jobs as webjobs

    def job(ident, args, reason):
        row = SimpleNamespace(id=ident, status="failed", args=args, title=ident, kind="show", finished_at=1000.0, reason=reason)
        row.delete = lambda: deleted.append(ident) or True
        return row

    deleted, queued = [], []
    base = ["anime-download", "--anilist-id", "1", "--info-hash", "h"]
    rows = [
        job("old", ["anime-download", "--anidb-id", "5", "--episode", "1"], "x"),
        job("done", [*base, "--episode", "3"], "ReadTimeout"),
        job("timeout", [*base, "--episode", "4"], "ReadTimeout"),
        job("broken", [*base, "--episode", "5"], "a manual episode override requires one file"),
    ]
    monkeypatch.setattr(bg, "list_jobs", lambda: rows)
    monkeypatch.setattr(bg, "failure_reason", lambda row: row.reason)
    monkeypatch.setattr(anime_files, "by_entry", lambda: {1: {3: ["a.mkv"]}})
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {}})
    monkeypatch.setattr(reasons, "classify_reason", lambda raw: ("timeout", "") if "Timeout" in raw else ("other", raw))
    monkeypatch.setattr(webjobs, "enqueue", lambda **kw: queued.append(kw["title"]) or {"status": "queued"})
    monkeypatch.setattr(erai, "_policy_anilist_ids", lambda: set())

    rows.append(job("owned", [*base, "--episode", "3"], "ReadTimeout"))
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {"x": {"status": "transferring", "job_id": "owned"}}})
    assert webjobs.tidy_failed_anime(now=10_000.0) == {"removed": 2, "retried": 1, "kept": 1}
    assert "owned" not in deleted  # a release still points at it: the release's to judge
    assert sorted(deleted) == ["done", "old", "timeout"] and queued == ["timeout"]
    # Three tries at most: a job that keeps timing out stays for a look.
    for _ in range(3):
        rows[2:3] = [job("timeout", [*base, "--episode", "4"], "ReadTimeout")]
        webjobs.tidy_failed_anime(now=10_000.0)
    assert queued.count("timeout") == 3


def test_a_failed_download_of_a_blacklisted_entry_goes_and_is_never_run_again(monkeypatch):
    from types import SimpleNamespace

    from bankai.cli import bgjobs as bg
    from bankai.web import anime_files, erai, reasons
    from bankai.web import jobs as webjobs

    deleted, queued = [], []
    row = SimpleNamespace(
        id="uta", status="failed", title="Utawarerumono Mask of Truth - 22", kind="show", finished_at=1000.0,
        args=["anime-download", "--anilist-id", "112640", "--info-hash", "h", "--episode", "22"],
    )
    row.delete = lambda: deleted.append(row.id) or True
    monkeypatch.setattr(bg, "list_jobs", lambda: [row])
    monkeypatch.setattr(bg, "failure_reason", lambda job: "ReadTimeout")
    monkeypatch.setattr(anime_files, "by_entry", lambda: {})
    monkeypatch.setattr(erai, "_load_state", lambda: {"releases": {}})
    monkeypatch.setattr(erai, "_policy_anilist_ids", lambda: {112640})
    monkeypatch.setattr(reasons, "classify_reason", lambda raw: ("timeout", ""))
    monkeypatch.setattr(webjobs, "enqueue", lambda **kw: queued.append(kw["title"]) or {"status": "queued"})

    assert webjobs.tidy_failed_anime(now=10_000.0) == {"removed": 1, "retried": 0, "kept": 0}
    assert deleted == ["uta"] and queued == []


def test_a_movie_download_a_restart_cut_off_is_taken_up_again_on_its_torrent(monkeypatch):
    """A reboot ended the job's process; qBittorrent went on downloading for nobody (Steve, Nov 2026)."""
    from types import SimpleNamespace

    from bankai.cli import bgjobs as bg
    from bankai.web import jobs as webjobs

    def job(ident, torrent, *, exit_code=None, reason=None, finished_at=1000.0):
        return SimpleNamespace(
            id=ident, status="failed", title=ident, kind="movie", finished_at=finished_at, exit_code=exit_code,
            torrent_hash=torrent, reason=reason, retry_of=[],
            args=["direct-download", "--release-title", ident, "--kind", "movie"],
        )

    rows = [
        job("cut", "ABC"),                                  # died without a word, torrent still there: resumed
        job("gone", "def"),                                 # its torrent was removed: left for a look
        job("errored", "abc", reason="QBittorrentError: torrent disappeared"),  # failed for a reason: left
        job("exited", "abc", exit_code=1),                  # ended on its own: left
        job("recent", "abc", finished_at=9_500.0),          # cut off minutes ago: next pass
    ]
    queued, archived = [], []
    monkeypatch.setattr(bg, "list_jobs", lambda: rows)
    monkeypatch.setattr(bg, "failure_reason", lambda row: row.reason)
    monkeypatch.setattr(bg, "archive", lambda row: archived.append(row.id) or True)
    monkeypatch.setattr(webjobs, "enqueue", lambda **kw: queued.append(kw) or {"status": "queued"})

    assert webjobs.resume_cut_off_downloads({"abc"}, now=10_000.0) == {"resumed": 1, "kept": 1}
    assert archived == ["cut"] and [kw["title"] for kw in queued] == ["cut"]
    args = queued[0]["args"]
    assert args[args.index("--info-hash") + 1] == "abc" and queued[0]["retry_of"] == ["cut"]
    # Three times at most.
    for _ in range(3):
        rows[0] = job("cut", "abc")
        webjobs.resume_cut_off_downloads({"abc"}, now=10_000.0)
    assert len(queued) == 3
    # qBittorrent not answering: nothing is resumed.
    rows[:] = [job("other", "fff")]
    assert webjobs.resume_cut_off_downloads(set(), now=10_000.0) == {"resumed": 0, "kept": 0}


def test_a_job_that_died_without_a_word_reads_as_interrupted_not_timed_out(monkeypatch):
    from types import SimpleNamespace

    from bankai.cli import bgjobs as bg
    from bankai.web import jobs as webjobs
    from bankai.web import reasons

    monkeypatch.setattr(bg, "failure_reason", lambda job: None)
    raw = webjobs._job_reason(SimpleNamespace(status="failed"))
    assert reasons.classify_reason(raw)[0] == "interrupted"

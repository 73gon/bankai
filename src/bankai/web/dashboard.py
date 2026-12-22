"""The dashboard: who is working on what, what is due next, what arrived lately.

Pure assembly: the app gathers the parts -- queue rows, the automation's
heartbeat, the scheduler's passes, qBittorrent's torrents, the library walk --
and this turns them into lanes of workers, a list of what is due, and the
recent additions to both libraries.

Workers come in lanes, each with its own limit:

* Pipelines -- movie and show jobs, ``web.max_concurrent_jobs`` at a time.
* Anime publishing -- finished downloads moved into the library,
  ``anime.max_concurrent_transfers`` at a time.
* Transfers -- copies, repacks and torrent swaps; no limit.
* Anime automation -- the one cycle that finds and queues releases.
* Scheduler -- the web server's periodic passes, one after another.
* qBittorrent -- its active download slots.
"""

from __future__ import annotations

import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from bankai.torrent.matcher import parse_se

# Files of one show that arrived within this long of its newest file count as
# a single addition: "Frieren -- 4 new episodes", not four rows.
RECENT_WINDOW_SECONDS = 3 * 86400
RECENT_LIMIT = 50
# Each lane's list of what is due stops here, with a count of the rest. The
# page scrolls it, so this only keeps the answer to a sensible size.
DUE_LIMIT = 50
RECENT_EPISODES_LIMIT = 50
_RUNNING = {"running", "stopped"}
# States in which qBittorrent holds a torrent in one of its download slots.
_DOWNLOADING = {"downloading", "forcedDL", "metaDL", "forcedMetaDL", "stalledDL"}


def _task(
    title: str,
    *,
    detail: str | None = None,
    percent: float | None = None,
    started_at: float | None = None,
    href: str | None = None,
) -> dict[str, Any]:
    return {
        "title": title,
        "detail": detail,
        "percent": None if percent is None else max(0.0, min(100.0, float(percent))),
        "started_at": started_at,
        "href": href,
    }


def _title_href(href: str, kind: str, key: Any) -> str:
    """A Recently added row's link: its title's own page in its library ("/a/library?show=<key>",
    "/mas/library?movie=<key>"), which the Dashboard opens in a modal; the library alone without a key."""
    from urllib.parse import quote

    if not key or href not in {"/a/library", "/mas/library"}:
        return href
    param = "movie" if href == "/mas/library" and kind == "movie" else "show"
    return f"{href}?{param}={quote(str(key), safe='')}"


def _ago(seconds: float) -> str:
    if seconds < 60:
        return "just now"
    if seconds < 3600:
        return f"{int(seconds // 60)} min ago"
    if seconds < 86400:
        return f"{int(seconds // 3600)} h ago"
    return f"{int(seconds // 86400)} d ago"


def _job_task(row: dict[str, Any], href: str) -> dict[str, Any]:
    return _task(
        str(row.get("title") or row.get("id") or "Job"),
        detail=row.get("step_label") or row.get("phase") or row.get("status"),
        percent=row.get("overall_percent"),
        started_at=row.get("started_at"),
        href=href,
    )


def _slots(prefix: str, name: str, capacity: int, tasks: list[dict]) -> list[dict]:
    """``capacity`` numbered workers, busy with ``tasks`` in turn, then idle.

    More tasks than slots happens -- a stopped job keeps its slot, a limit
    lowered while jobs ran -- and each extra one is shown as a worker too.
    """
    count = max(capacity, len(tasks))
    return [
        {
            "id": f"{prefix}-{index + 1}",
            "name": f"{name} {index + 1}",
            "busy": index < len(tasks),
            "task": tasks[index] if index < len(tasks) else None,
        }
        for index in range(count)
    ]


def _lane(
    key: str,
    label: str,
    description: str,
    workers: list[dict],
    *,
    capacity: int | None,
    state: str | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    return {
        "key": key,
        "label": label,
        "description": description,
        "capacity": capacity,
        # Workers outside the lane's limit (qBittorrent's slow torrents) are
        # shown but not counted against it.
        "busy": sum(1 for worker in workers if worker["busy"] and not worker.get("extra")),
        "workers": workers,
        "state": state,
        "note": note,
    }


def _bytes(value: float) -> str:
    for unit in ("B", "KiB", "MiB", "GiB"):
        if value < 1024 or unit == "TiB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{value:.2f} TiB"


def _speed(value: float) -> str:
    for unit in ("B", "KiB", "MiB", "GiB"):
        if value < 1024 or unit == "GiB":
            return f"{value:.0f} {unit}/s" if unit == "B" else f"{value:.1f} {unit}/s"
        value /= 1024
    return f"{value:.1f} GiB/s"


def _group(
    lane: str, label: str, items: list[dict], *, limit: int = DUE_LIMIT
) -> dict[str, Any]:
    return {"lane": lane, "label": label, "items": items[:limit], "more": max(0, len(items) - limit)}


def build(
    *,
    mas_rows: list[dict],
    anime_rows: list[dict],
    operations: list[dict],
    automation: dict[str, Any],
    passes: list[dict],
    torrents: list[dict] | None,
    download_slots: int | None,
    slow_threshold: float | None = None,
    pipeline_slots: int,
    publish_slots: int,
    retry_pending: int | None,
    recent: dict[str, Any],
    actions: list[dict] | None = None,
    encoding: dict[str, Any] | None = None,
    moves: list[dict] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    now = time.time() if now is None else now

    # -- The user's own actions ---------------------------------------------
    # Discard, delete, Restore, Remove: running in the background, and the
    # outcome of those finished lately (shown, not counted as workers).
    mine = []
    for row in actions or []:
        running = row.get("status") == "running"
        failed = row.get("status") == "failed"
        mine.append(
            {
                "id": f"action-{row['id']}",
                "name": "Running" if running else "Failed" if failed else "Done",
                "busy": running,
                "extra": not running,
                "task": _task(
                    str(row.get("title") or row.get("kind") or "Action"),
                    detail=row.get("detail") if running else (row.get("error") if failed else _outcome(row.get("result"))),
                    started_at=row.get("started_at") if running else row.get("finished_at"),
                ),
            }
        )
    actions_lane = _lane(
        "actions",
        "Your actions",
        "Discard, delete, restore and remove, finishing in the background.",
        mine,
        capacity=None,
    )

    # -- Pipelines -----------------------------------------------------------
    pipeline_jobs = [
        _job_task(row, "/mas/queue")
        for row in mas_rows
        if row.get("status") in _RUNNING and not row.get("pending")
    ]
    pipelines = _lane(
        "pipelines",
        "Pipelines",
        "Movie and show jobs: extract, torrent, sync, remux.",
        _slots("pipeline", "Slot", max(1, pipeline_slots), pipeline_jobs),
        capacity=max(1, pipeline_slots),
    )

    # -- Anime publishing ----------------------------------------------------
    publish_jobs = [
        _job_task(row, "/a/queue")
        for row in anime_rows
        if row.get("status") in _RUNNING and not row.get("pending")
    ]
    publishing = _lane(
        "publishing",
        "Anime publishing",
        "Finished downloads checked and moved into the anime library.",
        _slots("publish", "Slot", max(1, publish_slots), publish_jobs),
        capacity=max(1, publish_slots),
    )

    # -- Transfers -----------------------------------------------------------
    transfers = _lane(
        "transfers",
        "Transfers",
        "Copies to the server, repacks and torrent swaps. No limit.",
        [
            {
                "id": f"transfer-{op['id']}",
                "name": str(op.get("kind") or "transfer").replace("_", " ").capitalize(),
                "busy": True,
                "task": _task(str(op.get("title") or op["id"]), started_at=op.get("started_at")),
            }
            for op in operations
        ],
        capacity=None,
    )

    # -- Anime automation ----------------------------------------------------
    activity = automation.get("activity") or {}
    alive = bool(automation.get("alive", True))
    running = bool(automation.get("running")) and alive
    done, total = activity.get("done"), activity.get("total")
    cycle_task = None
    if running:
        phase = str(activity.get("phase") or "Running a cycle")
        if done is not None and total:
            phase = f"{phase} ({done} of {total})"
        cycle_task = _task(
            phase,
            detail=activity.get("current"),
            percent=100.0 * done / total if done is not None and total else None,
            started_at=activity.get("cycle_started_at"),
            href="/a/settings",
        )
    automation_lane = _lane(
        "automation",
        "Anime automation",
        "Finds new Erai-raws releases and queues them in qBittorrent.",
        [{"id": "automation", "name": "Cycle", "busy": running, "task": cycle_task}],
        capacity=1,
        state=None if alive else "down",
    )

    # -- Scheduler -----------------------------------------------------------
    # One row a pass: running, what it is at; idle, when it last ran and what it did.

    def pass_task(row: dict[str, Any]) -> dict[str, Any]:
        stepping = row.get("progress") if row.get("running") else None
        if stepping:
            done, total = stepping.get("done"), stepping.get("total")
            detail = str(stepping.get("step") or "") + (f" — {done} of {total}" if total else "")
            # A pass may say its share itself: the encoder's, from ffmpeg's frame count.
            percent = stepping.get("percent")
            if percent is None and total and done is not None:
                percent = 100.0 * done / total
        else:
            last = row.get("last_run")
            when = None if row.get("running") or not last else _ago(now - float(last))
            summary = row.get("summary")
            error = row.get("error")
            said = " — ".join(text for text in (summary, error) if text)
            detail = ": ".join(text for text in (when, said) if text) or None
            percent = None
        return _task(
            str(row["label"]),
            detail=detail,
            percent=percent,
            started_at=row.get("last_run") if row.get("running") else None,
        )

    # What went wrong behind a pass -- a service that refused it, a pass that failed -- on the card itself.
    failures = [f"{row['label']}: {row['error']}" for row in passes if row.get("error")]
    scheduler = _lane(
        "scheduler",
        "Scheduler",
        "The web server's periodic passes: one runs at a time.",
        [
            {
                "id": "pass:" + str(row.get("name") or row["label"]),
                "name": "Every " + _interval(float(row["every_seconds"])) if row.get("every_seconds") else "",
                "busy": bool(row.get("running")),
                "task": pass_task(row),
            }
            for row in sorted(passes, key=lambda row: not row.get("running"))
        ],
        capacity=1,
        note=" · ".join(failures) or None,
    )

    # -- qBittorrent ---------------------------------------------------------
    downloading = sorted(
        (row for row in torrents or [] if row.get("state") in _DOWNLOADING),
        key=lambda row: -float(row.get("dlspeed") or 0),
    )

    def slow(row: dict) -> bool:
        # With "don't count slow torrents" on, qBittorrent lets a torrent that
        # is stalled, fetching metadata or crawling below the threshold run
        # without taking a slot -- which is how 18 run under a limit of 10.
        return slow_threshold is not None and (
            row.get("state") in {"stalledDL", "metaDL", "forcedMetaDL"}
            or float(row.get("dlspeed") or 0) < slow_threshold
        )

    def download_task(row: dict) -> dict:
        return _task(
            str(row.get("name") or row.get("hash")),
            detail=(
                "Fetching metadata"
                if "meta" in str(row.get("state"))
                else "Stalled, no peers sending"
                if row.get("state") == "stalledDL"
                else _speed(float(row.get("dlspeed") or 0))
            ),
            percent=100.0 * float(row.get("progress") or 0),
            started_at=row.get("added_on"),
            href="/qbittorrent",
        )

    counted = [download_task(row) for row in downloading if not slow(row)]
    uncounted = [row for row in downloading if slow(row)]
    download_workers = (
        _slots("download", "Slot", download_slots or len(counted), counted)
        if download_slots or counted
        else []
    ) + [
        {"id": f"slow-{row.get('hash')}", "name": "Slow", "busy": True, "extra": True, "task": download_task(row)}
        for row in uncounted
    ]
    downloads = _lane(
        "downloads",
        "qBittorrent",
        "Active download slots; the rest of its queue waits for one.",
        download_workers,
        capacity=download_slots,
        state=None if torrents is not None else "down",
        note=(
            f"+{len(uncounted)} slow, outside the slots: qBittorrent does not count "
            "stalled or slow torrents against its limit"
            if uncounted
            else None
        ),
    )

    # -- Encoding ------------------------------------------------------------
    # What the Encode page queued, on the graphics card one file at a time.
    encoding = encoding or {}
    current = encoding.get("current")
    waiting = int(encoding.get("queued") or 0)
    encode_task = None
    if current:
        steps = {
            "encode": "Encoding the picture",
            "dolby_vision": "Adding Dolby Vision",
            "mux": "Putting the tracks together",
            "check": "Checking against the original",
        }
        fraction = current.get("fraction")
        left = current.get("eta")
        detail = steps.get(str(current.get("step")), "Encoding")
        if left is not None and current.get("step") == "encode":
            detail += f", about {max(1, round(left / 60))} min left"
        encode_task = _task(
            Path(str(current.get("path") or "")).name,
            detail=detail,
            percent=100.0 * fraction if fraction is not None and current.get("step") == "encode" else None,
            started_at=current.get("started"),
            href="/encode",
        )
    encoding_lane = _lane(
        "encoding",
        "Encoding",
        "Videos queued on the Encode page, encoded again on the graphics card one at a time.",
        [{"id": "encode", "name": "GPU", "busy": encode_task is not None, "task": encode_task}],
        capacity=1,
        note=f"{waiting} more queued" if waiting else None,
    )

    # -- Moves ---------------------------------------------------------------
    # Titles dragged to another library folder on the Library page, one at a time; finished ones a while.
    move_workers = []
    for row in moves or []:
        moving, failed = row.get("status") == "running", row.get("status") == "failed"
        size = float(row.get("size") or 0)
        done_bytes = float(row.get("done_bytes") or 0)
        detail = (
            f"{row.get('step') or 'Moving'} · {_bytes(done_bytes)} of {_bytes(size)} → {Path(str(row.get('target'))).parent}"
            if moving
            else row.get("error") if failed
            else f"Waiting · {_bytes(size)} → {Path(str(row.get('target'))).parent}" if row.get("status") == "queued"
            else f"{row.get('step') or 'Done'} → {Path(str(row.get('target'))).parent}"
        )
        move_workers.append(
            {
                "id": f"move-{row['id']}",
                "name": "Moving" if moving else "Waiting" if row.get("status") == "queued" else "Failed" if failed else "Done",
                "busy": moving,
                "extra": not moving,
                "task": _task(
                    str(row.get("title") or row.get("source")),
                    detail=detail,
                    percent=(100.0 * done_bytes / size if size else None) if moving else None,
                    started_at=row.get("started_at") if moving else row.get("finished_at") or row.get("created_at"),
                    href="/library",
                ),
            }
        )
    moves_lane = _lane(
        "moves",
        "Moves",
        "Titles dragged to another library folder: renamed on one drive, copied, checked and only then removed across drives.",
        move_workers,
        capacity=None,
    )

    lanes = [actions_lane, pipelines, publishing, transfers, moves_lane, encoding_lane, automation_lane, scheduler, downloads]

    # -- Due -----------------------------------------------------------------
    queued_jobs = sorted(
        (row for row in mas_rows if row.get("pending")),
        key=lambda row: (row.get("queue_position") or 0, row.get("started_at") or 0),
    )
    releases = [row for row in anime_rows if row.get("pending")]
    by_phase: dict[str, list[dict]] = {}
    for row in releases:
        by_phase.setdefault(str(row.get("phase") or "queued"), []).append(row)
    ready = sorted(by_phase.get("complete", []), key=lambda row: row.get("updated_at") or 0)
    waiting = len(by_phase.get("queued", [])) + len(by_phase.get("downloading", []))
    queued_torrents = sum(1 for row in torrents or [] if row.get("state") == "queuedDL")

    due = [
        _group(
            "pipelines",
            "Movie and show jobs waiting for a slot",
            [
                {
                    "title": row.get("title"),
                    "detail": row.get("step_label"),
                    "since": row.get("started_at"),
                    "position": row.get("queue_position"),
                    "href": "/mas/queue",
                }
                for row in queued_jobs
            ],
        ),
        _group(
            "publishing",
            "Downloaded, waiting to be published",
            [
                {
                    "title": row.get("title"),
                    "detail": "Next free publishing slot",
                    "since": row.get("updated_at"),
                    "href": "/a/queue",
                }
                for row in ready
            ],
        ),
    ]
    backlog = []
    if waiting:
        backlog.append(
            {
                "title": f"{waiting} anime release{'s' if waiting != 1 else ''} waiting for qBittorrent",
                "detail": f"{queued_torrents} queued for a download slot" if queued_torrents else None,
                "count": waiting,
                "href": "/a/queue",
            }
        )
    if retry_pending:
        backlog.append(
            {
                "title": f"{retry_pending} held release{'s' if retry_pending != 1 else ''} to check again",
                "detail": "On the automation's next cycle",
                "count": retry_pending,
                "href": "/a/review",
            }
        )
    due.append(_group("backlog", "Backlog", backlog))

    scheduled = []
    if automation.get("next_cycle_at") and not running:
        scheduled.append(
            {
                "title": "Anime automation cycle",
                "detail": "Feed, backlog and retries",
                "due_at": automation["next_cycle_at"],
                "running": False,
            }
        )
    for row in passes:
        scheduled.append(
            {
                "title": row["label"],
                "detail": f"Every {_interval(row['every_seconds'])}",
                "due_at": row.get("due_at"),
                "running": bool(row.get("running")),
                # Its interval, editable from the row.
                "pass_name": row.get("name"),
                "every_seconds": row.get("every_seconds"),
                "default_seconds": row.get("default_seconds"),
            }
        )
    scheduled.sort(key=lambda row: (not row["running"], row.get("due_at") or now))
    due.append(_group("scheduled", "Scheduled", scheduled, limit=len(scheduled)))

    # -- Summary -------------------------------------------------------------
    total_workers = sum(
        sum(1 for worker in lane["workers"] if not worker.get("extra")) for lane in lanes
    )
    busy_workers = sum(lane["busy"] for lane in lanes)
    return {
        "generated_at": now,
        "summary": {
            "workers_total": total_workers,
            "workers_busy": busy_workers,
            "due_total": len(queued_jobs) + len(ready) + waiting,
            "downloading": len(downloading),
            "download_speed": sum(float(row.get("dlspeed") or 0) for row in torrents or []),
            "automation": "down" if not alive else "running" if running else "idle",
        },
        "lanes": lanes,
        "due": due,
        "recent": recent,
    }


def _outcome(result: dict | None) -> str | None:
    """A finished action's result in a few words: what it removed or scheduled."""
    if not result:
        return None
    parts = []
    for key, label in (
        ("blacklisted", "releases blacklisted"),
        ("requested", "releases to check again"),
        ("cleared", "releases dismissed"),
        ("removed_torrents", "torrents removed"),
        ("deleted_files", "files deleted"),
    ):
        value = result.get(key)
        if value:
            parts.append(f"{value} {label}")
    return ", ".join(parts) or None


def _interval(seconds: float) -> str:
    if seconds >= 3600 and seconds % 3600 == 0:
        hours = int(seconds // 3600)
        return "hour" if hours == 1 else f"{hours} hours"
    if seconds >= 60 and seconds % 60 == 0:
        minutes = int(seconds // 60)
        return "minute" if minutes == 1 else f"{minutes} minutes"
    return f"{seconds:g} seconds"


# -- Recently added ----------------------------------------------------------


def recent_additions(
    files: Iterable[dict],
    cards: dict[str, dict],
    *,
    kind: str,
    href: str,
    limit: int = RECENT_LIMIT,
    window: float = RECENT_WINDOW_SECONDS,
    encoded: bool = False,
    change: str | None = None,
) -> list[dict]:
    """The newest arrivals, one row per title, newest first.

    ``files`` are library-walk entries (``series`` is the title's folder);
    ``cards`` maps a folder name to its library card, for the poster and
    proper title. A show's episodes that arrived within ``window`` of its
    newest are counted together. ``change`` says what happened to these files:
    "added" (new), "encoded" (``encodes``) or "remuxed" (``remuxes``: tracks
    taken out); ``encoded`` is "encoded".
    """
    change = change or ("encoded" if encoded else "added")
    groups: dict[tuple[str, str], dict] = {}
    for entry in sorted(files, key=lambda row: -float(row.get("mtime") or 0)):
        folder = str(entry.get("series") or entry.get("name") or "")
        key = (str(entry.get("root") or ""), folder)
        mtime = float(entry.get("mtime") or 0)
        group = groups.get(key)
        if group is None:
            if len(groups) >= limit:
                continue  # a title older than every one already shown
            card = cards.get(folder) or {}
            group = groups[key] = {
                "key": ("" if change == "added" else change + ":") + str(card.get("key") or folder),
                "encoded": change == "encoded",
                "change": change,
                "title": card.get("title") or folder,
                "poster_url": card.get("poster_url"),
                "kind": kind,
                "href": _title_href(href, kind, card.get("key")),
                "added_at": mtime,
                "count": 0,
                "episodes": [],
            }
        elif group["added_at"] - mtime > window:
            continue
        group["count"] += 1
        if kind != "movie":
            identity = parse_se(str(entry.get("name") or ""))
            if identity is not None:
                group["episodes"].append(identity)
    out = []
    for group in groups.values():
        episodes = sorted(set(group.pop("episodes")))
        group["episode_label"] = _episode_label(episodes)
        out.append(group)
    return sorted(out, key=lambda row: -row["added_at"])


def recent_episodes(
    files: Iterable[dict],
    cards: dict[str, dict],
    *,
    href: str,
    limit: int = RECENT_EPISODES_LIMIT,
    encoded: bool = False,
    change: str | None = None,
) -> list[dict]:
    """The newest episode files, one row each, newest first (``change``: as recent_additions)."""
    change = change or ("encoded" if encoded else "added")
    newest = sorted(files, key=lambda row: -float(row.get("mtime") or 0))[:limit]
    out = []
    for entry in newest:
        folder = str(entry.get("series") or "")
        card = cards.get(folder) or {}
        identity = parse_se(str(entry.get("name") or ""))
        out.append(
            {
                "key": ("" if change == "added" else change + ":") + str(entry.get("path") or entry.get("name")),
                "encoded": change == "encoded",
                "change": change,
                "title": card.get("title") or folder,
                "poster_url": card.get("poster_url"),
                "kind": "episode",
                "href": _title_href(href, "episode", card.get("key")),
                "added_at": float(entry.get("mtime") or 0),
                "count": 1,
                "episode_label": _episode_label([identity]) if identity else str(entry.get("name") or ""),
            }
        )
    return out


def encodes(files: Iterable[dict], times: dict[str, float]) -> list[dict]:
    """The library-walk entries of files encoded again, dated when that was done."""
    return [{**entry, "mtime": times[str(entry.get("path"))]} for entry in files if str(entry.get("path")) in times]


def remuxes(files: Iterable[dict], rows: dict[str, dict]) -> list[dict]:
    """The library-walk entries of files tracks were taken out of, dated when (track_cleanup.remuxed)."""
    return [
        {**entry, "mtime": float(rows[str(entry.get("path"))].get("at") or 0)}
        for entry in files
        if str(entry.get("path")) in rows
    ]


def _episode_label(episodes: list[tuple[int, int]]) -> str | None:
    """S01E04, S01E04-E06 or S01E09, S02E01 -- short enough for one line."""
    if not episodes:
        return None
    if len(episodes) == 1:
        season, episode = episodes[0]
        return f"S{season:02d}E{episode:02d}"
    seasons = {season for season, _ in episodes}
    if len(seasons) == 1:
        season = next(iter(seasons))
        numbers = [episode for _, episode in episodes]
        if numbers == list(range(numbers[0], numbers[-1] + 1)):
            return f"S{season:02d}E{numbers[0]:02d}-E{numbers[-1]:02d}"
        return f"S{season:02d}, {len(numbers)} episodes"
    return f"{len(episodes)} episodes across {len(seasons)} seasons"


def recent_manga(releases: Iterable[dict], *, limit: int = RECENT_LIMIT) -> list[dict]:
    """Manga and light novel downloads filed into the library, one row per download, newest first:
    its series' poster and name, and the books it brought ("Vol 01-12", "Chapter 0191")."""
    from bankai.metadata import anilist_manga

    done = [row for row in releases if row.get("status") == "done" and row.get("copied") and row.get("done_at")]
    out = []
    for row in sorted(done, key=lambda item: -float(item["done_at"]))[:limit]:
        aid = row.get("anilist_id")
        media = anilist_manga.media(aid) if aid else {}
        books = list(row.get("copied") or [])
        out.append(
            {
                "key": "manga:" + str(row.get("entry", {}).get("info_hash") or row.get("folder") or row["done_at"]),
                "change": "added",
                "title": (anilist_manga.name(aid) if aid else None) or row.get("folder") or "Manga",
                "poster_url": media.get("cover"),
                "kind": "book",
                "href": f"/m/library?series={aid}" if aid else "/m/library",
                "added_at": float(row["done_at"]),
                "count": len(books),
                "episode_label": _book_label(books, len(row.get("replaced") or [])),
            }
        )
    return out


def _book_label(books: list[str], replaced: int = 0) -> str:
    """"Vol 01-12", "Vol 03, Vol 07", "Chapter 0191-0195", "12 books" -- and what they took the place of."""
    import re

    runs: list[str] = []
    for label in ("Vol", "Chapter"):
        numbers = sorted(
            {float(match.group(1)) for name in books if (match := re.match(rf"{label} (\d+(?:\.\d+)?)", name))}
        )
        if not numbers:
            continue
        width = 2 if label == "Vol" else 4

        def shown(number: float) -> str:
            return f"{int(number):0{width}d}" if number == int(number) else f"{number:0{width + 2}.1f}"  # noqa: B023

        whole = all(n == int(n) for n in numbers) and numbers == [float(n) for n in range(int(numbers[0]), int(numbers[-1]) + 1)]
        if len(numbers) == 1:
            runs.append(f"{label} {shown(numbers[0])}")
        elif whole:
            runs.append(f"{label} {shown(numbers[0])}-{shown(numbers[-1])}")
        else:
            runs.append(f"{len(numbers)} {'volumes' if label == 'Vol' else 'chapters'}")
    text = ", ".join(runs) or (f"{len(books)} books" if len(books) != 1 else books[0])
    return text + (f" · replaces {replaced} chapter file{'s' if replaced != 1 else ''}" if replaced else "")

"""Routes: The anime queue.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        _QUEUE_SORTERS,
        asyncio,
        erai_mod,
        suppress,
        time,
        webjobs,
    )
    Query = ctx["Query"]
    _anime_state_files = ctx["_anime_state_files"]
    _jobs_stamp = ctx["_jobs_stamp"]
    snaps = ctx["snaps"]

    _queue_files = _anime_state_files("web_pending.json")
    # view -> (built_at of the rows it was cut from, the answer)
    _queue_pages: dict[tuple, tuple[float, dict]] = {}

    async def _anime_queue_rows() -> list[dict]:
        rows = await asyncio.to_thread(webjobs.anime_snapshot)
        # Most releases are waiting on qBittorrent and deliberately have no
        # bankai job, so the queue has to show them from the release table or
        # the backlog would be invisible -- with qBittorrent's own progress.
        torrents: dict[str, Any] = {}
        with suppress(Exception):
            from bankai.web import qbit_listing

            torrents = {str(t.hash).casefold(): t for t in await qbit_listing.torrents(max_age=5.0)}
        return [*rows, *await asyncio.to_thread(erai_mod.release_queue_rows, None, torrents)]

    # The whole queue, before any page's search, sort or slice. Kept as rows,
    # not an encoded answer, since each request cuts its own page from it.
    snaps.add(
        "anime_queue_rows",
        _anime_queue_rows,
        # And every 15 s: the releases' progress is qBittorrent's, which changes no file here.
        inputs=lambda: (_queue_files(), _jobs_stamp(), int(time.time() // 15)),
        tags={"anime", "qbit", "review"},
        min_interval=2.0,
        # Rebuilt when the state or a job changes; a full build is seconds of
        # work, so not on a timer faster than that.
        max_age=60.0,
        encode=False,
    )

    @app.get("/api/anime/queue")
    async def anime_queue(
        page: int = Query(0, ge=0),
        page_size: int = Query(100, ge=20, le=200),
        include_done: bool = False,
        q: str | None = None,
        status: str | None = None,
        sort: str | None = None,
        direction: str = "desc",
    ) -> dict:
        from bankai.web.anime_library import queue_covers

        snapshot = await snaps["anime_queue_rows"].get()
        # The page polls the same view every few seconds: its answer holds
        # until the rows under it are rebuilt.
        view = (page, page_size, include_done, q, status, sort, direction)
        held = _queue_pages.get(view)
        if held is not None and held[0] == snapshot.built_at:
            return held[1]
        # A copy: the rows are shared with every other request.
        rows = list(snapshot.value)
        # Sorted here rather than in the browser: the page is a slice of the
        # whole queue, so sorting what arrived would only order the slice.
        sorter = _QUEUE_SORTERS.get(str(sort or ""))
        if sorter is None:
            rows.sort(key=lambda row: row.get("started_at") or 0.0, reverse=True)
        else:
            rows.sort(key=sorter, reverse=direction != "asc")
        if not include_done:
            rows = [row for row in rows if row.get("status") != "done"]
        term = (q or "").strip().casefold()
        if term:
            rows = [row for row in rows if term in str(row.get("title") or "").casefold()]
        # Filter on the phase, which narrows "running" to downloading /
        # transferring, and is the status for everything else.
        # Counts are taken after the search but before the phase filter, so a
        # chip always advertises exactly what selecting it will show.
        counts: dict[str, int] = {}
        for row in rows:
            name = str(row.get("phase") or row.get("status") or "unknown")
            counts[name] = counts.get(name, 0) + 1
        wanted = (status or "").strip().casefold()
        if wanted and wanted != "all":
            rows = [
                row
                for row in rows
                if str(row.get("phase") or row.get("status") or "").casefold() == wanted
            ]
        start = page * page_size
        # Copies again: queue_covers writes the posters into the rows it gets.
        visible = [dict(row) for row in rows[start : start + page_size]]
        result = {
            "jobs": await queue_covers(visible),
            "total": len(rows),
            "counts": counts,
            "page": page,
            "page_size": page_size,
        }
        if len(_queue_pages) >= 64:
            _queue_pages.clear()
        _queue_pages[view] = (snapshot.built_at, result)
        return result

    return {}

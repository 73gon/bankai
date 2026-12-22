"""Routes: The Movies & Shows queue table: jobs and files as titles.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        Path,
        PathRequest,
        Request,
        _clean_title,
        _extract_year,
        _job_priority,
        _norm_title,
        anime_mod,
        asyncio,
        get_settings,
        media_mod,
        posters_mod,
        review_mod,
        threading,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    _anime_state_files = ctx["_anime_state_files"]
    _jobs_stamp = ctx["_jobs_stamp"]
    _safe_library_output = ctx["_safe_library_output"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    @app.get("/api/library")
    def library_list() -> dict:
        entries = media_mod.scan_library()
        transfers = webjobs.transfer_states()
        repacks = webjobs.repack_states()
        out = []
        for e in entries:
            state = review_mod.get_state(e.path)
            if anime_mod.is_nyaa_url(state.torrent_source_url or ""):
                continue
            if state.stage == "repacking" and state.repack_status in {"done", "failed"}:
                state = review_mod.set_repack(
                    e.path,
                    state.repack_status,
                    percent=state.repack_percent,
                    kind=state.repack_kind,
                    note=state.note,
                )
            # Reconcile the detached transfer job into the per-entry status so
            # the library shows transfer progress as a column (not a queue job).
            try:
                tkey = review_mod._resolved(e.path)
            except OSError:
                tkey = e.path
            tinfo = transfers.get(tkey)
            if tinfo and tinfo["status"] != state.transfer_status:
                state = review_mod.set_transfer(
                    e.path, tinfo["status"], percent=tinfo.get("percent")
                )
            rinfo = repacks.get(tkey)
            if rinfo and rinfo["status"] != state.repack_status:
                state = review_mod.set_repack(
                    e.path,
                    rinfo["status"],
                    percent=rinfo.get("percent"),
                    kind=rinfo.get("kind"),
                    note=rinfo.get("reason"),
                )
            out.append(
                {
                    "kind": e.kind,
                    "path": e.path,
                    "rel_path": e.rel_path,
                    "name": e.name,
                    "size": e.size,
                    "mtime": e.mtime,
                    "series": e.series,
                    "season": e.season,
                    "stage": state.stage,
                    "delay_ms": state.delay_ms,
                    "needs_sync_review": state.needs_sync_review,
                    "sync_confidence": state.sync_confidence,
                    "sync_user_approved": state.sync_user_approved,
                    "duration_delta_seconds": state.duration_delta_seconds,
                    "duration_compatible": state.duration_compatible,
                    "auto_delay_ms": state.auto_delay_ms,
                    "transfer_status": state.transfer_status,
                    "transfer_percent": (
                        tinfo.get("percent", state.transfer_percent)
                        if tinfo
                        else state.transfer_percent
                    ),
                    "repack_status": state.repack_status,
                    "repack_percent": (
                        rinfo.get("percent", state.repack_percent)
                        if rinfo
                        else state.repack_percent
                    ),
                    "repack_kind": state.repack_kind,
                    "german_source_url": state.german_source_url,
                    "torrent_source_url": state.torrent_source_url,
                    "torrent_source_title": state.torrent_source_title,
                }
            )
        return {"entries": out, "library": str(get_settings().output.directory)}

    titles_cache_lock = threading.Lock()
    titles_cache_revision: tuple | None = None
    titles_cache_value: dict | None = None

    def _titles_revision(entries: list) -> tuple:
        """Cheap exact-enough revision used to coalesce dashboard refreshes."""

        files: list[Path] = [
            webjobs._pending_path(),
            review_mod._store_path(),
            posters_mod._store(),
        ]
        root = webjobs.bgjobs.jobs_root()
        files.extend(root.glob("*/meta.json"))
        files.extend(root.glob("*/log"))
        count = 0
        total_size = 0
        revision_xor = 0
        for file in files:
            try:
                stat = file.stat()
            except OSError:
                continue
            count += 1
            total_size += stat.st_size
            revision_xor ^= stat.st_mtime_ns ^ stat.st_size
        library = tuple((entry.path, entry.size, entry.mtime) for entry in entries)
        return (library, count, total_size, revision_xor)

    def _build_titles(entries: list) -> dict:
        """Unified one-row-per-title view merging the library and the queue.

        Each movie/episode appears exactly once: a title being downloaded
        shows its job status; once finished it becomes its library row. Extra
        state (sync, transfer, download progress) is carried as columns, never
        as extra rows.
        """
        # All three views share the same reconciled registry snapshot.  This
        # prevents a single request from scanning every historical job four or
        # more times and gives the response a consistent point-in-time view.
        with webjobs.dashboard_read():
            transfers = webjobs.transfer_states()
            repacks = webjobs.repack_states()
            jobs = webjobs.snapshot()  # already excludes transfer jobs
        review_states = review_mod.all_states()
        poster_cache = posters_mod.all_cached()
        # Tombstones for files the user explicitly deleted (stage="deleted"),
        # keyed by resolved path — used to relabel their finished job row.
        deleted_paths = {k for k, st in review_states.items() if st.stage == "deleted"}
        # During the tiny atomic-replacement window a repacked file may be
        # absent from a directory scan. Reserve its path/title so the original
        # pipeline job never flashes up as a separate temporary row.
        repacking_paths = {
            k
            for k, st in review_states.items()
            if st.stage == "repacking" or st.repack_status == "repacking"
        }
        repacking_norms = {_norm_title(_clean_title(Path(k).name)) for k in repacking_paths}
        # Map normalised title -> newest job, so a finished library row can
        # still surface its download log (expandable row) and be re-run.
        job_by_norm: dict[str, dict] = {}
        created_by_norm: dict[str, float] = {}
        for j in jobs:
            nt = _norm_title(j.get("title", ""))
            started_at = float(j.get("started_at") or 0)
            if started_at and (nt not in created_by_norm or started_at < created_by_norm[nt]):
                created_by_norm[nt] = started_at
            cur = job_by_norm.get(nt)
            if cur is None or (j.get("started_at") or 0) >= (cur.get("started_at") or 0):
                job_by_norm[nt] = j
        rows: list[dict] = []
        lib_paths: set[str] = set()
        lib_norms: set[str] = set()
        for e in entries:
            try:
                rp = review_mod._resolved(e.path)
            except OSError:
                rp = e.path
            state = review_states.get(rp, review_mod.ReviewState(path=e.path))
            if anime_mod.is_nyaa_url(state.torrent_source_url or ""):
                continue
            if state.stage == "repacking" and state.repack_status in {"done", "failed"}:
                state = review_mod.set_repack(
                    e.path,
                    state.repack_status,
                    percent=state.repack_percent,
                    kind=state.repack_kind,
                    note=state.note,
                )
            tinfo = transfers.get(rp)
            if tinfo and tinfo["status"] != state.transfer_status:
                state = review_mod.set_transfer(
                    e.path, tinfo["status"], percent=tinfo.get("percent")
                )
            rinfo = repacks.get(rp)
            if rinfo and rinfo["status"] != state.repack_status:
                state = review_mod.set_repack(
                    e.path,
                    rinfo["status"],
                    percent=rinfo.get("percent"),
                    kind=rinfo.get("kind"),
                    note=rinfo.get("reason"),
                )
            lib_paths.add(rp)
            norm = _norm_title(e.name)
            lib_norms.add(norm)
            clean = _clean_title(e.name)
            poster_key = ("show:" if e.kind == "episode" else "movie:") + (
                _norm_title(e.series or clean) if e.kind == "episode" else norm
            )
            posters_mod.ensure(
                poster_key,
                e.series or clean,
                "series" if e.kind == "episode" else "movie",
                known=poster_cache,
            )
            poster_entry = poster_cache.get(poster_key) or {}
            related = job_by_norm.get(norm)
            related_is_newer = bool(
                related and float(related.get("started_at") or 0) > float(e.mtime or 0)
            )
            observed_created_at = min(e.created_at, created_by_norm.get(norm, e.created_at))
            if state.created_at is None:
                state = review_mod.ensure_created_at(e.path, observed_created_at)
            created_at = state.created_at or observed_created_at
            updated_at = max(
                e.mtime,
                state.updated_at or 0,
                (related.get("finished_at") or related.get("started_at") or 0) if related else 0,
            )
            rows.append(
                {
                    "row_kind": "library",
                    "id": e.path,
                    "title": clean,
                    "kind": e.kind,
                    "year": _extract_year(e.name) or poster_entry.get("year"),
                    "poster": poster_entry.get("url"),
                    "created_at": created_at,
                    "updated_at": updated_at,
                    "done_at": updated_at,
                    "path": e.path,
                    "rel_path": e.rel_path,
                    "name": e.name,
                    "size": e.size,
                    "mtime": e.mtime,
                    "series": e.series,
                    "season": e.season,
                    "stage": "review" if state.stage == "deleted" else state.stage,
                    "reason": (
                        rinfo.get("reason")
                        if rinfo and rinfo.get("status") == "failed"
                        else related.get("reason")
                        if related_is_newer and related
                        else None
                    ),
                    "reason_detail": (
                        rinfo.get("reason")
                        if rinfo and rinfo.get("status") == "failed"
                        else related.get("reason_detail")
                        if related_is_newer and related
                        else None
                    ),
                    "delay_ms": state.delay_ms,
                    "needs_sync_review": state.needs_sync_review,
                    "sync_confidence": state.sync_confidence,
                    "sync_user_approved": state.sync_user_approved,
                    "duration_delta_seconds": state.duration_delta_seconds,
                    "duration_compatible": state.duration_compatible,
                    "auto_delay_ms": state.auto_delay_ms,
                    "transfer_status": state.transfer_status,
                    "transfer_percent": (
                        tinfo.get("percent", state.transfer_percent)
                        if tinfo
                        else state.transfer_percent
                    ),
                    "repack_status": state.repack_status,
                    "repack_percent": (
                        rinfo.get("percent", state.repack_percent)
                        if rinfo
                        else state.repack_percent
                    ),
                    "repack_kind": state.repack_kind,
                    "repack_label": rinfo.get("label") if rinfo else None,
                    "job_id": related["id"] if related else None,
                    "job_status": related.get("status") if related_is_newer and related else None,
                    "step_label": related.get("step_label")
                    if related_is_newer and related
                    else None,
                    "overall_percent": related.get("overall_percent")
                    if related_is_newer and related
                    else None,
                    "total_steps": related.get("total_steps")
                    if related_is_newer and related
                    else None,
                    "pending": bool(related.get("pending"))
                    if related_is_newer and related
                    else False,
                    "action_required": bool(related.get("action_required"))
                    if related_is_newer and related
                    else False,
                    "queue_position": related.get("queue_position")
                    if related_is_newer and related
                    else None,
                    "queue_total": related.get("queue_total")
                    if related_is_newer and related
                    else None,
                    "german_source_url": state.german_source_url
                    or (related.get("german_source_url") if related else None),
                    "torrent_source_url": state.torrent_source_url
                    or (related.get("torrent_source_url") if related else None),
                    "torrent_source_title": state.torrent_source_title
                    or (related.get("torrent_source_title") if related else None),
                }
            )
        # Collapse queue jobs that have no finished library file yet into one
        # row per title (prefer the most relevant attempt).
        best_by_norm: dict[str, dict] = {}
        for j in jobs:
            fp = j.get("final_path")
            if fp:
                try:
                    rfp = review_mod._resolved(fp)
                except OSError:
                    rfp = fp
                if rfp in lib_paths or rfp in repacking_paths:
                    continue  # already represented by its library row
            nt = _norm_title(j.get("title", ""))
            if nt in lib_norms or nt in repacking_norms:
                continue  # a library file already covers this title
            cur = best_by_norm.get(nt)
            if cur is None or _job_priority(j) >= _job_priority(cur):
                best_by_norm[nt] = j
        for j in best_by_norm.values():
            clean = _clean_title(j.get("title", ""))
            is_ep = j.get("kind") == "show"
            # A direct download's title is "Name (Year) · German release · <release>": TMDB knows the name alone.
            named = _clean_title(j.get("title", "").split(" · ")[0])
            poster_key = ("show:" if is_ep else "movie:") + _norm_title(named)
            posters_mod.ensure(
                poster_key,
                named,
                "series" if is_ep else "movie",
                known=poster_cache,
            )
            poster_entry = poster_cache.get(poster_key) or {}
            fp = j.get("final_path")
            try:
                is_deleted = bool(fp) and review_mod._resolved(fp) in deleted_paths
            except OSError:
                is_deleted = fp in deleted_paths
            rows.append(
                {
                    "row_kind": "job",
                    "id": j["id"],
                    "title": clean,
                    "kind": "episode" if is_ep else "movie",
                    "year": _extract_year(j.get("title", "")) or poster_entry.get("year"),
                    "poster": poster_entry.get("url"),
                    "created_at": j.get("started_at"),
                    "updated_at": j.get("updated_at")
                    or j.get("finished_at")
                    or j.get("started_at"),
                    "done_at": j.get("finished_at") or j.get("started_at"),
                    "path": j.get("final_path"),
                    "rel_path": None,
                    "name": j.get("title", ""),
                    "size": None,
                    "mtime": j.get("started_at"),
                    "series": None,
                    "season": None,
                    "stage": "deleted" if is_deleted else None,
                    "reason": j.get("reason"),
                    "reason_code": j.get("reason_code"),
                    "reason_detail": j.get("reason_detail"),
                    "delay_ms": 0,
                    "needs_sync_review": False,
                    "sync_confidence": None,
                    "sync_user_approved": False,
                    "duration_delta_seconds": None,
                    "duration_compatible": None,
                    "auto_delay_ms": 0,
                    "transfer_status": "idle",
                    "transfer_percent": 0.0,
                    "repack_status": "idle",
                    "repack_percent": 0.0,
                    "repack_kind": None,
                    "repack_label": None,
                    "job_id": j["id"],
                    "job_status": "deleted" if is_deleted else j.get("status"),
                    "step_label": j.get("step_label"),
                    "overall_percent": j.get("overall_percent"),
                    "swarm": j.get("swarm"),
                    "total_steps": j.get("total_steps"),
                    "pending": j.get("pending", False),
                    "action_required": j.get("action_required", False),
                    "queue_position": j.get("queue_position"),
                    "queue_total": j.get("queue_total"),
                    "german_source_url": j.get("german_source_url"),
                    "torrent_source_url": j.get("torrent_source_url"),
                    "torrent_source_title": j.get("torrent_source_title"),
                }
            )
        return {"rows": rows, "library": str(get_settings().output.directory)}

    def _titles_inputs() -> tuple:
        from bankai.web import library_walk

        return (library_walk.generation(), _titles_files(), _jobs_stamp())

    _titles_files = _anime_state_files("review.json", "web_pending.json")
    snaps.add(
        "titles",
        lambda: asyncio.to_thread(_titles_payload),
        inputs=_titles_inputs,
        tags={"movies"},
        min_interval=1.0,
        max_age=30.0,
    )

    @app.get("/api/titles", response_model=None)
    async def titles_list(request: Request):
        return snapshots_mod.response(await snaps["titles"].get(), request)

    def _titles_payload() -> dict:
        nonlocal titles_cache_revision, titles_cache_value

        entries = media_mod.scan_library()
        revision = _titles_revision(entries)
        with titles_cache_lock:
            if titles_cache_value is not None and revision == titles_cache_revision:
                return titles_cache_value
            value = _build_titles(entries)
            titles_cache_revision = revision
            titles_cache_value = value
            return value

    @app.post("/api/titles/redo")
    def titles_redo(req: PathRequest) -> dict:
        """Re-run the pipeline for a title, reusing its original source args.

        ``req.path`` may be a library file path OR a plain title. We find the
        most recent movie/show job with a matching normalised title and
        re-enqueue its exact args (same german title + hoster URL).
        """
        from bankai.cli import bgjobs

        raw = req.path
        # A queue row sends its job's id: a download from the Torrents page or the review is no
        # pipeline run to start over, and its title ("Name · German release · ...") found none --
        # Redo answered 404/409 and did nothing. Such a job runs again with its own args.
        same = bgjobs.get_job(raw) if raw and "/" not in raw and "\\" not in raw else None
        if same is not None and same.args and same.args[0] != "run":
            job = webjobs.enqueue(kind=same.kind, title=same.title, args=list(same.args))
            if job.get("status") in {"running", "queued", "duplicate"}:
                same.delete()
            return {"redo": job, "title": same.title, "fresh": False, "stages": []}
        if same is not None:
            raw = same.title
        want = _norm_title(Path(raw).name if ("/" in raw or "\\" in raw) else raw)
        best = None
        for j in bgjobs.list_jobs():
            if j.kind not in ("movie", "show"):
                continue
            if _norm_title(j.title) != want:
                continue
            if best is None or (j.started_at or 0) >= (best.started_at or 0):
                best = j
        if best is None or not best.args:
            raise HTTPException(status_code=404, detail="no previous run found to redo")
        args = list(best.args)
        if not args or args[0] != "run":
            raise HTTPException(
                status_code=409,
                detail="the previous run cannot be restarted as a full pipeline",
            )
        # A Redo is always a fresh end-to-end pipeline.  Older or manually
        # created job metadata may contain experimental resume/skip flags;
        # never carry those into a user-requested full restart.
        shortcut_flags = {
            "--resume",
            "--reuse-extract",
            "--reuse-torrent",
            "--skip-extract",
            "--skip-torrent",
            "--skip-sync",
        }
        shortcut_options = {"--from-stage", "--start-at"}
        fresh_args: list[str] = []
        skip_value = False
        for arg in args:
            if skip_value:
                skip_value = False
                continue
            if arg in shortcut_flags:
                continue
            if arg in shortcut_options:
                skip_value = True
                continue
            if any(arg.startswith(f"{option}=") for option in shortcut_options):
                continue
            fresh_args.append(arg)
        args = fresh_args
        output: Path | None = None
        if "/" in raw or "\\" in raw:
            output = _safe_library_output(raw)
        elif best.final_path:
            output = _safe_library_output(best.final_path)
        if output is not None:
            # An explicit output bypasses the pipeline's normal
            # skip-existing guard. RemuxWorker writes and verifies a sibling
            # working file, then atomically replaces this path only on success.
            args = webjobs.set_cli_option(args, "--out", str(output))
        job = webjobs.enqueue(kind=best.kind, title=best.title, args=args)
        return {
            "redo": job,
            "title": best.title,
            "fresh": True,
            "stages": ["extract", "torrent", "sync", "remux"],
        }

    return {}

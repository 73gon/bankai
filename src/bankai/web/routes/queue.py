"""Routes: The job queue.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web import (
        app as app_mod,  # looked up when called: the tests put another in its place
    )
    from bankai.web.app import (
        CustomEpisodeRequest,
        MovieQueueRequest,
        QueuePriorityRequest,
        ShowQueueRequest,
        SourceRetryRequest,
        _in_qbittorrent,
        _stream_site_from_url,
        asyncio,
        bgjobs_mod,
        erai_mod,
        normalize_stream_url,
        suppress,
        uuid,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]

    @app.get("/api/queue")
    def queue_list() -> dict:
        return {"jobs": webjobs.snapshot()}

    @app.post("/api/queue/movie")
    async def queue_movie(req: MovieQueueRequest) -> dict:
        from bankai.backend import BatchMovie, build_movie_args

        # The year MUST come from the exact title the user selected (its TMDB
        # entry) or an explicit user prompt. We deliberately do NOT fuzzy-search
        # by name to guess a year -- that once resolved "Obsession 2026" to
        # a different "Obsession (2019)" and downloaded the wrong movie.
        year = req.year
        if year is None:
            raise HTTPException(status_code=422, detail="year_required")
        source_url = normalize_stream_url(req.url) if req.url else None
        site = req.site
        if source_url:
            try:
                site = _stream_site_from_url(source_url)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        if source_url and site == "filmpalast":
            try:
                mirror_count = await app_mod._verify_filmpalast_source(source_url)
            except Exception as exc:
                raise HTTPException(
                    status_code=503,
                    detail="The German source could not be checked. Please try again.",
                ) from exc
            if mirror_count == 0:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "This Filmpalast page no longer has a supported German stream mirror. "
                        "Choose another result or paste a direct German mirror link."
                    ),
                )
        movie = BatchMovie(
            title=req.title,
            german_title=req.german,
            url=source_url,
            year=year,
        )
        args = build_movie_args(movie, site=site)
        return webjobs.enqueue(kind="movie", title=f"{req.title} ({year})", args=args)

    @app.post("/api/queue/show")
    async def queue_show(req: ShowQueueRequest) -> dict:
        from bankai.backend import list_series_episodes

        if req.custom_episodes is not None:
            if not req.custom_episodes:
                raise HTTPException(status_code=400, detail="no custom episodes supplied")
            seen: set[int] = set()
            custom: list[tuple[CustomEpisodeRequest, str, str]] = []
            for ep in req.custom_episodes:
                if ep.episode < 1:
                    raise HTTPException(status_code=400, detail="episode numbers must be positive")
                if ep.episode in seen:
                    raise HTTPException(status_code=400, detail=f"duplicate episode {ep.episode}")
                seen.add(ep.episode)
                source_url = normalize_stream_url(ep.url)
                try:
                    site = _stream_site_from_url(source_url)
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
                custom.append((ep, site, source_url))

            queued: list[dict] = []
            torrent_group = uuid.uuid4().hex
            torrent_group_size = len(custom)
            for ep, site, source_url in sorted(custom, key=lambda item: item[0].episode):
                q = f"{req.show.strip()} S{req.season:02d}E{ep.episode:02d}"
                args = [
                    "run",
                    q,
                    "--url",
                    source_url,
                    "--site",
                    site,
                    "--kind",
                    "episode",
                    "--season",
                    str(req.season),
                    "--episode",
                    str(ep.episode),
                    "--series-title",
                    req.show.strip(),
                    "--torrent-group",
                    torrent_group,
                    "--torrent-group-size",
                    str(torrent_group_size),
                    "--torrent-group-member",
                    f"S{req.season:02d}E{ep.episode:02d}",
                    "--auto",
                ]
                if ep.title:
                    args.extend(["--episode-title", ep.title.strip()])
                queued.append(webjobs.enqueue(kind="show", title=q, args=args))
            return {"queued": queued, "count": len(queued)}

        result = await list_series_episodes(req.show, season=req.season, site=req.site)
        if result is None:
            raise HTTPException(status_code=404, detail="no episodes found")
        episodes = sorted(result.episodes, key=lambda e: e.episode)
        if req.episodes:
            wanted = set(req.episodes)
            episodes = [e for e in episodes if e.episode in wanted]
        if not episodes:
            raise HTTPException(status_code=400, detail="no matching episodes")
        queued: list[dict] = []
        torrent_group = uuid.uuid4().hex
        torrent_group_size = len(episodes)
        for ep in episodes:
            q = f"{req.show} S{req.season:02d}E{ep.episode:02d}"
            args = [
                "run",
                q,
                "--url",
                ep.url,
                "--site",
                result.site,
                "--kind",
                "episode",
                "--season",
                str(req.season),
                "--episode",
                str(ep.episode),
                "--series-title",
                req.show,
                "--torrent-group",
                torrent_group,
                "--torrent-group-size",
                str(torrent_group_size),
                "--torrent-group-member",
                f"S{req.season:02d}E{ep.episode:02d}",
                "--auto",
            ]
            if ep.title:
                args.extend(["--episode-title", ep.title])
            queued.append(webjobs.enqueue(kind="show", title=q, args=args))
        return {"queued": queued, "count": len(queued)}

    @app.post("/api/queue/{job_id}/cancel")
    def queue_cancel(job_id: str) -> dict:
        from bankai.cli import bgjobs

        if webjobs.cancel_pending(job_id):
            return {"cancelled": True, "pending": True}
        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        ok = job.cancel()
        return {"cancelled": ok, "pending": False}

    @app.post("/api/queue/{job_id}/stop")
    def queue_stop(job_id: str) -> dict:
        job = webjobs.stop_job(job_id)
        if job is None:
            raise HTTPException(status_code=409, detail="only running jobs can be stopped")
        return {"stopped": True, "id": job.id}

    @app.post("/api/queue/{job_id}/continue")
    def queue_continue(job_id: str) -> dict:
        try:
            job = webjobs.continue_job(job_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(status_code=409, detail="job is not stopped")
        return {"continued": True, "id": job.id, "status": job.status}

    @app.post("/api/queue/{job_id}/force")
    def queue_force(job_id: str) -> dict:
        try:
            job = webjobs.force_start_pending(job_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(status_code=409, detail="job is no longer queued")
        return {"started": True, "id": job.id, "status": job.status}

    @app.post("/api/queue/{job_id}/priority")
    def queue_priority(job_id: str, req: QueuePriorityRequest) -> dict:
        if req.position < 1:
            raise HTTPException(status_code=422, detail="position must be at least 1")
        position = webjobs.reorder_pending(job_id, req.position)
        if position is None:
            raise HTTPException(status_code=409, detail="job is no longer queued")
        return {"id": job_id, "position": position}

    async def _anime_already_handled(args: list[str]) -> str | None:
        """Why an anime retry should not start a download, if it should not.

        A failure is often stale by the time anyone clicks it. The episode may
        have been published since by another release, the release may already
        be moving through the pipeline, and the torrent may still be sitting
        in qBittorrent. Starting a second download in any of those cases is
        how one episode ends up as several rows.
        """
        aid = bgjobs_mod.argument_value(args, "--anilist-id") or ""
        episode = bgjobs_mod.argument_value(args, "--episode") or ""
        if aid.isdigit() and episode.isdigit():
            on_disk = await asyncio.to_thread(erai_mod._episode_on_disk, int(aid), int(episode))
            if on_disk:
                return "The episode is already in the library"

        info_hash = (bgjobs_mod.argument_value(args, "--info-hash") or "").casefold()
        if not info_hash:
            return None

        state = await asyncio.to_thread(erai_mod._load_state)
        release = (state.get("releases") or {}).get(info_hash)
        status = str((release or {}).get("status") or "")
        if status in erai_mod._ACTIVE_RELEASE_STATES:
            return f"The release is already {status}"
        if release is None or status == "failed":
            # Picked by hand, or a release the automation gave up on: no reconciler publishes its
            # torrent, only this job. Fullmetal Alchemist's finished 21 GB batch had its retry
            # dropped as "still in qBittorrent", and nothing else would ever have filed it; so did
            # Dr. STONE New World Part 2's, its release failed after five publishing attempts
            # (Nov 2026). A job for a torrent qBittorrent has follows it.
            return None

        with suppress(Exception):
            from bankai.torrent.qbittorrent import QBittorrentClient

            async with QBittorrentClient() as client:
                torrents = await client.list_torrents()
            if any(str(t.hash).casefold() == info_hash for t in torrents):
                return "The torrent is still in qBittorrent"
        return None

    @app.post("/api/queue/{job_id}/retry")
    async def queue_retry(job_id: str) -> dict:
        """Run a job again in place of its failure, not beside it.

        This used to enqueue a fresh job and leave the failed one in the
        list, so three attempts at one episode left three rows disagreeing
        about what it was doing. The record being retried is dropped once its
        replacement is accepted -- or once we find the work already done or
        already running -- so one episode stays one row.
        """
        job = bgjobs_mod.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")

        args = list(job.args or [])
        if args and args[0] == "anime-download":
            from bankai.web.anilist_migration import anilist_job_args

            # A job from before anime moved to AniList names its episode by
            # AniDB, or by TVDB before that.
            converted = anilist_job_args(args) if "--anilist-id" not in args else args
            if converted is None:
                raise HTTPException(
                    status_code=409,
                    detail="This job names its episode by AniDB or TVDB and AniList cannot place it; "
                    "find the release again from Anime Search",
                )
            args = converted
            handled = await _anime_already_handled(args)
            if handled:
                await asyncio.to_thread(job.delete)
                return {"status": "resolved", "title": job.title, "detail": handled}

        if args and args[0] == "direct-download" and job.torrent_hash and await _in_qbittorrent(job.torrent_hash):
            # The torrent the failed attempt downloaded: taken up as it is, not fetched again.
            args = webjobs.set_cli_option(args, "--info-hash", job.torrent_hash)

        result = await asyncio.to_thread(
            webjobs.enqueue, kind=job.kind, title=job.title, args=args, retry_of=[job.id, *job.retry_of]
        )
        # "duplicate" means the same work is already running or pending, which
        # is just as good a reason to stop showing the failure. The record is
        # archived, not deleted: its log says why it failed.
        if result.get("status") in {"running", "queued", "duplicate"}:
            await asyncio.to_thread(bgjobs_mod.archive, job)
        return result

    @app.post("/api/queue/{job_id}/retry-with-source")
    def queue_retry_with_source(job_id: str, req: SourceRetryRequest) -> dict:
        """Retry a failed movie with a user-supplied German mirror URL."""
        from bankai.cli import bgjobs

        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        if job.kind != "movie":
            raise HTTPException(
                status_code=409, detail="source links can only replace movie sources"
            )
        if job.status not in {"failed", "cancelled"}:
            raise HTTPException(
                status_code=409, detail="only failed or cancelled movies can be retried"
            )
        source_url = normalize_stream_url(req.url)
        try:
            site = _stream_site_from_url(source_url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        args = webjobs.set_cli_option(list(job.args), "--url", source_url)
        args = webjobs.set_cli_option(args, "--site", site)
        return webjobs.enqueue(kind=job.kind, title=job.title, args=args)

    @app.delete("/api/queue/{job_id}")
    async def queue_delete(job_id: str) -> dict:
        from bankai.cli import bgjobs
        from bankai.torrent import actions as torrent_actions
        from bankai.web import mas_releases, torrent_ties

        # A download given up takes its torrent with it (web/torrent_ties): left
        # behind, a torrent no job reads sits in qBittorrent for good.
        queued_args = await asyncio.to_thread(webjobs.pending_args, job_id)
        if await asyncio.to_thread(webjobs.cancel_pending, job_id):
            # A job queued again still has its torrent from the attempt before.
            dropped = await torrent_ties.drop_torrent_of(queued_args or [])
            await asyncio.to_thread(mas_releases.put_back, [job_id])
            return {"deleted": True, "pending": True, "torrent_removed": bool(dropped)}
        job = await asyncio.to_thread(bgjobs.get_job, job_id)
        if job is None:
            # The anime queue's waiting rows are releases, not jobs: the
            # release goes, and its torrent with it.
            removed = await erai_mod.remove_release(job_id)
            if removed is not None:
                return {**removed, "pending": True}
            raise HTTPException(status_code=404, detail="job not found")
        # Read before stopping it: a stopped job clears the torrent it was reading.
        active = await asyncio.to_thread(torrent_actions.get_active_torrent, job.id)
        finished = job.status == "done"
        if job.status == "running":
            await asyncio.to_thread(job.cancel)
        ok = await asyncio.to_thread(job.delete)
        if not ok:
            raise HTTPException(status_code=500, detail="job could not be removed from disk")
        if not finished:
            # A release of the Movies & Shows review waits there again.
            await asyncio.to_thread(mas_releases.put_back, [job_id])
        # A finished job already decided about its torrent (a torrent that was the user's stays).
        dropped = None if finished else await torrent_ties.drop_torrent_of(list(job.args or []), job_id=job.id, active=active)
        return {"deleted": ok, "pending": False, "torrent_removed": bool(dropped)}

    @app.get("/api/jobs/{job_id}/log")
    def job_log(job_id: str, lines: int = Query(200, ge=1, le=5000)) -> dict:
        from bankai.cli import bgjobs

        job = bgjobs.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return {"id": job.id, "status": job.status, "log": bgjobs.tail(job, lines=lines)}

    # ------------------------------------------------------------------
    # Library
    # ------------------------------------------------------------------

    return {}

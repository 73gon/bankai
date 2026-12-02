"""Routes: The review studio's decisions (delay, approve, repack).

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        ApproveRequest,
        DelayRequest,
        Path,
        PathRequest,
        PathsRequest,
        ReplaceTorrentRequest,
        TorrentCandidateRequest,
        _review_transfer_kind,
        media_mod,
        review_mod,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    _safe_path = ctx["_safe_path"]

    @app.post("/api/review/delay")
    def review_delay(req: DelayRequest) -> dict:
        p = _safe_path(req.path)
        state = review_mod.set_delay(str(p), req.delay_ms)
        return review_mod.to_dict(state)

    @app.post("/api/review/repack")
    def review_repack(req: DelayRequest) -> dict:
        p = _safe_path(req.path)
        if req.atempo is not None and abs(req.atempo - 1.0) > 1e-4:
            result = media_mod.repack_audio_drift(
                p,
                delay_ms=req.delay_ms,
                atempo=req.atempo,
                track_index=req.track_index,
            )
        else:
            result = media_mod.repack_audio_delay(p, delay_ms=req.delay_ms)
        if not result.ok:
            raise HTTPException(status_code=422, detail=result.message)
        review_mod.set_delay(str(p), req.delay_ms)
        return {"ok": True, "message": result.message, "delay_ms": result.delay_ms}

    @app.post("/api/review/approve")
    def review_approve(req: ApproveRequest) -> dict:
        p = _safe_path(req.path)
        current = review_mod.get_state(str(p))
        delay_ms = current.delay_ms if req.delay_ms is None else req.delay_ms
        needs_repack = delay_ms != current.delay_ms or (
            req.atempo is not None and abs(req.atempo - 1.0) > 1e-4
        )
        if needs_repack:
            args = ["review-repack", str(p), "--delay-ms", str(delay_ms)]
            if req.atempo is not None:
                args.extend(["--atempo", str(req.atempo)])
            if req.track_index is not None:
                args.extend(["--track-index", str(req.track_index)])
            job = webjobs.enqueue(kind="repack", title=f"Repack {p.name}", args=args)
            review_mod.set_sync_user_approved(str(p))
            state = review_mod.set_repack(str(p), "repacking", percent=0.0, kind="audio")
            return {**review_mod.to_dict(state), "background": True, "job": job}
        review_mod.set_sync_user_approved(str(p))
        state = review_mod.set_stage(str(p), "approved")
        return {**review_mod.to_dict(state), "background": False}

    @app.post("/api/review/replace-torrent")
    def review_replace_torrent(req: ReplaceTorrentRequest) -> dict:
        p = _safe_path(req.path)
        query = req.query.strip()
        if not query:
            raise HTTPException(status_code=422, detail="torrent query required")
        if req.kind not in {"movie", "episode"}:
            raise HTTPException(status_code=422, detail="kind must be movie or episode")
        args = ["review-replace-torrent", str(p), "--query", query]
        args.extend(["--kind", req.kind])
        if req.series_title:
            args.extend(["--series-title", req.series_title.strip()])
        if req.season is not None:
            args.extend(["--season", str(req.season)])
        if req.episode is not None:
            args.extend(["--episode", str(req.episode)])
        if req.target_runtime_seconds is not None:
            args.extend(["--target-runtime-seconds", str(req.target_runtime_seconds)])
        candidate = req.candidate
        if req.magnet_uri:
            magnet = req.magnet_uri.strip()
            if not magnet.casefold().startswith("magnet:?xt=urn:btih:"):
                raise HTTPException(
                    status_code=422, detail="a valid BitTorrent magnet link is required"
                )
            candidate = TorrentCandidateRequest(
                title=query,
                indexer="Manual magnet",
                download_url=magnet,
                magnet_uri=magnet,
            )
        if candidate is not None:
            args.extend(["--candidate-json", candidate.model_dump_json()])
        job = webjobs.enqueue(
            kind="torrent_replace",
            title=f"Replace torrent {p.name}",
            args=args,
        )
        review_mod.set_sync_user_approved(str(p), False)
        state = review_mod.set_repack(str(p), "repacking", percent=0.0, kind="torrent")
        return {**review_mod.to_dict(state), "background": True, "job": job}

    @app.post("/api/review/approve-batch")
    def review_approve_batch(req: PathsRequest) -> dict:
        approved: list[dict] = []
        errors: list[dict] = []
        for raw in req.paths:
            try:
                p = _safe_path(raw)
            except HTTPException as exc:
                errors.append({"path": raw, "detail": str(exc.detail)})
                continue
            review_mod.set_sync_user_approved(str(p))
            state = review_mod.set_stage(str(p), "approved")
            approved.append(review_mod.to_dict(state))
        return {"approved": approved, "count": len(approved), "errors": errors}

    @app.post("/api/review/transfer")
    def review_transfer(req: PathRequest) -> dict:
        p = _safe_path(req.path)
        state = review_mod.get_state(str(p))
        if state.stage not in {"approved", "transferred"}:
            raise HTTPException(status_code=409, detail="file must be approved before transfer")
        kind = _review_transfer_kind(p, state)
        args = ["transfer-run", str(p), "--kind", kind]
        job = webjobs.enqueue(kind="transfer", title=f"Transfer {p.name}", args=args)
        review_mod.set_transfer(str(p), "transferring", percent=0.0)
        return {"transfer": job}

    @app.post("/api/review/transfer-batch")
    def review_transfer_batch(req: PathsRequest) -> dict:
        """Transfer every approved path (or all approved files when omitted)."""
        targets: list[Path] = []
        errors: list[dict] = []
        if req.paths:
            for raw in req.paths:
                try:
                    targets.append(_safe_path(raw))
                except HTTPException as exc:
                    errors.append({"path": raw, "detail": str(exc.detail)})
        else:
            for path_str, state in review_mod.all_states().items():
                if state.stage == "approved":
                    try:
                        targets.append(_safe_path(path_str))
                    except HTTPException:
                        continue
        jobs: list[dict] = []
        skipped: list[dict] = []
        for p in targets:
            state = review_mod.get_state(str(p))
            if state.stage not in {"approved", "transferred"}:
                skipped.append({"path": str(p), "stage": state.stage})
                continue
            kind = _review_transfer_kind(p, state)
            args = ["transfer-run", str(p), "--kind", kind]
            jobs.append(webjobs.enqueue(kind="transfer", title=f"Transfer {p.name}", args=args))
            review_mod.set_transfer(str(p), "transferring", percent=0.0)
        return {"transferred": jobs, "count": len(jobs), "skipped": skipped, "errors": errors}

    return {}

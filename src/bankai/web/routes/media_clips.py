"""Routes: Waveforms and clips for the review studio.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        _GPU_PREVIEW,
        Path,
        _audio_clip_cache_key,
        _cached_clip,
        _clip_cache_path,
        _ffmpeg_slot,
        _video_clip_cache_key,
        _waveform_cache_get,
        _waveform_cache_put,
        _waveform_envelope,
        array,
        log,
        math,
        media_mod,
        sys,
    )
    FileResponse = ctx["FileResponse"]
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    Response = ctx["Response"]
    _safe_path = ctx["_safe_path"]

    @app.get("/api/media/waveform")
    def media_waveform(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(30.0, gt=0.0, le=1800.0),
        bins: int = Query(1000, ge=50, le=4000),
    ) -> dict:
        """Adaptive loudness envelope for one audio-track window.

        Only the requested ``[start, start+dur]`` slice is decoded, so this
        stays fast even on weak hardware (a full-movie decode would take
        minutes). Close zoom levels use full-band PCM RMS for millisecond-scale
        detail. Wide navigation overviews use aggressively downsampled PCM so
        an entire movie does not require an expensive real-time loudness pass.
        Returns base64 uint8 peaks; the client maps pixels to peaks using
        ``start``/``dur``.
        """
        import base64
        import subprocess

        p = _safe_path(path)
        try:
            st = p.stat()
        except OSError as exc:
            raise HTTPException(status_code=404, detail="not found") from exc
        detailed = dur <= 180.0
        key = ("adaptive-v4", str(p), st.st_mtime_ns, stream, round(start, 2), round(dur, 2), bins)
        hit = _waveform_cache_get(key)
        if hit is not None:
            return hit
        from bankai.web import review_audio

        # A large file's audio is read once into a small copy (review_audio); until it is,
        # the studio is told how far that is instead of a decode that cannot finish.
        if review_audio.wanted(p):
            cached = review_audio.samples(p, stream, start, dur, detailed=detailed) if review_audio.ready(p) else None
            if cached is None:
                return {"preparing": True, **review_audio.ensure(p)}
            peaks = _waveform_envelope(cached, bins, smoothing_radius=0 if detailed else 1)
            out = {
                "start": start,
                "dur": dur,
                "bins": len(peaks),
                "peaks": base64.b64encode(bytes(peaks)).decode("ascii"),
                "detail": "pcm" if detailed else "pcm-overview",
            }
            _waveform_cache_put(key, out)
            return out
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        sample_rate = 48000 if detailed else 200
        cmd = [
            ffmpeg,
            "-v",
            "error",
            "-nostats",
            "-ss",
            str(start),
            "-t",
            str(dur),
            "-i",
            str(p),
            "-map",
            f"0:{stream}",
            "-vn",
            *([] if detailed else ["-af", "aformat=channel_layouts=mono,aeval=abs(val(0))"]),
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "-f",
            "s16le",
            "pipe:1",
        ]
        try:
            with _ffmpeg_slot():
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    timeout=60,
                )
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(status_code=504, detail="waveform decode timed out") from exc
        if proc.returncode != 0:
            raise HTTPException(status_code=422, detail="could not decode audio track")
        samples = array("h")
        samples.frombytes(proc.stdout[: len(proc.stdout) - (len(proc.stdout) % 2)])
        if sys.byteorder != "little":  # ffmpeg's s16le output is fixed
            samples.byteswap()
        peaks = _waveform_envelope(
            samples,
            bins,
            smoothing_radius=0 if detailed else 1,
        )
        out = {
            "start": start,
            "dur": dur,
            "bins": len(peaks),
            "peaks": base64.b64encode(bytes(peaks)).decode("ascii"),
            "detail": "pcm" if detailed else "pcm-overview",
        }
        _waveform_cache_put(key, out)
        return out

    @app.get("/api/media/audioclip")
    def media_audioclip(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(10.0, gt=0.0, le=120.0),
        lead: float = Query(0.0, ge=0.0, le=120.0),
        rate: float = Query(1.0, ge=0.5, le=2.0),
    ) -> Response:
        """Return a drift-aware, disk-cached MP3 clip for exact A/B playback."""
        import subprocess

        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        st = p.stat()

        from bankai.web import review_audio

        # A large file's track is cut from its small listening copy once there is one.
        listening = review_audio.listening_copy(p, stream) if review_audio.wanted(p) and review_audio.ready(p) else None
        if review_audio.wanted(p) and listening is None:
            review_audio.ensure(p)

        def build(out: Path) -> None:
            audible = max(0.05, dur - lead)
            source_dur = audible * rate + 0.25
            filters: list[str] = []
            if abs(rate - 1.0) > 1e-5:
                filters.append(f"atempo={rate:.8f}")
            if lead > 1e-4:
                filters.append(f"adelay={round(lead * 1000)}:all=1")
            filters.append(f"apad=whole_dur={dur:.6f}")
            with _ffmpeg_slot():
                subprocess.run(
                    [
                        ffmpeg,
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-ss",
                        str(start),
                        "-t",
                        str(source_dur),
                        "-i",
                        str(listening or p),
                        "-map",
                        "0:a:0" if listening else f"0:{stream}",
                        "-ac",
                        "2",
                        "-af",
                        ",".join(filters),
                        "-t",
                        str(dur),
                        "-c:a",
                        "libmp3lame",
                        "-b:a",
                        "128k",
                        "-f",
                        "mp3",
                        "-y",
                        str(out),
                    ],
                    timeout=120,
                    check=False,
                )

        key = _audio_clip_cache_key(
            p,
            mtime_ns=st.st_mtime_ns,
            stream=stream,
            start=start,
            dur=dur,
            lead=lead,
            rate=rate,
        )
        clip = _cached_clip(key, "mp3", build)
        return FileResponse(clip, media_type="audio/mpeg")

    @app.get("/api/media/audioclip/cache")
    def media_audioclip_cache(
        path: str = Query(...),
        stream: int = Query(..., ge=0),
        segment: float = Query(30.0, ge=1.0, le=60.0),
        delay_ms: int = Query(0),
        rate: float = Query(1.0, ge=0.5, le=2.0),
    ) -> dict:
        """Return reference-time ranges whose German preview is disk-cached.

        The review player aligns German preview clips to the same reusable
        reference-time segment grid as video. This read-only inspection uses
        that exact affine delay/rate mapping and never starts ffmpeg.
        """
        p = _safe_path(path)
        info = media_mod.probe(p)
        if info is None or info.duration is None or info.duration <= 0:
            return {"ranges": []}
        total_duration = float(info.duration)
        st = p.stat()
        delay = delay_ms / 1000.0
        ranges: list[dict[str, float]] = []
        segment_count = max(1, math.ceil(total_duration / segment))
        for index in range(segment_count):
            reference_start = index * segment
            span = max(
                1.0,
                min(120.0, total_duration - reference_start, segment * 2),
            )
            source_start = (reference_start - delay) * rate
            lead = min(span, -source_start / rate) if source_start < 0 else 0.0
            key = _audio_clip_cache_key(
                p,
                mtime_ns=st.st_mtime_ns,
                stream=stream,
                start=max(0.0, source_start),
                dur=span,
                lead=lead,
                rate=rate,
            )
            cached = _clip_cache_path(key, "mp3")
            if cached.exists() and cached.stat().st_size > 0:
                ranges.append(
                    {
                        "start": reference_start,
                        "end": reference_start + span,
                    }
                )
        return {"ranges": ranges}

    @app.get("/api/media/videoclip/cache")
    def media_videoclip_cache(
        path: str = Query(...),
        segment: float = Query(30.0, ge=1.0, le=60.0),
        height: int = Query(480, ge=180, le=1080),
        audio: int | None = Query(None, ge=0),
    ) -> dict:
        """Return the reference-time ranges already cached on disk.

        This is a read-only cache inspection: it never starts ffmpeg. The
        segment grid mirrors the review player's preview URL construction so
        every returned range can play without waiting for a new transcode.
        """
        p = _safe_path(path)
        info = media_mod.probe(p)
        if info is None or info.duration is None or info.duration <= 0:
            return {"ranges": []}
        total_duration = float(info.duration)
        st = p.stat()
        ranges: list[dict[str, float]] = []
        segment_count = max(1, math.ceil(total_duration / segment))
        for index in range(segment_count):
            start = index * segment
            span = max(
                1.0,
                min(120.0, total_duration - start, segment * 2),
            )
            key = _video_clip_cache_key(
                p,
                mtime_ns=st.st_mtime_ns,
                start=start,
                dur=span,
                height=height,
                audio=audio,
            )
            cached = _clip_cache_path(key, "mp4")
            if cached.exists() and cached.stat().st_size > 0:
                ranges.append({"start": start, "end": start + span})
        return {"ranges": ranges}

    @app.get("/api/media/videoclip")
    def media_videoclip(
        path: str = Query(...),
        start: float = Query(0.0, ge=0.0),
        dur: float = Query(30.0, gt=0.0, le=120.0),
        height: int = Query(480, ge=180, le=1080),
        audio: int | None = Query(None, ge=0),
    ) -> Response:
        """Return a short, disk-cached H.264 video clip of the visible window.

        The reference audio is muxed into this same clip when requested, so
        the browser plays the HQ picture and English track from one media
        clock. This avoids false sync offsets caused by separately starting an
        audio element and a video element.
        """
        import subprocess

        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        st = p.stat()

        from bankai.web import review_audio

        # The reference track from the file's small listening copy when it has one (review_audio):
        # read from the file, its audio cost more than its picture.
        listening = (
            review_audio.listening_copy(p, audio)
            if audio is not None and review_audio.wanted(p) and review_audio.ready(p) else None
        )

        def command(out: Path, *, gpu: bool) -> list[str]:
            inputs = ["-ss", str(start), "-t", str(dur), "-i", str(p)]
            if listening is not None:
                inputs += ["-ss", str(start), "-t", str(dur), "-i", str(listening)]
            audio_args = (
                ["-map", "1:a:0" if listening is not None else f"0:{audio}", "-c:a", "aac", "-b:a", "128k"]
                if audio is not None
                else ["-an"]
            )
            if gpu:
                # A 4K HDR picture decoded on the CPU ran at a few frames a second: 46 s for a
                # 10 s preview of The Odyssey; on the GPU, 8 s (most of it reading the file).
                return [
                    ffmpeg, "-hide_banner", "-loglevel", "error",
                    "-hwaccel", "cuda", "-hwaccel_output_format", "cuda",
                    *inputs, "-map", "0:v:0", *audio_args,
                    "-vf", f"scale_cuda=-2:{height}:format=yuv420p",
                    "-c:v", "h264_nvenc", "-preset", "p2", "-cq", "30",
                    "-movflags", "+faststart", "-f", "mp4", "-y", str(out),
                ]
            return [
                ffmpeg, "-hide_banner", "-loglevel", "error",
                *inputs, "-map", "0:v:0", *audio_args,
                "-vf", f"scale=-2:{height}",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "30",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", "-y", str(out),
            ]

        def build(out: Path) -> None:
            with _ffmpeg_slot():
                if _GPU_PREVIEW.get("ok", True):
                    done = subprocess.run(command(out, gpu=True), timeout=300, check=False, capture_output=True)
                    if done.returncode == 0 and out.exists() and out.stat().st_size > 0:
                        return
                    log.info("GPU preview failed, the CPU makes it: %s", (done.stderr or b"")[-200:].decode("utf-8", "replace"))
                    # No GPU at all (tests, another machine): not tried again.
                    if b"cuda" in (done.stderr or b"").lower() and b"cannot" in (done.stderr or b"").lower():
                        _GPU_PREVIEW["ok"] = False
                subprocess.run(command(out, gpu=False), timeout=300, check=False)

        key = _video_clip_cache_key(
            p,
            mtime_ns=st.st_mtime_ns,
            start=start,
            dur=dur,
            height=height,
            audio=audio,
        )
        clip = _cached_clip(key, "mp4", build)
        return FileResponse(clip, media_type="video/mp4")

    # ------------------------------------------------------------------
    # Review / approval workflow
    # ------------------------------------------------------------------
    # The review studio's decisions (delay, approve, repack): web/routes/review.py.

    return {}

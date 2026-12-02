"""Routes: Media streaming for the review studio.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        Request,
        _parse_range,
        media_mod,
        mimetypes,
    )
    FileResponse = ctx["FileResponse"]
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    Response = ctx["Response"]
    StreamingResponse = ctx["StreamingResponse"]
    _safe_path = ctx["_safe_path"]

    @app.get("/api/media/stream")
    def media_stream(request: Request, path: str = Query(...)) -> Response:
        p = _safe_path(path)
        file_size = p.stat().st_size
        content_type = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        range_header = request.headers.get("range")
        if range_header is None:
            return FileResponse(p, media_type=content_type)
        start, end = _parse_range(range_header, file_size)
        length = end - start + 1

        def iter_file():
            with p.open("rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(1024 * 256, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        headers = {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(length),
        }
        return StreamingResponse(
            iter_file(), status_code=206, headers=headers, media_type=content_type
        )

    @app.get("/api/media/transcode")
    def media_transcode(
        path: str = Query(...),
        t: float = Query(0.0, ge=0.0),
        audio: int = Query(0, ge=0),
    ) -> Response:
        p = _safe_path(path)
        ffmpeg = media_mod.ffmpeg_bin()
        if ffmpeg is None:
            raise HTTPException(status_code=501, detail="ffmpeg not available")
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
        ]
        if t > 0:
            cmd += ["-ss", str(t)]
        cmd += [
            "-i",
            str(p),
            "-map",
            "0:v:0",
            "-map",
            f"0:a:{audio}?",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            "pipe:1",
        ]
        import subprocess

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

        def stream():
            try:
                assert proc.stdout is not None
                while True:
                    chunk = proc.stdout.read(1024 * 256)
                    if not chunk:
                        break
                    yield chunk
            finally:
                proc.kill()

        return StreamingResponse(stream(), media_type="video/mp4")

    return {}

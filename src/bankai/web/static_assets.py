"""The frontend's built files, compressed and cached for good.

Every file under ``/assets`` is named by its content's hash (Vite), so a browser may keep it forever: a new build
names its files anew and the page (``index.html``, never cached) points at them. Starlette's StaticFiles sent the
1.98 MB bundle uncompressed, with no cache header -- 594 KB gzipped, and asked for again on each visit (Dec 2026).

Compressible files are gzipped once per process, in memory, keyed by path and mtime: nothing is added to the
committed build.
"""

from __future__ import annotations

import gzip
import os
import threading
from typing import Any

from starlette.responses import Response
from starlette.staticfiles import StaticFiles

# A year: the name changes with the content.
CACHE_FOREVER = "public, max-age=31536000, immutable"
_COMPRESSIBLE = {".js", ".css", ".svg", ".json", ".map", ".txt", ".html"}
_MIN_BYTES = 1024


class AssetFiles(StaticFiles):
    """StaticFiles for hash-named assets: cached for good, compressible ones gzipped when the browser takes it."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._gzipped: dict[str, tuple[float, bytes]] = {}
        self._lock = threading.Lock()

    def _gzip(self, path: str, mtime: float) -> bytes:
        with self._lock:
            kept = self._gzipped.get(path)
            if kept is not None and kept[0] == mtime:
                return kept[1]
        with open(path, "rb") as handle:
            body = gzip.compress(handle.read(), compresslevel=9, mtime=0)
        with self._lock:
            self._gzipped[path] = (mtime, body)
        return body

    async def get_response(self, path: str, scope: Any) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code not in (200, 304):
            return response
        response.headers["Cache-Control"] = CACHE_FOREVER
        full = getattr(response, "path", None)
        if response.status_code != 200 or not full or os.path.splitext(full)[1].casefold() not in _COMPRESSIBLE:
            return response
        accepts = b"".join(value for name, value in scope.get("headers") or [] if name == b"accept-encoding")
        stat = getattr(response, "stat_result", None) or os.stat(full)
        if b"gzip" not in accepts or stat.st_size < _MIN_BYTES:
            return response
        import asyncio

        body = await asyncio.to_thread(self._gzip, full, stat.st_mtime)
        headers = {
            "Cache-Control": CACHE_FOREVER,
            "Content-Encoding": "gzip",
            "Vary": "Accept-Encoding",
            "Content-Type": response.headers.get("content-type", "application/octet-stream"),
        }
        if "etag" in response.headers:
            headers["ETag"] = response.headers["etag"]
        if "last-modified" in response.headers:
            headers["Last-Modified"] = response.headers["last-modified"]
        return Response(body, headers=headers)


__all__ = ["AssetFiles", "CACHE_FOREVER"]

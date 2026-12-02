"""The built frontend's files: gzipped when the browser takes it, cached for good."""

from __future__ import annotations

import gzip

from fastapi import FastAPI
from fastapi.testclient import TestClient

from bankai.web.static_assets import CACHE_FOREVER, AssetFiles


def test_assets_are_compressed_and_cached_for_good(tmp_path) -> None:
    (tmp_path / "index-abc.js").write_text("console.log('bankai');\n" * 400)
    (tmp_path / "font-abc.woff2").write_bytes(b"\0" * 4000)
    app = FastAPI()
    app.mount("/assets", AssetFiles(directory=tmp_path), name="assets")
    client = TestClient(app)

    js = client.get("/assets/index-abc.js", headers={"Accept-Encoding": "gzip"})
    assert js.status_code == 200 and js.headers["content-encoding"] == "gzip"
    assert js.headers["cache-control"] == CACHE_FOREVER and "javascript" in js.headers["content-type"]
    assert js.text.startswith("console.log")  # the client undoes the gzip
    assert int(js.headers["content-length"]) < 1000

    plain = client.get("/assets/index-abc.js", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.headers["cache-control"] == CACHE_FOREVER

    font = client.get("/assets/font-abc.woff2", headers={"Accept-Encoding": "gzip"})
    assert "content-encoding" not in font.headers and font.headers["cache-control"] == CACHE_FOREVER
    assert client.get("/assets/missing.js").status_code == 404
    assert gzip.decompress(gzip.compress(b"x")) == b"x"

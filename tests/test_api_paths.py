"""Every address the frontend's API client asks for is one the backend serves.

``src/lib/api.ts`` is written by hand beside FastAPI's routes, and the two drift: a renamed or removed endpoint
left a page asking for nothing (a 404 the page shows as an empty list). Generated types would not help much --
almost every endpoint answers a plain ``dict`` -- so this checks what goes wrong in practice: the addresses.
"""

from __future__ import annotations

import re
from pathlib import Path

API_TS = Path(__file__).resolve().parents[1] / "src" / "bankai" / "web" / "frontend" / "src" / "lib" / "api.ts"


def _client_paths() -> set[str]:
    text = API_TS.read_text(encoding="utf-8")
    found = set()
    for match in re.finditer(r"""(['`])(/api/[^'`]*?)\1""", text):
        path = match.group(2).split("?")[0]
        found.add(re.sub(r"\$\{[^}]*\}", "{}", path))
    return found


def _served(path: str, routes: set[str]) -> bool:
    if path in routes:
        return True
    if path.endswith("/"):  # built from pieces: "/api/tracks/" + scope
        return any(route.startswith(path) for route in routes)
    pattern = lambda text: re.escape(text).replace(r"\{\}", "[^/]+")  # noqa: E731
    return any(re.fullmatch(pattern(route), path) or re.fullmatch(pattern(path), route) for route in routes)


def test_every_address_the_client_asks_for_is_served() -> None:
    from bankai.web.app import create_app

    routes = {
        re.sub(r"\{[^}]*\}", "{}", route.path)
        for route in create_app().routes
        if getattr(route, "path", "").startswith("/api/")
    }
    paths = _client_paths()
    assert len(paths) > 150  # the scan still finds the client's addresses
    assert sorted(path for path in paths if not _served(path, routes)) == []

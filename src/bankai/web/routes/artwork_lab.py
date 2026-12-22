"""Routes: the artwork lab (web/artwork_lab.py) -- how a title's automatic artwork is decided, and what other
numbers would decide. Reads only: nothing in the library changes from here."""


import asyncio
from typing import Any

from fastapi import Request


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    HTTPException = ctx["HTTPException"]
    snaps = ctx["snaps"]

    async def _cards() -> dict:
        return (await snaps["mas_library"].get()).value or {}

    @app.get("/api/artwork-lab/titles")
    async def artwork_lab_titles() -> dict:
        from bankai.web import artwork_lab

        cards = await _cards()
        return {"titles": await asyncio.to_thread(artwork_lab.titles, cards)}

    @app.get("/api/artwork-lab/examples")
    async def artwork_lab_examples() -> dict:
        """Library titles that put the choice to the test, a few per kind of case."""
        from bankai.web import artwork_lab

        cards = await _cards()
        return {"examples": await asyncio.to_thread(artwork_lab.examples, cards)}

    @app.get("/api/artwork-lab/{kind}/{tmdb_id}")
    async def artwork_lab_explain(kind: str, tmdb_id: int, request: Request) -> dict:
        """Every slot of the title, decided with the numbers in the query (the rest as in use)."""
        from bankai.metadata import tmdb
        from bankai.web import artwork_lab, mas_artwork

        if kind not in ("movie", "show"):
            raise HTTPException(status_code=404, detail="kind is movie or show")
        params = dict(request.query_params)
        tuning = artwork_lab.tuning_from(params)
        cards = await _cards()
        card = next((row for row in cards.get("movies" if kind == "movie" else "shows") or []
                     if str(row.get("tmdb_id")) == str(tmdb_id)), None)
        await mas_artwork.root_languages()
        if tmdb.configured():
            # The show's seasons from its folders: off the loop (G:).
            seasons = await asyncio.to_thread(mas_artwork.seasons, card) if card and kind == "show" else set()
            await tmdb.ensure(*mas_artwork.ref(kind, tmdb_id), seasons)
        language = params.get("language") or (artwork_lab._languages(card)[0] if card else "de")
        return await asyncio.to_thread(artwork_lab.explain, kind, tmdb_id, language, tuning, card)

    @app.post("/api/artwork-lab/{kind}/{tmdb_id}/read")
    async def artwork_lab_read(kind: str, tmdb_id: int) -> dict:
        """Read the text and brightness of every candidate not read yet."""
        from bankai.web import artwork_lab

        return await artwork_lab.read_all(kind, tmdb_id)

    return {}

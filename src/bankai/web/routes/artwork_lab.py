"""Routes: the artwork lab (web/artwork_lab.py) -- how a title's automatic artwork is decided, what other
rules would decide, and keeping those rules."""


import asyncio
from typing import Any

from fastapi import Request


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    HTTPException = ctx["HTTPException"]
    snaps = ctx["snaps"]

    async def _cards() -> dict:
        return (await snaps["mas_library"].get()).value or {}

    @app.get("/api/artwork-lab/board")
    async def artwork_lab_board(request: Request) -> dict:
        """The whole library's artwork as in use, what of it deserves a look, and what the rules in the query change."""
        from bankai.web import artwork_lab, mas_artwork

        cards = await _cards()
        await mas_artwork.root_languages()
        tuning = artwork_lab.tuning_from(dict(request.query_params))
        return await asyncio.to_thread(artwork_lab.board, cards, tuning)

    @app.post("/api/artwork-lab/rules")
    async def artwork_lab_rules(req: dict) -> dict:
        """Keep these rules (``rules``) for the automatic choice, and write the pictures of the titles they change."""
        from bankai.web import artwork_lab, artwork_pick, mas_artwork

        cards = await _cards()
        tuning = artwork_lab.tuning_from({key: value for key, value in (req.get("rules") or {}).items() if value is not None})
        await mas_artwork.root_languages()
        before = await asyncio.to_thread(artwork_lab.board, cards, tuning)
        keys = {row["key"] for row in before["titles"] if row.get("after")}
        await asyncio.to_thread(artwork_pick.save_rules, tuning)
        summary = await mas_artwork.run_in_thread(cards, only=keys) if keys else {"written": 0}
        snaps["mas_library"].invalidate()
        return {"titles": len(keys), "written": summary["written"]}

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

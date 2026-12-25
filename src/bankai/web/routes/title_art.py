"""Routes: the pictures and facts the UI draws library titles with (web/title_art.py)."""


import asyncio
from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    HTTPException = ctx["HTTPException"]

    @app.get("/api/title-art")
    async def title_art_all() -> dict:
        """Every library title's backdrop, logo and poster, by its ids."""
        from bankai.web import title_art

        return {"titles": await asyncio.to_thread(title_art.every)}

    @app.get("/api/title-art/{title_id}")
    async def title_art_one(title_id: str) -> dict:
        """One title's plot, rating, runtime, genres and people."""
        from bankai.web import title_art

        found = await asyncio.to_thread(title_art.one, title_id)
        if found is None:
            raise HTTPException(status_code=404, detail="Not in the library index")
        return found

    return {}

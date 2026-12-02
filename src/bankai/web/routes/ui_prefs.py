"""Routes: UI settings kept for every device.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        asyncio,
    )
    HTTPException = ctx["HTTPException"]

    @app.get("/api/ui/prefs")
    async def ui_prefs_all() -> dict:
        from bankai.web import ui_prefs

        return {"prefs": await asyncio.to_thread(ui_prefs.load)}

    @app.put("/api/ui/prefs/{key}")
    async def ui_prefs_put(key: str, req: dict) -> dict:
        """Keep one setting: ``{"value": ...}``; a null value forgets it."""
        from bankai.web import ui_prefs

        try:
            await asyncio.to_thread(ui_prefs.save, key, req.get("value"))
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"ok": True}

    return {}

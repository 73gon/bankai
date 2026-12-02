"""Routes: Oversized videos encoded again on the GPU.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        Request,
        asyncio,
    )
    HTTPException = ctx["HTTPException"]
    _state_files = ctx["_state_files"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    async def _encode_payload() -> dict:
        from bankai.web import encode_library

        return await asyncio.to_thread(encode_library.overview)

    # Kept built like the other tabs; rebuilt every few seconds for the encode's progress.
    snaps.add(
        "encode", _encode_payload,
        inputs=_state_files("encode_state.json", "encode_queue.json", "track_inventory.json"),
        tags={"encode"}, min_interval=2.0, max_age=4.0,
    )

    @app.get("/api/encode", response_model=None)
    async def encode_overview(request: Request):
        """Each library's switch, what it would encode, what is being encoded and what was done."""
        return snapshots_mod.response(await snaps["encode"].get(), request)

    def _paths(req: dict) -> list[str]:
        paths = req.get("paths")
        if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
            raise HTTPException(status_code=422, detail="paths is a list of files")
        return paths

    @app.post("/api/encode/queue")
    async def encode_enqueue(req: dict) -> dict:
        """Queue files to encode, in the order given: ``{"paths": [...]}``."""
        from bankai.web import encode_library

        return await asyncio.to_thread(encode_library.enqueue, _paths(req))

    @app.post("/api/encode/queue/front")
    async def encode_to_front(req: dict) -> dict:
        """Move queued files to the front of the queue: ``{"paths": [...]}``."""
        from bankai.web import encode_library

        return {"moved": await asyncio.to_thread(encode_library.to_front, _paths(req))}

    @app.post("/api/encode/queue/remove")
    async def encode_dequeue(req: dict) -> dict:
        """Take files out of the queue: ``{"paths": [...]}``, or ``{"all": true}``."""
        from bankai.web import encode_library

        paths = None if req.get("all") is True else _paths(req)
        return {"removed": await asyncio.to_thread(encode_library.dequeue, paths)}

    return {}

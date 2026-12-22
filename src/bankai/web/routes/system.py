"""Routes: Updates and the VPN.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web import (
        app as app_mod,  # looked up when called: the tests put another in its place
    )
    from bankai.web.app import (
        _forget_vpn_status,
        _gluetun_get,
        _gluetun_vpn_status,
        _laptop_vpn_status,
        _vpn_status,
        asyncio,
        get_settings,
        subprocess,
    )
    HTTPException = ctx["HTTPException"]

    @app.get("/api/update/status")
    async def update_status() -> dict:
        from bankai.web import updates

        updates.trigger_check()
        return updates.status()

    @app.post("/api/update/check")
    async def update_check() -> dict:
        from bankai.web import updates

        return await asyncio.to_thread(updates.check)

    @app.post("/api/update/apply")
    async def update_apply() -> dict:
        from bankai.web import updates

        try:
            return await asyncio.to_thread(updates.start)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.get("/api/vpn/status")
    def vpn_status() -> dict:
        return _vpn_status()

    @app.post("/api/vpn/connect")
    def vpn_connect() -> dict:
        _forget_vpn_status()
        if get_settings().vpn.control_url:
            # gluetun reconnects by itself, so "connect" asks it to bring the
            # tunnel back up now rather than at its next health check.
            try:
                _gluetun_get("/v1/vpn/status", method="PUT", json_body={"status": "running"})
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"VPN reconnect failed: {exc}") from exc
            return _gluetun_vpn_status()
        try:
            result = app_mod._laptop_vpn_command("connect", timeout=75)
        except (OSError, subprocess.SubprocessError) as exc:
            raise HTTPException(status_code=502, detail=f"VPN connection failed: {exc}") from exc
        if result.returncode != 0:
            output = (result.stderr or result.stdout or "NordVPN connect failed").strip()
            raise HTTPException(status_code=502, detail=output[:500])
        return _laptop_vpn_status()

    return {}

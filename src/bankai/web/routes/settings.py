"""Routes: Settings.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any

from bankai.config import reset_settings_cache


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (  # noqa: F401 -- app.py's own names, as the code used them there
        Any,
        SAFE_SETTING_KEYS,
        SettingRequest,
        _is_secret_key,
        _validate_setting_value,
        get_settings,
    )
    HTTPException = ctx["HTTPException"]

    @app.get("/api/settings")
    def settings_get() -> dict:
        s = get_settings()
        data = s.model_dump(mode="json")
        out: list[dict] = []
        for key in sorted(SAFE_SETTING_KEYS):
            parts = key.split(".")
            cur: Any = data
            for part in parts:
                cur = cur.get(part) if isinstance(cur, dict) else None
            secret = _is_secret_key(key)
            out.append(
                {
                    "key": key,
                    "value": cur,
                    "secret": secret,
                    "is_set": bool(cur),
                }
            )
        return {"settings": out}

    @app.post("/api/settings")
    def settings_set(req: SettingRequest) -> dict:
        if req.key not in SAFE_SETTING_KEYS:
            raise HTTPException(status_code=403, detail="key not editable via web")
        from bankai.cli.main import _set_config_value

        try:
            value = _validate_setting_value(req.key, req.value)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        path, _written = _set_config_value(req.key, value)
        reset_settings_cache()
        if req.key.startswith(("anime.animez_", "avistaz.")):
            from bankai.web import avistaz

            avistaz.forget_token("animez" if req.key.startswith("anime.") else "avistaz")
        if req.key in {"anime.erai_username", "anime.erai_password"}:
            from bankai.web import erai_subs

            # New credentials are tried at once, not after a failed login's pause.
            erai_subs.reset()
        return {"key": req.key, "saved": True, "path": str(path)}

    return {}

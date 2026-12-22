"""How each Prowlarr indexer is doing: the Dashboard's Indexers panel.

Prowlarr's own counters miss the worst case. A site behind Cloudflare passes Prowlarr's test when added and then
answers every search "successfully" with nothing (EZTV did from Oct 27 to 31 2026, unnoticed for four days):
no failure is counted. So the last day of Prowlarr's query history is read per indexer -- how many searches,
how many failed, how many found something -- beside its backoff (``indexerstatus``: disabled until when) and
its FlareSolverr tag, and each indexer gets a verdict and what to do about it.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from bankai import net
from bankai.config import get_settings

WINDOW_HOURS = 24
# A day's searches with none finding anything: the indexer answers but cannot search (Cloudflare, a dead mirror).
EMPTY_AFTER = 8
SLOW_MS = 20_000
_KEEP_SECONDS = 120.0
_PAGES = 10
_PAGE_SIZE = 500

_kept: tuple[float, dict[str, Any]] | None = None


def _when(value: object) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def _int(value: object) -> int:
    try:
        return int(str(value))
    except ValueError:
        return 0


def verdict(row: dict[str, Any], now: datetime) -> tuple[str, str]:
    """(state, advice) of one indexer's numbers: ok, off, backing_off, failing, empty, slow, idle."""
    if not row["enabled"]:
        return "off", "Turned off in Prowlarr."
    till = _when(row.get("disabled_till"))
    if till and till > now:
        return "backing_off", f"Prowlarr stopped searching it after failures, until {till.astimezone().strftime('%H:%M')}."
    queries, failed, found = row["queries"], row["failed"], row["found"]
    if queries == 0:
        return "idle", "Not searched in the last day."
    if failed >= max(3, queries // 2):
        return "failing", "Most searches fail: the site may be down, moved, or blocking Prowlarr."
    if found == 0 and queries - failed >= EMPTY_AFTER:
        if row["flaresolverr"]:
            return "empty", "Answers every search with nothing, though it goes through FlareSolverr: the site may have changed."
        return "empty", "Answers every search with nothing: likely behind Cloudflare. Give it the flaresolverr tag in Prowlarr."
    if row["avg_ms"] and row["avg_ms"] > SLOW_MS:
        return "slow", "Searches take over 20 s: they hold up every search that waits for it."
    return "ok", ""


async def _history(client: httpx.AsyncClient, since: datetime) -> list[dict[str, Any]]:
    """The query history since ``since``, newest first (a page at a time until older)."""
    rows: list[dict[str, Any]] = []
    for page in range(1, _PAGES + 1):
        response = await client.get(
            "/api/v1/history",
            params={"page": page, "pageSize": _PAGE_SIZE, "sortKey": "date", "sortDirection": "descending", "eventType": 2},
        )
        response.raise_for_status()
        records = response.json().get("records") or []
        rows.extend(records)
        if not records or (_when(records[-1].get("date")) or since) < since:
            break
    return rows


async def report(*, fresh: bool = False) -> dict[str, Any]:
    """Every indexer's state over the last day; kept two minutes."""
    global _kept
    if not fresh and _kept is not None and time.monotonic() - _kept[0] < _KEEP_SECONDS:
        return _kept[1]
    settings = get_settings().prowlarr
    now = datetime.now(UTC)
    since = now - timedelta(hours=WINDOW_HOURS)
    async with net.async_client(base_url=settings.url.rstrip("/"), headers={"X-Api-Key": settings.api_key}, timeout=30) as client:
        try:
            indexers = (await client.get("/api/v1/indexer")).raise_for_status().json()
            status = (await client.get("/api/v1/indexerstatus")).raise_for_status().json()
            tags = (await client.get("/api/v1/tag")).raise_for_status().json()
            history = await _history(client, since)
        except (httpx.HTTPError, ValueError) as exc:
            result = {"reachable": False, "error": str(exc) or type(exc).__name__, "indexers": [], "checked_at": time.time()}
            _kept = (time.monotonic(), result)
            return result
    flare = {int(tag["id"]) for tag in tags if "flaresolverr" in str(tag.get("label") or "").lower()}
    backoff = {int(row["indexerId"]): row for row in status if row.get("indexerId") is not None}
    numbers: dict[int, dict[str, Any]] = {}
    for record in history:
        stamp = _when(record.get("date"))
        if stamp is None or stamp < since or record.get("indexerId") is None:
            continue
        data = record.get("data") or {}
        if data.get("cached") == "1":
            continue
        one = numbers.setdefault(int(record["indexerId"]), {"queries": 0, "failed": 0, "found": 0, "ms": 0, "last_found": None})
        one["queries"] += 1
        one["ms"] += _int(data.get("elapsedTime"))
        if not record.get("successful"):
            one["failed"] += 1
        elif _int(data.get("queryResults")) > 0:
            one["found"] += 1
            if one["last_found"] is None:
                one["last_found"] = stamp.timestamp()
    rows = []
    for indexer in sorted(indexers, key=lambda row: str(row.get("name") or "").lower()):
        iid = int(indexer["id"])
        seen = numbers.get(iid, {"queries": 0, "failed": 0, "found": 0, "ms": 0, "last_found": None})
        row = {
            "id": iid,
            "name": indexer.get("name") or f"Indexer {iid}",
            "enabled": bool(indexer.get("enable")),
            "flaresolverr": bool(flare & {int(tag) for tag in indexer.get("tags") or []}),
            "disabled_till": (backoff.get(iid) or {}).get("disabledTill"),
            "last_failure": (backoff.get(iid) or {}).get("mostRecentFailure"),
            "queries": seen["queries"],
            "failed": seen["failed"],
            "found": seen["found"],
            "avg_ms": round(seen["ms"] / seen["queries"]) if seen["queries"] else None,
            "last_found": seen["last_found"],
        }
        row["state"], row["advice"] = verdict(row, now)
        rows.append(row)
    result = {
        "reachable": True,
        "window_hours": WINDOW_HOURS,
        "indexers": rows,
        "problems": sum(row["state"] not in {"ok", "idle", "off"} for row in rows),
        "checked_at": time.time(),
    }
    _kept = (time.monotonic(), result)
    return result

"""The Dashboard's Indexers panel: each indexer's verdict from a day of Prowlarr's history."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from bankai.web.prowlarr_health import verdict

NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)


def _row(**changes) -> dict:
    row = {"enabled": True, "disabled_till": None, "queries": 40, "failed": 0, "found": 30, "avg_ms": 400, "flaresolverr": False}
    row.update(changes)
    return row


def test_a_healthy_indexer_needs_nothing() -> None:
    assert verdict(_row(), NOW) == ("ok", "")


def test_answering_every_search_with_nothing_is_flagged_though_nothing_failed() -> None:
    """EZTV behind Cloudflare, Oct 2026: every search "successful", none finding anything, Prowlarr silent."""
    state, advice = verdict(_row(found=0), NOW)
    assert state == "empty" and "flaresolverr tag" in advice
    state, advice = verdict(_row(found=0, flaresolverr=True), NOW)
    assert state == "empty" and "site may have changed" in advice
    # A few empty searches are just searches that found nothing.
    assert verdict(_row(queries=5, found=0), NOW)[0] == "ok"


def test_prowlarr_s_backoff_failures_and_slowness() -> None:
    assert verdict(_row(disabled_till=(NOW + timedelta(minutes=20)).isoformat()), NOW)[0] == "backing_off"
    assert verdict(_row(disabled_till=(NOW - timedelta(minutes=20)).isoformat()), NOW)[0] == "ok"
    assert verdict(_row(failed=25), NOW)[0] == "failing"
    assert verdict(_row(avg_ms=25_000), NOW)[0] == "slow"
    assert verdict(_row(queries=0, found=0), NOW)[0] == "idle"
    assert verdict(_row(enabled=False), NOW)[0] == "off"

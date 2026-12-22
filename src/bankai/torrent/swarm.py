"""Whether a torrent's seeds are really there: its swarm asked, not a site's number believed.

The reviews showed the seeder count an indexer listed -- a number somebody counted once, months ago as often as
not -- and most releases of "1 seeder" were dead while others listed as 1 had a dozen (Dec 2026). ``check`` runs
``swarm_probe.py`` inside qBittorrent's container (behind the VPN: nothing of it leaves by the home connection),
which connects to the peers and asks what they hold. Each answer is kept per info hash in ``swarm.json``, and
``verdict`` reads the last few together:

* ``alive``: a seed answered (or peers holding every piece between them) within ``ALIVE_FOR``;
* ``dead``: nobody did, twice at least ``DEAD_SPAN`` apart, and no tracker counts a seed -- or four times over two
  days though a tracker counts a few (a stale count, or a seed nobody can reach);
* ``unsure``: nobody answered yet, too early to say;
* ``unchecked``: not asked yet, or cannot be (a private tracker's torrent is never asked for outside it).

Dead ones are looked at again now and then: a seed may come back.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from bankai.atomic import write_json
from bankai.config import get_settings
from bankai.kept_json import KeptJson, a_dict
from bankai.logging import get_logger
from bankai.web.state_lock import StateLock

log = get_logger(__name__)

HOUR = 3600.0
ALIVE_FOR = 4 * 24 * HOUR
DEAD_SPAN = 5 * HOUR
# Trackers counting this many seeds are believed over peers that did not answer.
BELIEVED = 5
STUBBORN_CHECKS, STUBBORN_SPAN = 4, 48 * HOUR
# Asked again after this long, by what the last answers said. Seven hours: another time of day each time.
AGAIN = {"alive": 3 * 24 * HOUR, "unsure": 7 * HOUR, "dead": 4 * 24 * HOUR}
CHECKS_KEPT = 8
FORGET = 60 * 24 * HOUR
PER_PASS = 120
AT_ONCE = 12
# Fewer trackers and DHT nodes answering than this and it was our connection, not the torrent.
MIN_TRACKERS = 3
# Releases known by an indexer's link alone: the link is read for its hash, a few a pass (each is a grab there).
LINKS_PER_PASS = 15
LINK_RETRY = 48 * HOUR

progress: dict[str, Any] = {}
_LOCK = StateLock("swarm")


def _store() -> Path:
    from bankai.cli import bgjobs

    return bgjobs.jobs_root().parent / "swarm.json"


_KEPT: KeptJson[dict] = KeptJson(lambda: _store(), a_dict, dict, recheck=1.0)


def available() -> bool:
    """Only with qBittorrent behind gluetun: a swarm is never asked over the home connection."""
    vpn = get_settings().vpn
    return bool(vpn.control_url and vpn.container)


def _change(edit: Any) -> None:
    with _LOCK:
        _KEPT.forget()
        data = dict(_KEPT.get())
        data["torrents"], data["links"] = dict(data.get("torrents") or {}), dict(data.get("links") or {})
        edit(data)
        path = _store()
        path.parent.mkdir(parents=True, exist_ok=True)
        write_json(path, data)
        _KEPT.forget()


# ---- a release's torrent ----------------------------------------------------------------------------

_LINKS = ("magnet_uri", "torrent_url", "download_url")


def info_hash(row: dict[str, Any]) -> str | None:
    if re.fullmatch(r"[0-9a-fA-F]{40}", str(row.get("info_hash") or "")):
        return str(row["info_hash"]).casefold()
    for key in _LINKS:
        found = re.search(r"btih:([0-9a-fA-F]{40})", str(row.get(key) or ""))
        if found:
            return found.group(1).casefold()
    link = (_KEPT.get().get("links") or {}).get(str(row.get("id")))
    return link.get("hash") if link else None


def private(row: dict[str, Any]) -> bool:
    """A private tracker's torrent: asking the public swarm for it is against its rules, and finds nobody."""
    from bankai.web import avistaz, torrent_files

    if row.get("source") == "animez" or any(avistaz.site_of(str(row.get(key) or "")) for key in (*_LINKS, "info_url")):
        return True
    link = (_KEPT.get().get("links") or {}).get(str(row.get("id"))) or {}
    return bool(row.get("private") or link.get("private") or (torrent_files.known(info_hash(row)) or {}).get("private"))


def _trackers(row: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for key in _LINKS:
        link = str(row.get(key) or "")
        if link.casefold().startswith("magnet:"):
            out += parse_qs(urlsplit(link).query).get("tr", [])
    return list(dict.fromkeys(out))


async def _read_link(row: dict[str, Any]) -> dict[str, Any]:
    """The hash behind an indexer's link."""
    from bankai.processor.direct import _link
    from bankai.torrent import uploads

    url = next((str(row.get(key)) for key in _LINKS if str(row.get(key) or "").casefold().startswith(("http://", "https://"))), "")
    if not url:
        return {"at": time.time(), "failed": "no link"}
    try:
        _magnet, data, found = await _link(None, url)
        facts = await asyncio.to_thread(uploads.read, data) if data else {}
        return {"at": time.time(), "hash": found.casefold() if found else None, "private": bool(facts.get("private"))}
    except Exception as exc:
        return {"at": time.time(), "failed": str(exc) or type(exc).__name__}


# ---- what the checks say ----------------------------------------------------------------------------


def _answered(check: dict[str, Any]) -> bool:
    return bool(check.get("seeds")) or float(check.get("whole") or 0) >= 1


def _state(checks: list[dict[str, Any]], now: float) -> str:
    if not checks:
        return "unchecked"
    if any(_answered(check) and now - check["at"] < ALIVE_FOR for check in checks):
        # Seen lately: one evening's silence does not bury it.
        return "alive"
    silent: list[dict[str, Any]] = []
    for check in reversed(checks):
        if _answered(check):
            break
        silent.append(check)
    if not silent:
        return "unsure"  # a seed answered, too long ago to go by
    span = silent[0]["at"] - silent[-1]["at"]
    counted = max(int(check.get("listed") or 0) for check in silent)
    if len(silent) >= 2 and span >= DEAD_SPAN and counted == 0:
        return "dead"
    if len(silent) >= STUBBORN_CHECKS and span >= STUBBORN_SPAN and counted < BELIEVED:
        return "dead"
    return "unsure"


def verdict(row: dict[str, Any]) -> dict[str, Any]:
    """{state, seeds, listed, whole, checked_at, alive_at} of a release, as its last checks say."""
    found = info_hash(row)
    checks = ((_KEPT.get().get("torrents") or {}).get(found or "") or {}).get("checks") or []
    state = _state(checks, time.time())
    if state == "unchecked":
        return {"state": state}
    last = checks[-1]
    return {
        "state": state,
        "seeds": last.get("seeds") or 0,
        "listed": last.get("listed") or 0,
        "whole": last.get("whole") or 0,
        "checks": len(checks),
        "checked_at": last["at"],
        "alive_at": max((check["at"] for check in checks if _answered(check)), default=None),
    }


def dress(release: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    """A review's release with its verdict (``swarm``), its seeder number the swarm's instead of the site's."""
    said = release["swarm"] = verdict(row)
    if said["state"] == "alive":
        release["seeders"] = max(said["seeds"], said["listed"], 1)
    elif said["state"] == "dead" or (said["state"] == "unsure" and not said["listed"]):
        release["seeders"] = 0
    elif said["state"] == "unsure":
        release["seeders"] = said["listed"]
    return release


def dead(row: dict[str, Any]) -> bool:
    return verdict(row)["state"] == "dead"


def of_hash(found: str | None) -> dict[str, Any] | None:
    """The verdict of a torrent being downloaded, for the queues; None when never asked."""
    said = verdict({"info_hash": found}) if found else {"state": "unchecked"}
    return None if said["state"] == "unchecked" else said


def of_torrent(torrent: Any) -> dict[str, Any] | None:
    """An unfinished torrent of qBittorrent's: seeds sending to it now, else what the last checks said. Its seed count
    alone says nothing: it counts addresses still being tried (Seven Deadly Sins "1 seed", 68 h without a byte)."""
    if torrent.progress >= 1:
        return None
    if torrent.seeds and torrent.dlspeed:
        return {"state": "alive", "seeds": torrent.seeds, "listed": torrent.seeds_total, "connected": True}
    return of_hash(torrent.hash)


# ---- asking -----------------------------------------------------------------------------------------


async def _probe(torrents: list[dict[str, Any]], *, seconds: float) -> list[dict[str, Any]]:
    """swarm_probe.py run by the python in qBittorrent's container, its text handed over (nothing is installed there)."""
    source = Path(__file__).with_name("swarm_probe.py").read_text(encoding="utf-8")
    process = await asyncio.create_subprocess_exec(
        "docker", "exec", "-i", "-u", "1000", get_settings().vpn.container, "python3", "-c", source,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    asked = json.dumps({"torrents": torrents, "at_once": AT_ONCE, "seconds": seconds}).encode()
    try:
        out, err = await asyncio.wait_for(process.communicate(asked), seconds + 60)
    except (TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.kill()
        raise
    if process.returncode:
        raise RuntimeError(f"the swarm probe ended with {process.returncode}: {err.decode(errors='replace').strip()[-300:]}")
    return [json.loads(line) for line in out.decode().splitlines() if line.startswith("{")]


async def check(rows: list[dict[str, Any]]) -> dict[str, int]:
    """Ask the swarms of these releases now and keep what they said. The page's own check does not wait for the
    pass's to end (five minutes): only writing the store is one at a time."""
    if not available():
        raise RuntimeError("qBittorrent does not run behind gluetun here: swarms are not asked over the home connection")
    links: dict[str, Any] = {}
    for row in [one for one in rows if not info_hash(one) and not private(one)][:LINKS_PER_PASS]:
        links[str(row["id"])] = await _read_link(row)
    if links:
        await asyncio.to_thread(_change, lambda data: data["links"].update(links))
    torrents = {
        found: {"hash": found, "trackers": _trackers(row)}
        for row in rows if (found := info_hash(row)) and not private(row)
    }
    if not torrents:
        return {"checked": 0, "alive": 0, "silent": 0}
    try:
        progress.update(step=f"Asking {len(torrents)} swarms")
        answers = await _probe(list(torrents.values()), seconds=60 + 45 * (len(torrents) / AT_ONCE + 1))
    finally:
        progress.clear()
    now = time.time()
    good = [one for one in answers if "error" not in one and int(one.get("trackers") or 0) >= MIN_TRACKERS and one.get("dht")]

    def keep(data: dict[str, Any]) -> None:
        for one in good:
            entry = data["torrents"].setdefault(one["hash"], {"checks": []})
            entry["checks"] = [*entry["checks"], {
                "at": now, "seeds": one["seeds"], "reached": one["reached"], "peers": one["peers"], "whole": one["whole"],
                "listed": one.get("listed_seeds") or 0,
            }][-CHECKS_KEPT:]
        for ident, entry in list(data["torrents"].items()):
            if not entry["checks"] or now - entry["checks"][-1]["at"] > FORGET:
                data["torrents"].pop(ident)

    if good:
        await asyncio.to_thread(_change, keep)
    if len(good) < len(torrents):
        log.info("Swarm check: %d of %d torrents gave no usable answer", len(torrents) - len(good), len(torrents))
    alive = sum(1 for one in good if _answered(one))
    return {"checked": len(good), "alive": alive, "silent": len(good) - alive}


def _waiting() -> list[dict[str, Any]]:
    """The releases the reviews show, as their stores keep them."""
    from bankai.web import anime_german, mas_releases

    out: list[dict[str, Any]] = []
    for module in (mas_releases, anime_german):
        shown = module.review()
        stored = module.load()["releases"]
        idents = [one["id"] for title in shown["titles"] for one in title["releases"]] + [one["id"] for one in shown["unmatched"]]
        out += [stored[ident] for ident in idents if ident in stored and stored[ident].get("status") == "review"]
    return out


async def downloads() -> list[dict[str, Any]]:
    """qBittorrent's unfinished torrents, as rows to ask for: running, stalled and stopped ones alike -- not those
    a seed is sending to already."""
    from bankai.web import qbit_listing

    return [
        {"id": one.hash, "info_hash": one.hash, "magnet_uri": one.magnet_uri, "private": one.private, "found_at": float("inf")}
        for one in await qbit_listing.torrents(max_age=60.0) if one.progress < 1 and not (one.seeds and one.dlspeed)
    ]


def _due_at(row: dict[str, Any]) -> float:
    """When a release is to be asked for next; 0 for one never asked."""
    found = info_hash(row)
    if found is None:
        link = (_KEPT.get().get("links") or {}).get(str(row.get("id")))
        return float(link["at"]) + LINK_RETRY if link else 0.0
    said = verdict(row)
    return 0.0 if said["state"] == "unchecked" else said["checked_at"] + AGAIN[said["state"]]


def due(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    now = time.time()
    waiting = [(at, -float(row.get("found_at") or 0), number, row) for number, row in enumerate(rows)
               if (at := _due_at(row)) <= now and not private(row)]
    return [row for *_, row in sorted(waiting, key=lambda one: one[:3])]


async def run() -> dict[str, Any]:
    """One pass: the reviews' releases and qBittorrent's unfinished torrents (these first), never asked for before
    those due again. It only says what it found: no download is stopped or given up for having no seed."""
    if not available():
        return {"skipped": "qBittorrent does not run behind gluetun here"}
    rows = await asyncio.to_thread(_waiting)
    try:
        rows += await downloads()
    except Exception as exc:
        log.info("Swarm check: qBittorrent's torrents not listed: %r", exc)
    wanted = await asyncio.to_thread(due, rows)
    result = await check(wanted[:PER_PASS]) if wanted else {"checked": 0, "alive": 0, "silent": 0}
    gone = await asyncio.to_thread(lambda: sum(1 for row in rows if dead(row)))
    return {**result, "remaining": max(0, len(wanted) - PER_PASS), "dead": gone}


__all__ = ["available", "check", "dead", "downloads", "dress", "due", "of_hash", "of_torrent", "progress", "run", "verdict"]

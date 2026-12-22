"""The artwork lab: how the automatic artwork of a film or show is decided, picture by picture, and what other
numbers (``artwork_pick.Tuning``) would decide -- for tuning the choice on examples, without writing anything.

``explain`` lays out every slot (poster, thumb, logo, backdrop, season posters): each TMDB candidate with its
language, votes, size, the words read on it and which of them count as extra, its verdict and a logo's
brightness; the steps the choice went through; what it picks with the numbers given and with the ones in
use; and what the title's folders hold now. ``examples`` finds library titles that put the choice to the
test (many pictures, few, only advertisements, no thumb with text, dark logos, ...). ``read_all`` reads every
candidate's text and brightness, not only the ones the choice reached, so the lab's numbers are complete.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict, fields
from typing import Any

import httpx

from bankai import net
from bankai.logging import get_logger
from bankai.metadata import tmdb
from bankai.web import artwork_pick, mas_artwork

log = get_logger(__name__)

SLOTS = {"poster": "Poster", "landscape": "Thumb", "logo": "Logo", "fanart": "Backdrop"}


def tuning_from(params: dict[str, Any]) -> artwork_pick.Tuning:
    """A Tuning from query parameters; what is not given stays as in use."""
    base = asdict(artwork_pick.TUNING)
    for field in fields(artwork_pick.Tuning):
        raw = params.get(field.name)
        if raw in (None, ""):
            continue
        current = base[field.name]
        if isinstance(current, bool) or field.name == "textless_thumb":
            base[field.name] = str(raw).casefold() in ("1", "true", "yes", "on")
        elif field.name == "title_language":
            base[field.name] = str(raw) if str(raw) in ("auto", "de", "en") else None
        elif isinstance(current, int):
            base[field.name] = int(float(raw))
        else:
            base[field.name] = float(raw)
    return artwork_pick.Tuning(**base)


def _candidate(item: dict, titles: dict[str, str], tuning: artwork_pick.Tuning, size: str) -> dict[str, Any]:
    words = artwork_pick._readings().get(str(item.get("path")))
    report = artwork_pick.word_report(words, titles, tuning) if words is not None else None
    return {
        "path": item["path"],
        "preview": tmdb.url(item["path"], size),
        "url": tmdb.url(item["path"]),
        "lang": item.get("lang"),
        "votes": item.get("votes"),
        "count": item.get("count"),
        "width": item.get("w"),
        "height": item.get("h"),
        "read": words is not None,
        "words": report,
        "extra": sum(row["letters"] for row in report if row["extra"]) if report is not None else None,
        "foreign": artwork_pick.foreign_script(words, tuning) if words is not None else None,
        "verdict": artwork_pick.verdict(item, titles, tuning),
        "tone": artwork_pick.tone(item),
    }


def _texted_slot(items: list[dict], wanted: list[str], titles: dict[str, str], tuning: artwork_pick.Tuning,
                 size: str, textless_fallback: bool) -> tuple[list[dict], list[str]]:
    """A poster's, thumb's or season poster's candidates in the order the choice looks at them, and its steps."""
    groups = artwork_pick.ranked(items, wanted)
    reading = artwork_pick.available()
    out: list[dict] = []
    steps: list[str] = []
    decided = False
    first_ad = None
    for number, group in enumerate(groups):
        label = wanted[number] if number < len(wanted) and group and group[0].get("lang") == wanted[number] else "other languages"
        for position, item in enumerate(group):
            row = _candidate(item, titles, tuning, size)
            row["group"] = label
            row["position"] = position + 1
            row["looked"] = position < tuning.look and not decided
            out.append(row)
            if not row["looked"]:
                continue
            name = f"{label} #{position + 1}"
            seen = row["verdict"]
            if seen == "clean" or (seen is None and not reading):
                steps.append(f"{name}: clean ({row['extra'] or 0} extra letters, up to {tuning.slack} allowed) -> taken")
                decided = True
            elif seen is None:
                steps.append(f"{name}: not read yet -> taken for now (unread)")
                decided = True
            elif seen == "foreign":
                steps.append(f"{name}: text in another script -> passed over")
            else:
                extra = [w["word"] for w in row["words"] or [] if w["extra"]]
                steps.append(f"{name}: advertisement, {row['extra']} extra letters ({', '.join(extra[:6])}) -> passed over")
                first_ad = first_ad or name
        if not decided and len(group) > tuning.look:
            steps.append(f"{label}: {len(group) - tuning.look} more not looked at (look = {tuning.look})")
    if not groups:
        steps.append("no picture with text")
    elif not decided:
        steps.append(f"no clean one: the best in our script ({first_ad}) or else the first" if first_ad else
                     "no clean one, none in our script: the first")
    textless = [item for item in items if not item.get("lang")]
    for position, item in enumerate(textless):
        row = _candidate(item, titles, tuning, size)
        row.update(group="textless", position=position + 1, looked=False)
        out.append(row)
    if not groups and textless_fallback and textless:
        steps.append("textless fallback: the best voted textless one")
    return out, steps


def _logo_slot(logos: list[dict], wanted: list[str], tuning: artwork_pick.Tuning) -> tuple[list[dict], list[str]]:
    groups, rest = mas_artwork._logo_groups(logos, wanted)
    out: list[dict] = []
    steps: list[str] = []
    decided = False
    for label, group in [*((group[0].get("lang"), group) for group in groups), ("other languages", rest)]:
        for position, item in enumerate(group):
            row = _candidate(item, {}, tuning, "w300")
            row.update(group=label, position=position + 1, looked=False)
            out.append(row)
            if decided or position >= tuning.tone_look or (label == "other languages" and groups):
                continue
            row["looked"] = True
            tone = row["tone"]
            if tone is None:
                steps.append(f"{label} #{position + 1}: brightness not measured -> taken for now")
                decided = True
            elif tone >= tuning.dark:
                steps.append(f"{label} #{position + 1}: brightness {tone:.2f} >= {tuning.dark} -> taken")
                decided = True
            else:
                steps.append(f"{label} #{position + 1}: brightness {tone:.2f} < {tuning.dark}, dark -> passed over")
    svg = [item for item in logos if not str(item.get("path") or "").casefold().endswith(".png")]
    if svg:
        steps.append(f"{len(svg)} SVG-only logo(s) left out (Jellyfin reads logo.png)")
    if not decided:
        steps.append("only dark logos: the best voted stays" if out else "no logo on TMDB")
    return out, steps


def _on_disk(kind: str, card: dict[str, Any] | None) -> dict[str, list[dict[str, Any]]]:
    """What each slot's files hold now: path, the folder's library language, and the URL bankai wrote there."""
    from bankai.web import anime_layout

    if not card:
        return {}
    try:
        sources = json.loads(anime_layout._pictures_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        sources = {}
    out: dict[str, list[dict[str, Any]]] = {}
    for slot, pairs in mas_artwork._targets(kind, card).items():
        out[slot] = [{"path": str(path), "language": language, "url": sources.get(str(path))} for path, language in pairs]
    return out


def explain(kind: str, tmdb_id: int, language: str, tuning: artwork_pick.Tuning,
            card: dict[str, Any] | None = None) -> dict[str, Any]:
    """Every slot of one title, decided with ``tuning``, beside the choice with the numbers in use."""
    kept = tmdb.images(*mas_artwork.ref(kind, tmdb_id))
    titles = kept.get("titles") or {}
    wanted = artwork_pick.languages(language, titles, tuning=tuning)
    tried = mas_artwork.automatic(kind, tmdb_id, language, tuning, kept)
    current = mas_artwork.automatic(kind, tmdb_id, language, artwork_pick.TUNING, kept)
    disk = _on_disk(kind, card)
    slots = []
    for slot, label in SLOTS.items():
        if slot in ("poster", "landscape"):
            items = kept.get(mas_artwork.AUTOMATIC[slot]) or []
            candidates, steps = _texted_slot(items, wanted, titles, tuning, "w342" if slot == "poster" else "w300",
                                             slot == "landscape" and tuning.textless_thumb)
        elif slot == "logo":
            candidates, steps = _logo_slot(kept.get("logos") or [], wanted, tuning)
        else:
            textless = [item for item in kept.get("backdrops") or [] if not item.get("lang")]
            candidates = [{**_candidate(item, titles, tuning, "w300"), "group": "textless", "position": n + 1, "looked": n == 0}
                          for n, item in enumerate(textless)]
            steps = ["the best voted textless backdrop (the title would sit under Jellyfin's own)" if textless else "no textless backdrop"]
        slots.append(_slot(slot, label, candidates, steps, tried, current, disk))
    for number, posters in sorted((kept.get("seasons") or {}).items(), key=lambda pair: int(pair[0])):
        slot = f"season:{number}"
        candidates, steps = _texted_slot(posters or [], wanted, titles, tuning, "w342", False)
        slots.append(_slot(slot, f"Season {number}", candidates, steps, tried, current, disk))
    return {
        "kind": kind,
        "tmdb_id": tmdb_id,
        "name": (card or {}).get("title") or titles.get("en") or str(tmdb_id),
        "year": (card or {}).get("year"),
        "titles": titles,
        "language": language,
        "wanted": wanted,
        "titles_differ": artwork_pick.titles_differ(titles),
        "tuning": asdict(tuning),
        "defaults": asdict(artwork_pick.TUNING),
        "reader": artwork_pick.available(),
        "fetched": bool(kept),
        "slots": slots,
    }


def _slot(slot: str, label: str, candidates: list[dict], steps: list[str], tried: dict, current: dict,
          disk: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    url, verdict = tried.get(slot, (None, "none"))
    now_url, now_verdict = current.get(slot, (None, "none"))
    for row in candidates:
        row["chosen"] = row["url"] == url
        row["chosen_now"] = row["url"] == now_url
    return {
        "slot": slot, "label": label, "url": url, "verdict": verdict, "url_now": now_url, "verdict_now": now_verdict,
        "changed": url != now_url or verdict != now_verdict, "steps": steps, "candidates": candidates, "files": disk.get(slot, []),
    }


# -- examples ---------------------------------------------------------------------------------------------


def _languages(card: dict[str, Any]) -> list[str]:
    rows = card.get("episodes") if card.get("episodes") is not None else card.get("files")
    found = {mas_artwork.language_of(str(row["root"])) for row in rows or [] if row.get("root")}
    return sorted(found) or ["de"]


def titles(cards: dict[str, Any]) -> list[dict[str, Any]]:
    """Every library film and show with a TMDB match: what the lab can open."""
    out = []
    for kind, rows in (("movie", cards.get("movies") or []), ("show", cards.get("shows") or [])):
        for card in rows:
            if card.get("tmdb_id"):
                out.append({"kind": kind, "tmdb_id": int(card["tmdb_id"]), "name": card.get("title") or card["key"],
                            "year": card.get("year"), "key": card["key"], "languages": _languages(card)})
    return sorted(out, key=lambda row: str(row["name"]).casefold())


def examples(cards: dict[str, Any]) -> list[dict[str, Any]]:
    """Library titles that put the choice to the test, a few per kind of case, each with why."""
    picks: dict[str, list[dict[str, Any]]] = {}
    stats = []
    for row in titles(cards):
        kept = tmdb.images(*mas_artwork.ref(row["kind"], row["tmdb_id"]))
        if not kept:
            continue
        language = row["languages"][0]
        titles_ = kept.get("titles") or {}
        wanted = artwork_pick.languages(language, titles_)
        choice = mas_artwork.automatic(row["kind"], row["tmdb_id"], language, kept=kept)
        posters, backdrops, logos = (kept.get(key) or [] for key in ("posters", "backdrops", "logos"))
        texted_backdrops = [item for item in backdrops if item.get("lang")]
        groups, _rest = mas_artwork._logo_groups(logos, wanted)
        tones = [artwork_pick.tone(item) for group in groups for item in group]
        foreign = any(artwork_pick.foreign(item) for item in [*posters, *texted_backdrops])
        stats.append({**row, "language": language, "count": len(posters) + len(backdrops), "choice": choice,
                      "texted_backdrops": len(texted_backdrops), "logos": len(logos), "foreign": foreign,
                      "dark_logos": bool(tones) and all(tone is not None and tone < artwork_pick.TUNING.dark for tone in tones),
                      "differ": artwork_pick.titles_differ(titles_) and language == "de"})

    def add(case: str, why: str, rows: list[dict[str, Any]], limit: int = 2) -> None:
        for row in rows[:limit]:
            picks.setdefault(f"{row['kind']}:{row['tmdb_id']}", {**{k: row[k] for k in ("kind", "tmdb_id", "name", "year", "languages", "language")},
                                                               "cases": []})["cases"].append({"case": case, "why": why})

    add("many", "the most pictures to choose from", sorted(stats, key=lambda row: -row["count"]))
    add("few", "barely any pictures", sorted((row for row in stats if row["count"]), key=lambda row: row["count"]))
    add("ads", "only advertisements carry the title (poster)", [row for row in stats if row["choice"]["poster"][1] == "ad"])
    add("no-text-thumb", "no backdrop with the title", [row for row in stats if row["choice"]["landscape"][1] == "none"])
    add("unread", "pictures not read yet", [row for row in stats if "unread" in (row["choice"]["poster"][1], row["choice"]["landscape"][1])])
    add("foreign", "text in another script among the pictures", [row for row in stats if row["foreign"]])
    add("dark-logos", "only dark logos in the wanted languages", [row for row in stats if row["dark_logos"]])
    add("no-logo", "no logo on TMDB", [row for row in stats if not row["logos"]])
    add("german-title", "German title differs: German artwork wanted", [row for row in stats if row["differ"]])
    return list(picks.values())


# -- reading every candidate --------------------------------------------------------------------------------


async def read_all(kind: str, tmdb_id: int, *, limit: int = 80) -> dict[str, int]:
    """Read the text of every poster, texted backdrop and season poster, and the brightness of every logo, that
    is not read yet (up to ``limit`` pictures): the lab's numbers for pictures the choice never reached."""
    kept = tmdb.images(*mas_artwork.ref(kind, tmdb_id))
    todo: list[tuple[dict, str]] = []
    for item in kept.get("posters") or []:
        todo.append((item, "poster"))
    for item in kept.get("backdrops") or []:
        if item.get("lang"):
            todo.append((item, "landscape"))
    for posters in (kept.get("seasons") or {}).values():
        todo.extend((item, "poster") for item in posters or [])
    texts = tones = 0
    async with net.async_client(timeout=30, follow_redirects=True) as client:
        if artwork_pick.available():
            for item, slot in todo:
                if texts >= limit:
                    break
                if artwork_pick._readings().get(str(item["path"])) is not None:
                    continue
                try:
                    response = await client.get(tmdb.url(str(item["path"]), artwork_pick._SIZE.get(slot, "w500")))
                    response.raise_for_status()
                except httpx.HTTPError as error:
                    log.debug("lab read %s: %s", item.get("path"), error)
                    continue
                words = await asyncio.to_thread(artwork_pick._read_bytes, response.content)
                artwork_pick._keep(str(item["path"]), words)
                texts += 1
            await asyncio.to_thread(artwork_pick.flush)
        logos = [item for item in kept.get("logos") or [] if str(item.get("path") or "").casefold().endswith(".png")]
        tones = await artwork_pick.read_tones([[item] for item in logos if artwork_pick.tone(item) is None][:limit], client)
    return {"texts": texts, "tones": tones}


__all__ = ["examples", "explain", "read_all", "titles", "tuning_from"]

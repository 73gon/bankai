"""AniRena (anirena.com), an anime torrent index beside nyaa and nekobt (Dec 2026).

Read without an account: the account is for uploading, commenting and the API (which is for uploading). Its
listing is a server-rendered page, ``/?q=<search>&cat=anime&page=N`` (100 rows a page), and its search takes
operators in the query itself, passed on as typed: words (all of them), ``"exact phrase"``,
``group:"Erai-raws"``, ``user:name``, and ``!`` before any of them to leave matches out
(``frieren !720p !group:erai-raws``). Its language filter (``lang=german``) is no help: German subtitles count,
so it leaves every Erai-raws MultiSub in, and uploaders tag a German dub "English" -- German audio is told from
names and descriptions, as on nyaa.

A row has no info hash: the magnet is a redirect (``/torrents/<id>/magnet``), asked only for a release about to
be downloaded or kept by the German review. Seeders are the larger of AniRena's own tracker and the outside
ones it lists in brackets ("1 (2)").
"""

from __future__ import annotations

import html
import json
import re
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode, urlparse

import httpx

from bankai import net
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.web import anime as anime_mod

log = get_logger(__name__)

BASE = "https://www.anirena.com"
PAGE_SIZE = 100
_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_ROW = re.compile(r'<tr data-torrent-id="(?P<id>[0-9a-f-]{36})"[^>]*>(?P<body>.*?)</tr>', re.S)
_UNITS = {"B": 1, "KB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4,
          "KIB": 1024, "MIB": 1024**2, "GIB": 1024**3, "TIB": 1024**4}


def is_anirena_url(url: str) -> bool:
    parsed = urlparse(url.strip())
    host = (parsed.hostname or "").casefold().rstrip(".")
    return parsed.scheme == "https" and host in {"anirena.com", "www.anirena.com"}


def detail_url(torrent_id: str) -> str:
    return f"{BASE}/torrent/{torrent_id}"


def torrent_url(torrent_id: str) -> str:
    return f"{BASE}/torrents/{torrent_id}.torrent"


def torrent_id(url: str) -> str | None:
    """The torrent's id in an AniRena link (its page, its .torrent, its magnet link)."""
    found = _ID.search(url or "") if is_anirena_url(url or "") else None
    return found.group(0) if found else None


def _client() -> httpx.AsyncClient:
    headers = {"User-Agent": get_settings().scraper.user_agent}
    return net.async_client(base_url=BASE, headers=headers, timeout=30, follow_redirects=True)


def _text(raw: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", raw))).strip()


def _size(text: str) -> int:
    found = re.match(r"([\d.]+)\s*([KMGT]?i?B)", text.strip(), re.I)
    if not found:
        return 0
    return int(float(found.group(1)) * _UNITS.get(found.group(2).upper(), 1))


def _count(cell: str, kind: str) -> int:
    """A count as the listing gives it: AniRena's own, and the outside trackers' in brackets; the larger."""
    numbers = [int(n) for n in re.findall(r"\d+", _text(cell))]
    return max(numbers) if numbers else 0


def _cell(body: str, name: str) -> str:
    found = re.search(rf'<td class="{name}[^"]*">(.*?)</td>', body, re.S)
    return found.group(1) if found else ""


def parse_listing(page: str) -> tuple[list[dict[str, Any]], int]:
    """The rows of a listing page, in the shape nyaa's come in (``anime.entry_to_dict``), and how many the
    search found in all."""
    rows: list[dict[str, Any]] = []
    for match in _ROW.finditer(page):
        ident, body = match.group("id"), match.group("body")
        name = re.search(r'class="tl-torrent-name[^"]*"[^>]*>(.*?)</a>', body, re.S)
        if not name:
            continue
        title = _text(name.group(1))
        # The release group is shown apart, before the name: "[Erai-raws]" put back, as the name was uploaded.
        group = re.search(r'class="tl-group"[^>]*>(.*?)</a>', body, re.S)
        if group and _text(group.group(1)) and not title.startswith(_text(group.group(1))):
            title = f"{_text(group.group(1))} {title}"
        size_text = _text(_cell(body, "col-size"))
        when = re.search(r'data-utc="([^"]+)"', _cell(body, "col-date"))
        try:
            published = datetime.strptime(when.group(1), "%Y-%m-%d %H:%M").replace(tzinfo=UTC).isoformat() if when else None
        except ValueError:
            published = None
        uploader = _text(_cell(body, "col-uploader"))
        uploader = None if uploader in {"", "-"} else uploader
        downloads = re.match(r"\s*(\d+)", _text(_cell(body, "col-dl")))
        rows.append({
            "source": "anirena",
            "id": ident,
            "title": title,
            "download_url": torrent_url(ident),
            "detail_url": detail_url(ident),
            "magnet_uri": "",
            "info_hash": "",
            "category_id": "anime",
            "category": _text(re.search(r'<td class="col-cat" title="([^"]*)"', body).group(1)) if 'class="col-cat" title=' in body else "",
            "size": size_text,
            "size_bytes": _size(size_text),
            "seeders": _count(_cell(body, "col-se"), "se"),
            "leechers": _count(_cell(body, "col-le"), "le"),
            "downloads": int(downloads.group(1)) if downloads else 0,
            "comments": 0,
            "trusted": False,
            "remake": False,
            "published_at": published,
            "publisher": anime_mod._publisher(title) or uploader,
            "quality": anime_mod._quality(title),
            "description": "",
            "anilist": None,
        })
    total = re.search(r"of\s+([\d,]+)\s+torrents", page)
    return rows, int(total.group(1).replace(",", "")) if total else len(rows)


async def listing(query: str, *, page: int = 0, client: httpx.AsyncClient | None = None) -> tuple[list[dict[str, Any]], bool, str]:
    """One page of AniRena's anime listing for this search, newest first: its rows, whether more follow, and
    the address asked."""
    params = {"q": query.strip(), "cat": "anime", "page": page + 1, "sort": "date", "order": "desc"}
    if not params["q"]:
        del params["q"]
    url = f"{BASE}/?{urlencode(params)}"
    own = client is None
    client = client or _client()
    try:
        response = await client.get("/", params=params)
        response.raise_for_status()
    finally:
        if own:
            await client.aclose()
    rows, total = parse_listing(response.text)
    return rows, (page + 1) * PAGE_SIZE < total, url


def _publisher_matches(publisher: str, row: dict[str, Any]) -> bool:
    wanted = anime_mod._compact(publisher)
    names = [row.get("publisher") or "", anime_mod._publisher(row["title"]) or ""]
    return bool(wanted) and any(wanted in anime_mod._compact(name) for name in names)


async def search(
    query: str = "",
    *,
    page: int = 0,
    quality: str | None = None,
    publisher: str | None = None,
    title_filters: str | None = None,
    min_seeders: int = 0,
) -> dict[str, Any]:
    """One page of AniRena's releases, as the Search page lists them. The query goes as typed, AniRena's
    operators and all (``"exact phrase"``, ``!word``, ``group:name``)."""
    rows, more, url = await listing(query, page=page)
    title_terms = anime_mod.split_filter_terms(title_filters)
    items = [
        row for row in rows
        if not (quality and quality.casefold() != "all" and (row["quality"] or "").casefold() != quality.casefold())
        and not (publisher and publisher.strip() and not _publisher_matches(publisher, row))
        and not (title_terms and not anime_mod.terms_match(row["title"], title_terms))
        and row["seeders"] >= min_seeders
    ]
    matches = await anime_mod.anilist_matches([row["title"] for row in items]) if items else []
    for row, match in zip(items, matches):
        row["anilist"] = match
    return {"items": items, "page": page, "has_next": more, "aliases": [], "sent": [url]}


async def detail(ident: str) -> dict[str, Any]:
    """A torrent's page: its description (markdown, as uploaded), its info hash and its files."""
    if not _ID.fullmatch(ident or ""):
        raise ValueError("not an AniRena torrent id")
    async with _client() as client:
        response = await client.get(f"/torrent/{ident}")
        response.raise_for_status()
    page = response.text
    description = ""
    raw = re.search(r'<script type="application/json" id="td-description-raw">(.*?)</script>', page, re.S)
    if raw:
        try:
            description = html.unescape(str(json.loads(raw.group(1)) or ""))
        except ValueError:
            description = ""
    files: list[dict[str, Any]] = []
    listed = re.search(r'id="td-files-data" value="([^"]*)"', page)
    if listed:
        try:
            files = [{"path": str(name), "size": int(size)} for name, size in json.loads(html.unescape(listed.group(1)))]
        except (ValueError, TypeError):
            files = []
    info_hash = re.search(r'class="td-ov-stat-hash"[^>]*>([0-9a-fA-F]{40})<', page)
    return {"description": description, "info_hash": info_hash.group(1).casefold() if info_hash else None, "files": files}


async def magnet(ident: str, *, client: httpx.AsyncClient | None = None) -> tuple[str, str]:
    """A torrent's magnet and info hash: AniRena's magnet link is a redirect to it."""
    if not _ID.fullmatch(ident or ""):
        raise ValueError("not an AniRena torrent id")
    own = client is None
    client = client or _client()
    try:
        response = await client.get(f"/torrents/{ident}/magnet", follow_redirects=False)
    finally:
        if own:
            await client.aclose()
    location = response.headers.get("location") or ""
    found = re.search(r"btih:([0-9a-fA-F]{40})", location)
    if not location.casefold().startswith("magnet:") or not found:
        raise RuntimeError(f"AniRena gave no magnet for {ident} (HTTP {response.status_code})")
    return location, found.group(1).casefold()


__all__ = ["BASE", "detail", "detail_url", "is_anirena_url", "listing", "magnet", "parse_listing", "search", "torrent_id"]

"""Routes: The Erai-raws page.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        anime_mod,
        asyncio,
        erai_mod,
        re,
    )
    Query = ctx["Query"]
    _anime_inputs = ctx["_anime_inputs"]
    snaps = ctx["snaps"]
    snapshots_mod = ctx["snapshots_mod"]

    def _erai_words(text: str) -> str:
        """A name as its words alone: "Kokurasetai: Ultra" and "Kokurasetai - Ultra" match."""
        return " ".join(re.findall(r"[a-z0-9]+", text.casefold()))

    def _erai_site_rows() -> list[dict]:
        """Every release Erai-raws has listed to bankai, newest first, with bankai's status."""
        from bankai.web import erai_site

        releases = erai_site.load()["releases"]
        state = erai_mod.state_for_reading()
        tracked = state["releases"]
        rows = []
        for info_hash, row in releases.items():
            mine = tracked.get(info_hash) or {}
            # Downloaded once, its episodes another release's since: it may be taken again.
            status = "superseded" if erai_mod.superseded(state, info_hash, mine) else mine.get("status")
            subs = list(row.get("subs") or [])
            name = row.get("name") or row.get("title") or info_hash
            rows.append(
                {
                    "info_hash": info_hash,
                    "name": name,
                    # The file name and Erai's own show title: "Kaguya 3 - 01 ~ 13"
                    # is "Kaguya-sama wa Kokurasetai: Ultra Romantic".
                    "words": _erai_words(f"{name} {row.get('title') or ''}"),
                    # One episode, or a batch's first and last: what it can replace.
                    "episodes": erai_mod._release_range(name),
                    # Erai marks HEVC in the name; a release without the mark is AVC.
                    "codec": "hevc"
                    if erai_mod._is_hevc_title(f"{name} {row.get('title') or ''}")
                    else "avc",
                    "title": row.get("title") or "",
                    "subs": subs,
                    "german": erai_site.GERMAN in subs,
                    "resolution": row.get("res") or "",
                    "size": row.get("size") or "",
                    "category": row.get("category") or "",
                    "published": row.get("published") or 0,
                    "page": row.get("page") or "",
                    # The same torrent as on Nyaa: Erai's feed carries its hash.
                    "magnet": anime_mod.magnet_uri(info_hash, name),
                    "status": status,
                    "reason": mine.get("reason"),
                }
            )
        rows.sort(key=lambda row: -float(row["published"] or 0))
        return rows

    def _erai_site_inputs() -> tuple:
        from bankai.web import erai_site

        return (snapshots_mod.file_stamps(lambda: [erai_site._store()])(), _anime_inputs())

    snaps.add(
        "erai_site_rows",
        lambda: asyncio.to_thread(_erai_site_rows),
        inputs=_erai_site_inputs,
        tags={"anime", "review"},
        min_interval=5.0,
        max_age=300.0,
        encode=False,
    )

    @app.get("/api/anime/erai")
    async def anime_erai(
        q: str | None = None,
        german: str = Query("all", pattern="^(all|yes|no)$"),
        res: str = Query("1080p", pattern="^(all|2160p|1080p|720p|SD)$"),
        codec: str = Query("all", pattern="^(all|hevc|avc)$"),
        kind: str = Query("all", pattern="^(all|airing|encoded|batch|special)$"),
        page: int = Query(0, ge=0),
        page_size: int = Query(100, ge=20, le=200),
    ) -> dict:
        """Erai-raws' own listing of releases, with the subtitle languages it names.

        ``kind`` is what Erai's category says a release is (``erai_site.kinds``):
        an airing single, an encode, a batch, a movie or special.

        A search also asks the site's own search, once an hour per term: the
        site-wide feed only reaches back about eighteen months, and a show's
        older seasons come in that way.
        """
        from bankai.web import erai_site

        term = _erai_words(q or "")
        if len(term) >= 3 and await erai_site.search(term):
            snaps["erai_site_rows"].invalidate()
        rows = (await snaps["erai_site_rows"].get()).value
        empty_show = None
        if term:
            rows = [row for row in rows if term in row["words"]]
            if not rows and len(term) >= 3:
                # The site's search misses some shows its own feed has.
                if await erai_site.fill_show(q or ""):
                    snaps["erai_site_rows"].invalidate()
                    rows = [
                        row
                        for row in (await snaps["erai_site_rows"].get()).value
                        if term in row["words"]
                    ]
                if not rows:
                    empty_show = await erai_site.empty_show(q or "")
        if res != "all":
            rows = [row for row in rows if row["resolution"] == res]
        if german != "all":
            rows = [row for row in rows if row["german"] == (german == "yes")]
        if codec != "all":
            rows = [row for row in rows if row["codec"] == codec]
        if kind != "all":
            rows = [row for row in rows if kind in erai_site.kinds(row["category"])]
        start = page * page_size
        return {
            **erai_site.summary(),
            "total": len(rows),
            "page": page,
            "page_size": page_size,
            "languages": erai_site.LANGUAGES,
            # Nothing found, yet the show has a page on the site: it is empty there.
            "empty_show": empty_show,
            "items": rows[start : start + page_size],
        }

    @app.get("/api/anime/erai/suggest")
    async def anime_erai_suggest(q: str = "") -> dict:
        """Erai-raws' show names for the search's suggestions, from what bankai has read of its feeds;
        another name of a show (English, from the anime-offline-database) finds it too."""
        from bankai.web import erai_site

        return {"items": await asyncio.to_thread(erai_site.suggest, q)}

    _erai_refresh: dict[str, asyncio.Task | None] = {"task": None}

    @app.post("/api/anime/erai/refresh")
    async def anime_erai_refresh() -> dict:
        """Read Erai-raws' feeds now, in the background."""
        from bankai.web import erai_site

        task = _erai_refresh["task"]
        if erai_site.configured() and (task is None or task.done()):
            _erai_refresh["task"] = asyncio.create_task(erai_site.refresh())
        from bankai.web import erai_subs

        return {
            **erai_site.summary(),
            "refreshing": erai_site.configured(),
            # The member login's German subtitle lookups: a refused login says so here.
            "member_subtitles": erai_subs.summary(),
        }

    # -- Dashboard ---------------------------------------------------------

    return {}

"""Routes: Discover: TMDB lists, people, posters and what the library has of them.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        _norm_title,
        _title_membership_keys,
        discover_mod,
        media_mod,
        net,
        re,
        time,
        webjobs,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    Response = ctx["Response"]
    catalog_cache = ctx["catalog_cache"]
    catalog_cache_lock = ctx["catalog_cache_lock"]

    def _server_have(kind: str) -> set[str]:
        """Normalised names already present on the server library (both the
        German-dub target and, if configured, other server dirs)."""
        have: set[str] = set()
        try:
            for t in media_mod.scan_server(kind):
                have.update(_title_membership_keys(t.name))
        except Exception:
            pass
        return have

    def _active_titles() -> set[str]:
        """Normalised titles currently in the queue (running/queued/done) so
        Discover doesn't re-offer something you're already downloading."""
        names: set[str] = set()
        try:
            titles = webjobs.catalog_titles()
            # Keep compatibility with empty/test registries whose display
            # snapshot may be supplied independently.
            if not titles:
                titles = {j.get("title", "") for j in webjobs.snapshot()}
            for title in titles:
                names.update(_title_membership_keys(title))
        except Exception:
            pass
        return names

    def _catalog_membership(kind: str) -> tuple[set[str], set[str], set[str]]:
        """Return ``(server, active, staged)`` title sets with a short TTL."""

        now = time.monotonic()
        with catalog_cache_lock:
            cached = catalog_cache.get(kind)
            if cached and now - cached[0] < 3.0:
                return tuple(set(values) for values in cached[1])  # type: ignore[return-value]
        have = _server_have(kind)
        active = _active_titles()
        staged: set[str] = set()
        try:
            # Names alone are needed: from the held tree, not a walk of staging over 9p (0.3 s every 3 s of
            # browsing Discover).
            for entry in media_mod.scan_library(held=True):
                if kind == "movie" and entry.kind == "movie":
                    staged.update(_title_membership_keys(entry.name))
                elif kind == "show" and entry.kind == "episode":
                    staged.update(_title_membership_keys(entry.series or entry.name))
        except Exception:
            pass
        value = (have, active, staged)
        with catalog_cache_lock:
            catalog_cache[kind] = (now, tuple(set(values) for values in value))
        return value

    def _added_titles(kind: str) -> set[str]:
        """Normalised titles already queued, staged, or on the media server."""
        have, active, staged = _catalog_membership(kind)
        return have | active | staged

    def _library_titles(kind: str) -> set[str]:
        """Normalised titles staged in bankai's local review library."""
        have, _active, staged = _catalog_membership(kind)
        return have | staged

    def _filmpalast_library_keys(title: str, kind: str) -> set[str]:
        """Membership aliases for a Filmpalast movie or episode title."""
        keys = _title_membership_keys(title)
        if kind.strip().casefold() != "movie":
            series = re.split(
                r"\b(?:s\d{1,2}\s*e\d{1,3}|staffel\s*\d+|season\s*\d+)\b",
                title,
                maxsplit=1,
                flags=re.IGNORECASE,
            )[0].strip(" ._:-")
            if series:
                keys.update(_title_membership_keys(series))
        return keys

    def _mark_filmpalast_library(items: list[dict]) -> list[dict]:
        """Return source results annotated against staged/server media."""
        library = {
            "movie": _library_titles("movie"),
            "show": _library_titles("show"),
        }
        marked: list[dict] = []
        for item in items:
            kind = str(item.get("kind") or "movie")
            membership = library["movie" if kind == "movie" else "show"]
            keys = _filmpalast_library_keys(str(item.get("title") or ""), kind)
            marked.append({**item, "in_library": bool(keys & membership)})
        return marked

    def _filter_discover(items: list, kind: str, membership=None) -> list:
        """Hide upcoming (not-yet-released) titles, anything already on the
        server, and anything already in the queue, so Discover only shows
        things worth downloading now."""
        have, active, _staged = membership or _catalog_membership(kind)
        out = []
        for it in items:
            if not discover_mod.is_released(it):
                continue
            nt = _norm_title(it.name)
            if nt and (nt in have or nt in active):
                continue
            out.append(it)
        return out

    def _apply_availability(items: list, kind: str) -> list[dict]:
        """Drop titles confirmed to have no working filmpalast mirror, backfill
        from deeper in the pool, schedule background checks for every unchecked
        pool item, and mark survivors with availability for the UI checkmark."""
        if kind != "movie":
            return [discover_mod.to_dict(i) for i in items]
        from bankai.web import availability as avail

        out: list[dict] = []
        for it in items:
            st = avail.get_status(it.name, year=it.year)
            # Schedule a check for anything unresolved -- including items beyond
            # the first `cap` so they're ready to backfill on the next refresh.
            if st is None or st["status"] == "unknown":
                avail.schedule(it.name, year=it.year)
            if st and st["status"] == "unavailable":
                continue  # hide it; a later pool item takes the slot
            d = discover_mod.to_dict(it)
            d["available"] = bool(st and st["status"] == "available")
            d["checked"] = bool(st and st["status"] in ("available", "unavailable"))
            if st and st.get("url"):
                d["filmpalast_url"] = st["url"]
            out.append(d)
        return out

    async def _discover_visible_page(
        kind: str,
        *,
        page: int,
        page_size: int,
        membership: tuple[set[str], set[str], set[str]],
    ) -> tuple[list[dict], int | None, bool]:
        """Paginate the entries that survive membership and mirror checks."""
        logical_start = page * page_size
        logical_target = logical_start + page_size + 1
        raw_page = 0
        visible: list[dict] = []
        seen: set[tuple] = set()
        provider_total: int | None = None
        provider_has_next = True
        while len(visible) < logical_target and provider_has_next:
            result = await discover_mod.browse_page(kind, page=raw_page, page_size=100)
            if provider_total is None:
                provider_total = result.total
            filtered = _filter_discover(result.items, kind, membership)
            for item in _apply_availability(filtered, kind):
                identity = (
                    item.get("tmdb_id"),
                    _norm_title(str(item.get("name") or "")),
                    item.get("year"),
                )
                if identity in seen:
                    continue
                seen.add(identity)
                visible.append(item)
            provider_has_next = result.has_next
            raw_page += 1

        items = visible[logical_start : logical_start + page_size]
        has_next = len(visible) > logical_start + page_size or provider_has_next
        return items, provider_total, has_next

    @app.get("/api/discover/trending")
    async def discover_trending(
        kind: str = Query("movie"),
        page: int = Query(0, ge=0),
        page_size: int = Query(50, ge=10, le=100),
    ) -> dict:
        k = "movie" if kind == "movie" else "show"
        import anyio.to_thread

        membership = await anyio.to_thread.run_sync(_catalog_membership, k)
        items, total, has_next = await _discover_visible_page(
            k,
            page=page,
            page_size=page_size,
            membership=membership,
        )
        return {
            "configured": discover_mod.is_configured(),
            "items": items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_next": has_next,
        }

    @app.get("/api/discover/search")
    async def discover_search(
        q: str = Query(...),
        kind: str = Query("movie"),
        search_by: str = Query("title", alias="by"),
        page: int = Query(0, ge=0),
        page_size: int = Query(50, ge=10, le=100),
    ) -> dict:
        # "all": films and shows together, as TMDB ranks them (title search only).
        k = kind if kind in {"movie", "all"} else "show"
        mode = search_by.strip().casefold()
        if mode not in {"title", "person", "studio"}:
            raise HTTPException(status_code=400, detail="by must be title, person, or studio")
        if k != "movie" and mode != "title":
            raise HTTPException(
                status_code=400, detail="person and studio search are only available for movies"
            )
        paged = await discover_mod.search_page(
            q, kind=k, page=page, page_size=page_size, search_by=mode
        )
        # An explicit search should surface everything that matches. We only
        # hide clearly-unreleased titles; the discover mirror/on-server/queued
        # filters would otherwise hide exactly what the user searched for.
        items = [i for i in paged.items if discover_mod.is_released(i)]
        import anyio.to_thread

        # Each result against its own library: a film's against the films, a show's the shows.
        membership = {}
        for each in ({"movie", "show"} if k == "all" else {k}):
            have, active, staged = await anyio.to_thread.run_sync(_catalog_membership, each)
            membership[each] = (have | active | staged, have | staged)
        results: list[dict] = []
        for item in items:
            result = discover_mod.to_dict(item)
            key = _norm_title(item.name)
            added, in_library = membership.get(item.kind, (set(), set()))
            result["added"] = bool(key and key in added)
            result["in_library"] = bool(key and key in in_library)
            results.append(result)
        return {
            "configured": discover_mod.is_configured(),
            "items": results,
            "page": paged.page,
            "page_size": paged.page_size,
            "total": paged.total,
            "has_next": paged.has_next,
        }

    @app.get("/api/discover/people/suggest")
    async def discover_people_suggest(
        q: str = Query(..., min_length=2),
        limit: int = Query(8, ge=1, le=15),
    ) -> dict:
        suggestions = await discover_mod.person_suggestions(q, limit=limit)
        return {
            "configured": discover_mod.is_configured(),
            "items": [
                {"name": suggestion.name, "tmdb_id": suggestion.tmdb_id}
                for suggestion in suggestions
            ],
        }

    @app.get("/api/discover/poster")
    async def discover_poster(url: str = Query(...)) -> Response:
        import httpx

        if not url.startswith("https://") and not url.startswith("http://"):
            raise HTTPException(status_code=400, detail="invalid url")
        try:
            async with net.async_client(timeout=15.0) as client:
                r = await client.get(url)
                r.raise_for_status()
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail="poster fetch failed") from exc
        return Response(
            content=r.content,
            media_type=r.headers.get("content-type", "image/jpeg"),
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/api/discover/german")
    async def discover_german(id: int = Query(...), kind: str = Query("movie")) -> dict:
        k = "movie" if kind == "movie" else "show"
        details = await discover_mod.title_details(id, kind=k)
        return {
            "tmdb_id": id,
            "kind": k,
            "english": details.english,
            "german": details.german,
            "year": details.worldwide_year,
            "release_date": details.worldwide_release_date,
        }

    # ------------------------------------------------------------------
    # Search (stream sources)
    # ------------------------------------------------------------------

    return {"_mark_filmpalast_library": _mark_filmpalast_library}

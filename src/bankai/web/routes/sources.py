"""Routes: The streaming sites and the torrent search.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        _RECENT_RELEASE_CACHE,
        MediaKind,
        SelectorSettings,
        ValidationError,
        _stream_site_from_url,
        get_settings,
        log,
        time,
        urlparse,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]
    _mark_filmpalast_library = ctx["_mark_filmpalast_library"]

    @app.get("/api/search")
    async def search_sources(
        q: str = Query(...),
        kind: str = Query("movie"),
        site: str | None = Query(None),
        limit: int = Query(15, ge=1, le=50),
    ) -> dict:
        from bankai.backend import search_stream_sources

        normalized_kind = kind.strip().casefold()
        if normalized_kind not in {"all", "movie", "episode", "show"}:
            raise HTTPException(
                status_code=400,
                detail="kind must be all, movie, episode, or show",
            )
        media_kind = (
            None
            if normalized_kind == "all"
            else MediaKind.MOVIE
            if normalized_kind == "movie"
            else MediaKind.EPISODE
        )
        results = await search_stream_sources(q, site=site, limit=limit, kind=media_kind)
        filmpalast_results = [result for result in results if result.site == "filmpalast"]
        if filmpalast_results:
            from bankai.scraper.backends.filmpalast import FilmpalastBackend

            backend = FilmpalastBackend()
            try:
                enriched = await backend.enrich_search_results(filmpalast_results)
            finally:
                await backend.aclose()
            by_url = {result.url: result for result in enriched}
            results = [by_url.get(result.url, result) for result in results]
        source_items = [
            {
                "site": r.site,
                "title": r.title,
                "year": r.year,
                "kind": str(r.kind),
                "url": r.url,
                "release_name": r.release_name,
                "poster_url": r.poster_url,
                "runtime_minutes": int(r.raw["runtime_minutes"])
                if r.raw.get("runtime_minutes", "").isdigit()
                else None,
            }
            for r in results
        ]
        import anyio.to_thread

        marked_items = await anyio.to_thread.run_sync(_mark_filmpalast_library, source_items)
        return {"results": marked_items}

    @app.get("/api/filmpalast/detail")
    async def filmpalast_detail(url: str = Query(...)) -> dict:
        try:
            site = _stream_site_from_url(url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if site != "filmpalast":
            raise HTTPException(status_code=422, detail="a Filmpalast title URL is required")

        from bankai.scraper.backends.filmpalast import FilmpalastBackend, is_supported_hoster

        backend = FilmpalastBackend()
        try:
            details = await backend.title_details(url)
        except Exception as exc:
            log.warning("Filmpalast detail fetch failed: %s", exc)
            raise HTTPException(
                status_code=502,
                detail="The Filmpalast title details could not be loaded. Please try again.",
            ) from exc
        finally:
            await backend.aclose()

        return {
            "title": details.title,
            "url": details.url,
            "kind": str(details.kind),
            "year": details.year,
            "poster_url": details.poster_url,
            "release_name": details.release_name,
            "runtime_minutes": details.runtime_minutes,
            "mirrors": [
                {
                    "url": mirror.url,
                    "host": (urlparse(mirror.url).hostname or mirror.url).removeprefix("www."),
                    "hint": mirror.hint,
                    "supported": is_supported_hoster(mirror.url),
                }
                for mirror in details.mirrors
            ],
            "episodes": [
                {
                    "season": episode.season,
                    "episode": episode.episode,
                    "title": episode.title or None,
                    "url": episode.url,
                }
                for episode in details.episodes
            ],
        }

    @app.get("/api/releases/recent")
    async def recent_releases(
        page: int = Query(0, ge=0),
        feed: str = Query("new"),
    ) -> dict:
        """Return three Filmpalast listing pages as one Bankai page."""
        normalized_feed = feed.strip().casefold()
        if normalized_feed not in {"new", "movies", "shows", "top"}:
            raise HTTPException(status_code=400, detail="feed must be new, movies, shows, or top")
        cache_key = (normalized_feed, page)
        cached = _RECENT_RELEASE_CACHE.get(cache_key)
        if cached is not None and time.monotonic() - cached[0] < 300:
            import anyio.to_thread

            payload = cached[1]
            marked_items = await anyio.to_thread.run_sync(
                _mark_filmpalast_library, payload["items"]
            )
            return {**payload, "items": marked_items}

        from bankai.scraper.backends.filmpalast import FilmpalastBackend

        backend = FilmpalastBackend()
        try:
            results, has_next, source_start, source_end = await backend.recent(
                page, feed=normalized_feed
            )
        except Exception as exc:
            log.warning("Filmpalast recent-release fetch failed: %s", exc)
            raise HTTPException(
                status_code=502,
                detail="Filmpalast's recent releases could not be loaded. Please try again.",
            ) from exc
        finally:
            await backend.aclose()

        payload = {
            "items": [
                {
                    "site": result.site,
                    "title": result.title,
                    "url": result.url,
                    "kind": str(result.kind),
                    "year": result.year,
                    "poster_url": result.poster_url,
                    "release_name": result.release_name,
                    "runtime_minutes": int(result.raw["runtime_minutes"])
                    if result.raw.get("runtime_minutes", "").isdigit()
                    else None,
                }
                for result in results
            ],
            "page": page,
            "feed": normalized_feed,
            "source_page_start": source_start,
            "source_page_end": source_end,
            "has_next": has_next,
        }
        _RECENT_RELEASE_CACHE[cache_key] = (time.monotonic(), payload)
        import anyio.to_thread

        marked_items = await anyio.to_thread.run_sync(_mark_filmpalast_library, payload["items"])
        return {**payload, "items": marked_items}

    @app.get("/api/torrents/search")
    async def torrent_search(
        q: str = Query(...),
        runtime_seconds: float | None = Query(None, gt=0),
        kind: str = Query("movie"),
        series_title: str | None = Query(None),
        season: int | None = Query(None, ge=1),
        episode: int | None = Query(None, ge=1),
        min_seeders: int | None = Query(None, ge=0),
        max_seeders: int | None = Query(None, ge=0),
        min_size_gib: float | None = Query(None, ge=0),
        max_size_gib: float | None = Query(None, gt=0),
    ) -> dict:
        """Candidates for the review replacement picker."""
        from bankai.torrent.actions import candidate_id, candidate_to_dict
        from bankai.torrent.prowlarr import ProwlarrClient
        from bankai.torrent.selector import TorrentSelector
        from bankai.torrent.worker import _CAT_MOVIES, _CAT_TV, episode_search_queries

        if kind not in {"movie", "episode"}:
            raise HTTPException(status_code=422, detail="kind must be movie or episode")
        if max_seeders is not None and min_seeders is not None and max_seeders < min_seeders:
            raise HTTPException(status_code=422, detail="maximum seeders cannot be below minimum")
        base_policy = get_settings().selector
        policy_data = base_policy.model_dump()
        if min_seeders is not None:
            policy_data["min_seeders"] = min_seeders
        if min_size_gib is not None:
            policy_data["min_size_gib"] = min_size_gib
        if max_size_gib is not None:
            policy_data["max_size_gib"] = max_size_gib
        try:
            policy = SelectorSettings.model_validate(policy_data)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc.errors()[0]["msg"])) from exc

        payload = {
            "query": q,
            "kind": kind,
            "series_title": series_title,
            "season": season,
            "episode": episode,
        }

        queries = episode_search_queries(payload) if kind == "episode" else [q]
        categories = _CAT_TV if kind == "episode" else _CAT_MOVIES

        client = ProwlarrClient()
        try:
            by_id = {}
            relevant = []
            for search_query in queries:
                candidates = await client.search(search_query, categories=categories)
                for candidate in TorrentSelector(policy).relevant(candidates, query=search_query):
                    ident = candidate_id(candidate)
                    if ident not in by_id:
                        by_id[ident] = candidate
                        relevant.append(candidate)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Prowlarr search failed: {exc}") from exc
        finally:
            await client.aclose()
        selector = TorrentSelector(policy)
        policy_candidates = [
            candidate
            for candidate in relevant
            if max_seeders is None or candidate.seeders <= max_seeders
        ]
        ranked = selector.rank(
            policy_candidates,
            query=None,
            target_runtime_seconds=runtime_seconds,
        )
        eligible = {candidate_id(item.candidate) for item in ranked}
        order = {candidate_id(item.candidate): index for index, item in enumerate(ranked)}
        relevant.sort(
            key=lambda item: (
                candidate_id(item) not in eligible,
                order.get(candidate_id(item), 10_000),
                -item.seeders,
            )
        )
        return {
            "query": q,
            "target_runtime_seconds": runtime_seconds,
            "policy": {
                "min_seeders": policy.min_seeders,
                "max_seeders": max_seeders,
                "min_size_gib": policy.min_size_gib,
                "max_size_gib": policy.max_size_gib,
            },
            "candidates": [
                candidate_to_dict(item, eligible=candidate_id(item) in eligible)
                for item in relevant
            ],
        }

    # ------------------------------------------------------------------
    # Movies & Shows -> Torrents: a release downloaded and filed as it is
    # ------------------------------------------------------------------
    # Torrents: any release Prowlarr finds, downloaded as it is: web/routes/direct.py.

    return {}

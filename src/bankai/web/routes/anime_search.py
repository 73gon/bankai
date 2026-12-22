"""Routes: Anime search: nyaa, nekobt, AniRena, AnimeZ.

Moved out of ``web/app.py``'s ``create_app`` as they were: the endpoints and their helpers, defined inside
``register``, which ``create_app`` calls where they stood. What they share with the rest of ``create_app``
comes in through ``ctx`` (its locals at that point); what the rest uses of theirs goes back out.
"""


from typing import Any


def register(app: Any, ctx: dict[str, Any]) -> dict[str, Any]:  # no __future__ annotations: FastAPI reads the endpoints' types, local names here
    from bankai.web.app import (
        Awaitable,
        Callable,
        TorrentUploadRequest,
        anime_mod,
        asyncio,
        log,
        time,
    )
    HTTPException = ctx["HTTPException"]
    Query = ctx["Query"]

    _listings: dict[tuple, tuple[float, Any]] = {}
    _LISTING_SECONDS = 90.0

    async def _kept_listing(key: tuple, fetch: Callable[[], Awaitable[Any]]) -> Any:
        now = time.monotonic()
        kept = _listings.get(key)
        if kept is not None and now - kept[0] < _LISTING_SECONDS:
            return kept[1]
        value = await fetch()
        _listings[key] = (time.monotonic(), value)
        for stale in [k for k, (at, _v) in _listings.items() if time.monotonic() - at >= _LISTING_SECONDS]:
            _listings.pop(stale, None)
        return value

    @app.get("/api/anime")
    async def anime_search(
        q: str = Query(""),
        category: str = Query("1_0"),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        description_filters: str | None = Query(None),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        try:
            result = await _kept_listing(
                ("nyaa", q, category, page, quality, publisher, title_filters, description_filters, min_seeders),
                lambda: anime_mod.search(
                    q,
                    category=category,
                    page=page,
                    quality=quality,
                    publisher=publisher,
                    title_filters=title_filters,
                    description_filters=description_filters,
                    min_seeders=min_seeders,
                ),
            )
        except anime_mod.RateLimited as exc:
            # Said as what it is, with when to try again, not as a failure of bankai's.
            raise HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": str(int(exc.retry_after))}) from exc
        except Exception as exc:
            log.warning("Nyaa search failed: %r", exc)
            raise HTTPException(status_code=502, detail=f"Nyaa search failed: {exc}") from exc
        items = [anime_mod.entry_to_dict(item) for item in result.items]
        return {
            "items": await asyncio.to_thread(anime_mod.mark_owned, items),
            "page": result.page,
            "has_next": result.has_next,
            "aliases": result.aliases,
            "sent": list(result.sent),
        }

    @app.get("/api/anime/nekobt")
    async def anime_search_nekobt(
        q: str = Query(""),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        description_filters: str | None = Query(None),
        subtitles: str | None = Query(None, description="nekobt language codes, comma separated: any of them"),
        audio: str | None = Query(None, description="nekobt language codes, comma separated: any of them"),
        batch: bool | None = Query(None, description="true: batches alone, false: single episodes"),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        """Discover's nekobt.to source: its releases in the rows Nyaa's come in."""
        from bankai.web import nekobt

        try:
            result = await _kept_listing(
                ("nekobt", q, page, quality, publisher, title_filters, description_filters, subtitles, audio, batch, min_seeders),
                lambda: nekobt.search(
                    q, page=page, quality=quality, publisher=publisher, title_filters=title_filters,
                    description_filters=description_filters,
                    subtitles=[code for code in (subtitles or "").split(",") if code.strip()],
                    audio=[code for code in (audio or "").split(",") if code.strip()],
                    batch=batch,
                    min_seeders=min_seeders,
                ),
            )
        except Exception as exc:
            log.warning("nekobt search failed: %s", exc)
            raise HTTPException(status_code=502, detail=f"nekobt search failed: {exc}") from exc
        await asyncio.to_thread(anime_mod.mark_owned, result["items"])
        return result

    @app.get("/api/anime/anirena")
    async def anime_search_anirena(
        q: str = Query(""),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        min_seeders: int = Query(0, ge=0),
    ) -> dict:
        """Search's AniRena source: its listing, the query passed on with its operators ("exact phrase",
        !word, group:name), rows as Nyaa's come."""
        from bankai.web import anirena

        try:
            result = await _kept_listing(
                ("anirena", q, page, quality, publisher, title_filters, min_seeders),
                lambda: anirena.search(
                    q, page=page, quality=quality, publisher=publisher, title_filters=title_filters, min_seeders=min_seeders,
                ),
            )
        except Exception as exc:
            log.warning("AniRena search failed: %r", exc)
            raise HTTPException(status_code=502, detail=f"AniRena search failed: {exc}") from exc
        await asyncio.to_thread(anime_mod.mark_owned, result["items"])
        return result

    @app.get("/api/anime/anirena/description")
    async def anime_anirena_description(id: str = Query(..., min_length=1)) -> dict:
        from bankai.web import anirena

        try:
            found = await anirena.detail(id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AniRena did not answer: {exc}") from exc
        return {"description": found["description"]}

    @app.get("/api/anime/animez")
    async def anime_search_animez(
        q: str = Query(""),
        page: int = Query(0, ge=0),
        quality: str | None = Query(None),
        publisher: str | None = Query(None),
        title_filters: str | None = Query(None),
        subtitles: str | None = Query(None, description="language codes, comma separated: any of them"),
        audio: str | None = Query(None, description="language codes, comma separated: any of them"),
        batch: bool | None = Query(None, description="true: batches alone, false: single episodes"),
        min_seeders: int = Query(0, ge=0),
        formats: str | None = Query(None, description="AnimeZ formats, comma separated: TV, MOVIE, OVA, ..."),
        freeleech: bool = Query(False),
    ) -> dict:
        """Search's AnimeZ source (the AvistaZ network's anime tracker): rows as Nyaa's come."""
        from bankai.web import avistaz

        def codes(raw: str | None) -> list[str]:
            return [code.strip() for code in (raw or "").split(",") if code.strip()]

        try:
            result = await avistaz.anime_search(
                q, page=page, quality=quality, publisher=publisher, title_filters=title_filters,
                subtitles=codes(subtitles), audio=codes(audio), batch=batch, min_seeders=min_seeders,
                formats=[code.upper() for code in codes(formats)], freeleech=freeleech,
            )
        except avistaz.AvistazError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            log.warning("AnimeZ search failed: %s", exc)
            raise HTTPException(status_code=502, detail=f"AnimeZ search failed: {exc}") from exc
        await asyncio.to_thread(anime_mod.mark_owned, result["items"])
        return result

    @app.get("/api/anime/animez/description")
    def anime_animez_description(id: str = Query(..., min_length=1)) -> dict:
        from bankai.web import avistaz

        try:
            return {"description": avistaz.description(id)}
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/torrents/upload")
    def torrent_upload(req: TorrentUploadRequest) -> dict:
        """A .torrent dropped where a magnet link goes: kept, and answered with the magnet that
        stands for it (``torrent.uploads``)."""
        import base64
        import binascii

        from bankai.torrent import uploads

        try:
            data = base64.b64decode(req.data, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(status_code=422, detail="the file did not arrive whole") from exc
        try:
            return uploads.save(data)
        except uploads.TorrentFileError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/anime/owned")
    async def anime_owned(anilist_id: int = Query(..., ge=1)) -> dict:
        """An entry's episodes in the library: what a download of it leaves out."""
        from bankai.metadata import anilist
        from bankai.web import anime_files

        have = await asyncio.to_thread(anime_files.in_library, [anilist_id])
        return {"owned": sorted(have.get(anilist_id, ())), "episodes": anilist.episode_count(anilist_id)}

    @app.get("/api/anime/nekobt/description")
    async def anime_nekobt_description(id: str = Query(..., min_length=1)) -> dict:
        from bankai.web import nekobt

        try:
            return {"description": await nekobt.description(id)}
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"nekobt did not answer: {exc}") from exc

    return {"_kept_listing": _kept_listing}

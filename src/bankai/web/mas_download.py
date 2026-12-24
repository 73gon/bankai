"""A release of a film or show queued for the library, from the review or the archive: one way in for both.

``queue`` makes the ``direct-download`` job: each file into the German or English folder by its own audio, named
as TMDB names the title; with ``replace`` in the place of what the library has (``processor.direct``, kept a week).
"""

from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import Any


class Conflict(Exception):
    """It cannot be done as asked: the library or the queue is not as the page showed it."""


async def queue(row: dict[str, Any], *, replace: bool = False, any_language: bool = False, label: str = "German release") -> dict[str, Any]:
    """Queue ``row`` -- a release (title, kind, magnet_uri / download_url, info_hash, info_url, guess, size_bytes) with
    its ``match`` (TMDB's). ValueError: it cannot be named or filed; ``Conflict``.

    ``any_language``: a copy without German may take the place of one with it: asked for by hand in the archive."""
    from bankai.web import direct, mas_releases
    from bankai.web import jobs as webjobs

    kind, match, guess = row["kind"], row.get("match") or {}, row.get("guess") or {}
    title = str(match.get("name") or guess.get("title") or "").strip()
    year = match.get("year") or guess.get("year")
    if not title:
        raise ValueError("link the release to a title first: its name gives none")
    found = await asyncio.to_thread(mas_releases.compared, row)
    old = [Path(path) for path in found["replaces"]] if replace else []
    if replace:
        here = await asyncio.to_thread(lambda: [path for path in old if path.is_file()])
        if not old or len(here) < len(old):
            raise Conflict("the library's files changed since: look at the title again in a few minutes")
    elif kind == "movie" and found["replaces"]:
        raise Conflict("the library has this film: use Replace")
    roots = await asyncio.to_thread(direct.default_roots, kind)
    # In the place of a file: into its folder, on its drive, under its folder's name.
    named = []
    for target in await asyncio.to_thread(direct.targets):
        root = Path(target["root"])
        if old and root in old[0].parents and target["language"] == "German":
            roots["German"] = target["root"]
            parts = old[0].relative_to(root).parts
            if len(parts) > 1:
                dated = re.match(r"^(.*?)\s*\(((?:19|20)\d\d)\)\s*$", parts[0])
                named = [title]
                title, year = (dated.group(1), int(dated.group(2))) if dated else (parts[0], year)
    for language in ("German", "English"):
        if not roots.get(language):
            raise ValueError(f"there is no {language} folder for {'films' if kind == 'movie' else 'shows'}")
        await asyncio.to_thread(direct.target, roots[language], kind)
    args = [
        "direct-download", "--release-title", row["title"], "--kind", kind, "--title", title,
        "--root-german", roots["German"], "--root-english", roots["English"],
    ]
    for option, value in (
        ("--download-url", row.get("download_url")),
        ("--magnet-uri", row.get("magnet_uri")),
        ("--info-hash", row.get("info_hash")),
        ("--info-url", row.get("info_url")),
        ("--year", year),
        ("--season", guess.get("season")),
        ("--tmdb-id", match.get("tmdb_id")),
    ):
        if value:
            args.extend([option, str(value)])
    if match.get("german_title"):
        named.append(str(match["german_title"]))
    for other in dict.fromkeys(name for name in named if name != title):
        args.extend(["--also-named", other])
    for path in old:
        args.extend(["--replace-path", str(path)])
    if old:
        args.append("--keep-old")
        if any_language:
            args.append("--any-language")
    name = f"{title} ({year})" if year else title
    return await asyncio.to_thread(
        webjobs.enqueue, kind="movie" if kind == "movie" else "show",
        title=f"{name} · {'Replace' if old else label} · {row['title']}", args=args,
    )


__all__ = ["Conflict", "queue"]

# Curated genres, age ratings, the Library page and moves

_Moved verbatim from AGENTS.md (Dec 2026); section numbers are the old ones._

## 15d. Curated genres

bankai's own genre list, written into Jellyfin's normal Genres field so every client shows it (no client integration).
`web/genres.py`: the pure rules engine -- vocabulary in priority order (English + German names, no `/` or `|`), raw genre /
`#tag` / library mappings, `yields` (Anime takes Animation's place) -- with stores `genre_rules.json`, per-title
`genre_overrides.json` (keys `anime:<cid>`, `tmdb:movie:<id>`, `tmdb:tv:<id>`; never Jellyfin item ids),
`genre_sources.json` (Jellyfin's raw values, frozen once bankai writes a title) and `genre_state.json`. `web/genre_sync.py`:
the dry run. Raw genres: TMDB's by TMDB id (`metadata.tmdb.ensure_genres`, English, a month in
`anime_metadata/tmdb_genres.json`; a wrong TVDB match gave Avatar: The Way of Water a documentary's genre), Jellyfin's
where TMDB has none, AniList's for anime. Page `/genres`: Vocabulary (drag to order, sources per genre), Titles (filter,
add / remove per title), Unmapped. The writer (full DTO round trip without `Trickplay`, Genres locked; anime via
tvshow.nfo, never locked) runs as the hourly pass `genre_sync` once switched on (Oct 2026: on for movies, shows and anime).

Titles tab: a genre the title's Jellyfin genres gave before bankai first wrote it and the rules do not give
(`jellyfin_only`) is shown struck through only until bankai writes the title -- after that Jellyfin no longer has
it, and struck through it read as "removed by hand". Clicked back, it is kept as a hand add but shown grey, the
title's own (`kept_from_jellyfin`), not blue "added by hand".

**Age ratings** (Genres page, tab Age ratings; `web/age_ratings.py`, Nov 2026): an FSK rating for every anime
collection and show, as Jellyfin gives German films (`OfficialRating` "FSK-16"). From TMDB's German rating
(`/tv/{id}/content_ratings`, a month in `anime_metadata/tmdb_ratings.json`), else 18 for an entry AniList files
under Hentai, else an estimate from another country's (`ESTIMATE`: US, AU, BR, KR), marked so, else set by hand.
Which TMDB show: a show's own (Jellyfin's id); an anime collection's from Fribb's anime-lists by its title entry
(177 of 179 in Nov 2026), else another member, else TMDB's search by name and year, Animation first -- shown as a
guess, kept until set by hand. Store `age_ratings.json`: `hand`, `tmdb` (matches and names), `written`. Nothing
is written until approved (Write ticked / Write all): anime get `<mpaa>` and `<uniqueid type="tmdb">` in
tvshow.nfo through the layout (the rating is in the collection's fingerprint only once there is one, so the rest
keep theirs; never locked), shows their Jellyfin item as genre_sync writes genres -- the whole DTO,
`OfficialRating` set and locked, what it had kept for undo (`POST /api/age-ratings/undo`).

## 15d2. Library page and moves

Page `/library` (System -> Library, `pages/Server.tsx`; a title can be dropped on a folder row at the top too, `useDropTarget`): every library root's folders on top (manga's from Manga ->
Settings, shown only), then Movies, Shows, Anime and Manga side by side, each root a group, every title once per
root (`/api/server/contents`: the held tree's top level, manga's roots listed directly). A title dragged onto
another root's group is moved there (`web/library_moves.py`; `POST /api/library/moves/plan` checks and warns --
another kind of folder, anime, manga --, `POST /api/library/moves` queues): same drive one `rename`; another
drive copied into `.<name>.bankai-move` beside the target (fsync, sizes checked, the source looked at again),
renamed into place, and only then the source deleted. Never over an existing title, refused without room or
while the library worker rewrites a file of it. One at a time in a bankai-web thread; a move cut off by a restart has its partial copy removed at startup and
is queued again (`recover`), the rest carry on. Progress: the Dashboard's Workers card, lane "Moves" (`library_moves.listing()`).

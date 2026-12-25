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

## 15d3. The library index (`library.db`, for ZonTV)

`web/library_index.py` keeps `library.db` in the state directory: what the library holds, for ZonTV
(the Jellyfin client being built on seireitei) to read instead of asking Jellyfin. bankai is the only
writer; ZonTV opens it read-only (WAL). The module's docstring has the tables and the ids.

- **Rows.** Films and shows from the Movies & Shows library cards (`mas_library`, episodes included),
  anime collections from the file index and the layout's plan (`anime_files`, `Layout.place`), so a
  season and episode number is the one bankai lays the file out under. Texts, cast, collection (film
  series), keywords, trailer and the German age rating come from `metadata/tmdb_details.py`: one TMDB
  call per title, a show's seasons in German and English appended, kept two weeks
  (`anime_metadata/tmdb_details.json`). Curated genres and approved age ratings win over TMDB's.
- **Change log.** Each entity (title, season, episode, file, artwork) is hashed (`_entities`); only a
  changed one is rewritten, and every write or removal gets a `changes` row (`seq`). Changes older than
  30 days are trimmed and `meta.min_seq` says how far: a reader behind it reads everything again.
  `meta.refreshed_at` is written on every pass, changes or not.
- **`added_at`** is set once per title and episode (`_added`) and never reset -- a rename, an encode or
  a layout move keeps it. On the very first build, files Jellyfin already had take its `DateCreated`
  (`jellyfin.added_dates`); after that, the time bankai first sees the file.
- **Files.** `web/file_probe.py` reads each file once with ffprobe (container, codec, profile, level,
  bit depth, HDR10/HDR10+/HLG/DV with its profile, duration, audio and subtitle streams), kept in
  `file_probe.json` by path with size and mtime, so a re-encoded file is read again. About 0.2 s a
  file. The pass reads for up to 10 minutes and stops while anyone plays something in Jellyfin
  (`players.watching`: ZonTV and Jellyfin are asked; one set up that does not answer counts as "somebody might be",
  until 6 h of silence and then only 03:00-06:00).
- **Episode stills.** TMDB's still of each Movies & Shows episode is saved beside it as
  `<episode>-thumb.jpg` (Jellyfin reads that name too), at most 300 a pass, none while someone
  watches; a `-thumb.jpg` bankai did not save is left alone (`episode_stills.json`). Anime episodes
  have their frame grabs already (`anime_thumbs`).
- **`artwork_pool`** (`web/artwork_pool.py`, Dec 2026): every picture a title could show, for ZonTV's picking of
  artwork by hand (its plan: `~/zontv-plans/artwork-by-taste.md`); bankai only offers, ZonTV keeps the choice and
  writes nothing back. Slots poster, landscape, backdrop, upright (textless 2:3), logo. Titles in German or English
  only (the user): other languages and pictures with another script read on them are left out. `by_hand` = chosen on
  bankai's Artwork page. `has_text` / `verdict` NULL mean not looked at, never "fine". One change per title (kind
  `artwork_pool`). TMDB's "no language" does not mean textless, so each pass ends by reading up to 60 textless
  pictures (the best 8 per title and slot, every title's best first; none while someone watches).
- **When.** bankai-web's lifespan runs `library_index.keep`: 3 minutes after start, then every 15
  minutes. A build takes about 20 s (in a thread: it lists picture files on G:).

## NFO files of films and shows (Dec 2026)

`web/mas_nfo.py`, `bankai library nfo <id>…` (`--dry-run` prints): `movie.nfo`, `tvshow.nfo`, `season.nfo` and one per episode, from
`library.db` alone, so ZonTV can go by folders. NFO is one source for ZonTV, never a requirement (the user, Dec 25 2026). Never over
a file bankai did not write or somebody changed since (`mas_nfo.json` keeps hashes); Jellyfin is not told. A trial so far: five films
and Avatar (Cinderella 1950 and 2015, The Wave, Downfall, How to Train Your Dragon 2025). Before a pass writes them all, an episode's
NFO has to follow its file through renames and Replace (`mas_rename`, `kept_files`).

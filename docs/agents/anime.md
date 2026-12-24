# Anime

Identity (AniList), files, collections, layout, search, German dubs, AvistaZ, Blu-ray images, films.

_Moved verbatim from AGENTS.md (Dec 2026); section numbers are the old ones._

## 15. Anime library (AniList)

Anime is identified by **AniList** alone (AniDB, Shoko and TVDB are gone from the
anime side since Oct 2026). An AniList entry is one season or cour; a release is
an entry plus its own episode number.

| Piece | Where | What |
| ----- | ----- | ---- |
| Identity | `metadata/anilist.py` | title index over anime-offline-database + AniList API cache (`anime_metadata/anilist_media.json`, batches of 50, weekly); `resolve_in` (season markers walk SEQUEL chains), `settle_in` (episode past an entry's end -> its sequel) |
| File index | `web/anime_files.py` | `anime_files.json`: path relative to the anime root (same under `<staging>/Shows`) -> `[(anilist_id, episode)]`. Written on publish, layout moves, deletes, manual match. Never guess identity from folder names. |
| Relation graph | `components/CollectionGraph.tsx` | Lines carry no labels (stacked on one shared line they could not be read): a side entry says on its card what it is to the entry it hangs off (`Layout.relation`); links the layout hangs nothing by are faint. The manga and light novels stand framed on the left ("Manga & light novels"), each card saying its anime, with no line to it (those crossed every row) |
| Collections | `web/anime_collections.py` | `anime_collections.json`, bankai-owned: members, title entry, custom name, Season 00 order. New entries join by SEQUEL/PREQUEL; side stories by hand in the relation graph. |
| Disk layout | `web/anime_layout.py` | `<root>/<Collection>/Season NN/<Collection> - SxxEyy.mkv`; main line = Season 1..n, every other member a Season 00 block. Writes `tvshow.nfo`, `season.nfo`, episode `.nfo`, posters (skipped under 2 GiB free). Renames are journaled in `anime_layout_moves/`; `bankai anime layout-undo <file>` reverts one run. An entry that is a season alone can be split into named arcs, a season each (`Collection.arcs`, drawer → Seasons; `web/anime_arcs.py` holds suggestions, Bleach's 16): episodes keep their numbers (S02E21), the seasons after move up, arc names go into `season.nfo`. A rename carries the file's encode records, track inventory and probe along (`_follow`), and never moves the file being encoded: its show's fingerprint holds it until the encode is done. Season tabs read "Season 2" where the entry's name says no more once the show's name is off (`short_label` compares letters and digits only, so a collection named like its folder -- "ReZero - …" -- still matches "Re:ZERO -…-"; else "S4 · Final Season"). A season can be named by hand (`Collection.season_names`, by the entry it opens with; drawer → Rename season, `POST /api/anime/collections/{cid}/season-name`): the tab and `season.nfo` show it. |
| Upkeep | `web/anime_maintenance.py` | scheduler pass every 5 min: offline DB weekly, AniList refresh a few batches per pass, joins/extends collections, re-lays out collections whose fingerprint changed. |
| Missing episodes | `web/anime_missing.py` | pass "Look for missing episodes" (10 min): German-subtitled releases for aired episodes not on disk -> `anime_missing_checks.json`; every season of every collection is searched, one with no file too (`_searched`; before, only entries with files: 24 of the library's 3,911 missing episodes, Nov 2026), an undated episode before one that aired counts as aired (One Piece), and AVC is taken as readily as HEVC (the Encode page makes it HEVC, by hand); library tag "N available", drawer "Download N remaining episodes" (queued only on approval). **New episodes by themselves** (`anime.auto_download_new`, on; Nov 2026): an episode aired in the last 14 days of a show being followed -- its episode before on disk, or for an episode 1 the season before has files (`_new_episodes`) -- is searched again every 3 h instead of weekly, and a single-episode release found for it is queued at once (`queue_releases`, also what the dialog's download uses; `enqueue_download` is the drawer's one-release queueing, moved out of `app.py`). Older missing episodes and batches still wait for a click |
| Late German subs | `web/erai_subs.py` | Erai-raws uploads `.ger.ass` files after release in a members-only folder (`/subs/?dir=Sub/<year>/<season>/<show>/<NN>`, `HEVC/<NN>` for encodes). Needs `anime.erai_username`/`erai_password` (a real login; the feed token gets 403). A release qualifies through it (`--german-sub-url`, staged as `<stem>.de.ass`); pass "Add German subtitles from Erai-raws" (15 min) adds them beside library episodes without German. Cache: `erai_subs.json` |
| Artwork | `web/anime_artwork.py`, `metadata/tmdb.py`, `metadata/animelists.py` | Per-collection slots (poster, fanart, landscape, logo, banner, `season:N`) written as Jellyfin local images. Automatic: AniList poster/banner, TMDB backdrop/thumb/logo/Specials poster; AniList→TMDB ids from Fribb's anime-lists (weekly, `anime_metadata/anilist_external.json`), TMDB images cached a month (`tmdb_images.json`). Hand choices in `anime_artwork.json`, from the drawer's Artwork dialog. Needs `metadata.tmdb_api_key`, toggle `anime.artwork_tmdb`. Poster, season posters and thumb carry the title (Dec 2026, `web/artwork_pick.py`): a *clean* TMDB picture -- the text read by RapidOCR (extra `artwork`) must all belong to the show's titles, so cinema advertisements (actors, taglines, dates) are passed over -- English, then German, then any language; the poster falls back to AniList's cover, the thumb to an advertisement with the title, then textless. Maintenance reads up to 60 pictures a pass (`read_texts`, readings in `artwork_text.json`), and keeps each collection's verdict in `anime_artwork_text.json`: the library's "No text artwork" tag and filter. An unread picture keeps its place (`unread`), so a choice never flips away and back. Text in another script (Japanese, Korean ...; `foreign_script`: half its letters not Latin) is never clean -- the title check reads Latin letters only, and Japanese key visuals passed as clean thumbs; a thumb with only such text gives way to a textless backdrop. A show the anime lists do not map yet takes the TMDB id its approved age rating was matched to (`_show_ref`, the NFO's `uniqueid tmdb`). Logos: a light one first, in English or German -- another language's only where those have none (`artwork_pick.light_first`) |
| Episode pictures | `web/anime_thumbs.py` | `<episode>-thumb.jpg` from the video at `anime.thumb_mode` (`percent` / `time`), `thumb_percent`, `thumb_time_seconds`, `thumb_width`; each picture's setting in `anime_thumb_specs.json`, so a changed setting (or "Take all pictures again") retakes them, 20 a minute |
| Files to match | `web/anime_unsorted.py` | A download's files that are no episode of its entry -- marked another season (`S00E01` OVAs and films beside `S01E..`), or with no number (NCOP) -- are not filed and do not fail the job: hard-linked to `<staging>/../anime_unsorted/<release>/` (beside staging, which Library and Transfer read whole), rows in `anime_unsorted.json`. Review → "Files to match": tick files, pick an entry (the release's, its relations, its collection's; or search), adjust numbers; filed through the layout, published, and an entry in no collection joins the release's show. Over an episode the library has: `/check` first, then `replace` |
| Episode check | `web/anime_verify.py` | Whether each file is the episode it is filed as, without AniDB (Shoko's hash lookup needs a login, and a file Tracks or Encode rewrote has no release's hash). Picture: the file's keyframes (read end to end through `dd`, 32x18 RGB; stops once two of the expected episode's stills are seen) against TMDB's stills of every episode of its show (`anime_metadata/tmdb_episodes.json`, stills scaled down in `tmdb_stills/<tv>.json`, 6 an episode): an episode scores by its second-best still, right ones 0.89-1.0 (`MATCH` 0.86). Called **wrong** only when nothing else explains it (`certainly_wrong`): another episode's stills at 0.9 or more, its own at 0.6 or less, neither a special, more than two episodes apart -- of the first 1066 files every looser "wrong" was right: next-episode previews and recaps (AoT S03E19 showed S03E20 at 0.997), recap specials, flashback episodes. Anything undecided is shown as nothing. The user's word overrides it: "It's the right episode" (`POST /api/anime/library/verify/confirm` {paths, right}; `confirmed` in the store, kept while the file's size and time stay, follows renames; the file is not checked again). Which TMDB episode is expected comes from air dates (the AniList entry's start against TMDB's episodes, within Fribb's season): TMDB keeps Re:Zero as one 85-episode season and Fribb names season 1 for all five entries. Length (`judge_length`): the picture's length (a track running past it made SPY x FAMILY S02E11 "60 minutes") against TMDB's runtime of the episode, taken as fitting when AniList's per-episode length fits instead (TMDB counts some specials as one) unless TMDB gives the episode another length than its season's others; AniList's alone judges only far off (0.5-2x), an episode 0 not at all. A length off is shown whatever the picture says (`length_off`: a row tag "Length off", the library's "N length off", "It's the right episode" dismisses it) -- Re:Zero S01E01, 24 of its 50 minutes, sat unshown as "unsure" (Nov 2026). Count (index facts, shown whatever the picture says): two files on one episode, past the entry's end. Pass `anime_verify` (2 min, ~4 min of files each), results in `anime_verify.json` by path (size+mtime, and the entry and episode the file is filed as: `_filed_as` -- matched again by hand, Violet Evergarden's Special kept the Movie's "AniList says 140"; follows layout renames). Library: "N wrong episodes" tag; drawer: only what is wrong -- a line saying how many files are another episode, and per wrong row (no mark on files found right or confirmed, and no Check again button since Nov 2026: the pass checks in the background; `POST /api/anime/library/verify` stays) its findings, and for a wrong one "Make it <entry> ep N" (assign), "Delete this copy" or "It's the right episode". Found Re:Zero "Season 01" E01-13 to be copies of Season 2 (Nov 2026) |
| Migration | `web/anilist_migration.py` | `bankai anime migrate-anilist [--dry-run]` — one-off from AniDB/Shoko; backups in `anilist_migration_backup/`. |

**Season names** (Dec 2026, `anime_collections.season_title`): one name per season, the library's tab and
Jellyfin's `season.nfo` alike, so what Jellyfin shows can be checked in bankai -- Netflix-like: a name given by hand
or an arc's, else the first entry's without the show's name (`short_label`: cut by the collection's name, its title
entry's English / romaji / database names -- `show_names` -- and either without a trailing year), tidied (`tidy_label`:
"-Ultra Romantic-" -> "Ultra Romantic", "Season 2 -Arise from the Shadow-" -> "Season 2: Arise from the Shadow", the
show's own "!" / "?" left at the front gone, a lowercase start capitalised), else "Season N" -- also when all that is
left counts sequels ("2", "II", "S3", "2nd Season"). 119 of 866 tabs read "!", "?!", "Saga-", "SNS~", "II" before.
`_LAYOUT_VERSION` 4 wrote every season.nfo anew. tvshow.nfo carries `<uniqueid type="tmdb">` whenever the TMDB show is
known -- the approved age rating's, else Fribb's anime-lists over the collection's members (a tv id only) -- not only
once a rating is approved: 28 shows had no TMDB id in Jellyfin and its image search found nothing for them
(`_LAYOUT_VERSION` 5).

In the anime library a missing episode that has aired can be ticked too (`tickKey`: `missing:<aid>:<ep>`; only
Replace with magnet link uses them, every other action takes the ticked files): one batch magnet then replaces the
episodes on disk and fills the missing ones (`missing` on `/api/anime/replace-magnet` and `/api/magnet/preview`,
`{anilist_id, anilist_episode, season_number, episode}` into the same `--episode-map`; Nov 2026) -- before, one
episode on disk and ten not took a Replace and a separate download of the same batch.

Episode names come from AniList's streaming list (Crunchyroll's titles), else MyAnimeList's (`jikan`, fetched by
the maintenance pass for entries left untitled). AniList sometimes hangs one season's streaming list on several
entries -- Dr. STONE's first season carried SCIENCE FUTURE's, so both tabs read "Ryusui vs. Senku" (Nov 2026):
`anilist._streaming_owner` gives an identical list only to the newest entry that is a season (not a film or
special: One Piece's list is the series'), the others take MyAnimeList's names. 303 entries shared a list, 58 of
them in the library.

A Movies & Shows title page has Delete (`POST /api/mas/library/delete`, `library_moves.delete_title`: the folders its files are in, each straight under a library root; refused while a file of it is rewritten or the title is moving), and a film no ticks -- its Replace with magnet or .torrent is in the action bar and replaces it whole. In the Movies & Shows library a show's aired missing episodes can be ticked too (`missing:<season>:<episode>`, Nov 2026): one magnet or .torrent replaces the ticked files and adds the missing ones (`missing` on `/api/mas/replace-magnet` -> `--episodes`; the preview's `fills`). Replace with magnet link (anime, Movies & Shows) shows what the magnet is before anything is queued (`web/magnet_preview.py`, `POST /api/magnet/preview`): name, size and files read from the swarm by qBittorrent's `torrents/fetchMetadata` (5.2+; nothing is added or downloaded; a live torrent answers in seconds, the dialog asks again for up to two minutes), what bankai knows of it (Erai-raws' listing: subtitles, resolution; a release it had), and per file the ticked file it would replace -- the replace's own matching (anime: the file's episode number onto SxxE<N>; shows: SxxEyy; a film: the largest video). The qBittorrent tab's context menu runs an errored torrent again (Retry, and Retry all errored: `POST /api/qbittorrent/torrents/{hash}/retry`, a recheck then a start -- qBittorrent leaves one in error stopped until then).

The Dashboard's rows, after the numbers: Workers, Recently added, then Up next and System sharing a row (3:2 from 80rem, System's two halves stacked there; Swap is how full it is, nothing more; Network: Download and Upload meters against the busiest second since bankai-web started, their sum as "total", totals since boot on hover). Recently added is a row of its own (three libraries side by side need the width); a row clicked opens its title's
page in a modal (Dec 2026: `components/library/title-modal.tsx`, the library page itself in a dialog, reading the
open title from the modal through `LibraryAddressContext` instead of the browser's address -- every action works as
in the library, the split view is off, the title page's back button gives way to the dialog's close and "Open in
library"; a click with a modifier key still follows the link). Each row links to its title (`dashboard._title_href`:
`/a/library?show=`, `/mas/library?movie=` / `?show=`, `/m/library?series=`; anime and Movies & Shows rows linked to
the bare library before). Movies & Shows and Anime each switch between Episodes and Series (`recent.mas_episodes`, `recent.anime_episodes`), Manga lists downloads filed, newest first (`dashboard.recent_manga`: "Vol 01-12, Chapter 0191", and the chapter files a volume replaced).

**Upgrade to HEVC** (a show's drawer, or the library's "Upgrade all") replaces watchable files, so it is approved first: the dialog shows each HEVC release found (Erai-raws, German subtitles), the AniList entry it is taken for, and every file it would replace (`POST /api/anime/library/upgrade-hevc/preview`; `erai.upgrade_show_to_hevc(queue=False)` returns `plans`, kept in `anime_hevc_plans.json` so "Upgrade all" shows them without asking Nyaa again, while every file is unchanged). Queueing (`POST /api/anime/library/upgrade-hevc`, bulk with `approved`) takes only ticked releases, `approved: {info_hash: [paths]}`, worked out afresh; a release whose files are not exactly the approved ones is left out (`changed`); without `approved` it is refused. And a replacing download (`--replace-existing`, no `--episode-map`) never writes a file whose own name is another AniList entry over this one (`processor.anime._named_entry`; it goes to Files to match). Both came of Re:Zero (Nov 4 2026): `anilist_match` read a batch's name with the cleaner alone, "2nd Season - 01 ~ 13" lost its season, and the second season's batch replaced Season 01 E01-13; it reads batches as Erai names now (`_erai_identity_name`), and a season number the name carries is looked for ("Show Season 2").

Download on the Erai-raws page (no card) shows the entry the name was matched to, with its year and a **Change** button
(`AniListPickDialog`; `anilist_id` on `replace-plan` / `replace`): the pick is for that download alone, the saved
choice for the name stays. A saved choice is not applied to a release uploaded more than two weeks before its entry
began airing (`erai._chosen_after`, the Erai row's `published`): Erai names a new season as plainly as the first, and
the choice made for War of the Three Titans Arc's "Tokyo Revengers - 01" took the first season's 2024 batch for it
(Nov 2026).

Replace (a review card's Erai-raws search, or Download on the Erai-raws page without a card: the entry from the release name) takes a hand-picked release as it is, but one listing no German never replaces files that can be watched in German unless that is confirmed (`replaces_german`, `lose_german`). A downloaded release whose episodes another release holds now (`erai.superseded`: an upgrade or a Replace took them) shows "Replaced since" and may be taken again -- Mushoku Tensei's German batch, swapped for HEVC singles without German (Oct 2026).

The Erai-raws tab's search suggests shows as one types (`/api/anime/erai/suggest`, `erai_site.suggest`): Erai's show names from the releases bankai has read (its anime-list page carries no names in its HTML, and asking the site more risks WP Defender's lockout), and every other name the anime-offline-database gives those shows, so "solo lev" finds Ore dake Level Up na Ken. Each row has its magnet link (copy button; Nyaa's trackers, `anime.magnet_uri`).

**Which entry a release is** (`anime.anilist_match`, offline; search rows, the missing-episode pass, the library's
Replace, filing): Erai's own name shapes first, then `release_readings` -- the names any uploader's title may go by,
best first, each with the season, episode and year it says: "Title - S04E02v2", "Romaji (English) - 05", "Title
S01E06 1080p ... (Other Name, Multi-Subs)", "Title Season 2 (BD ...) | Other Name", "標題 / Title S2 - 18",
"Movie (2019)", "Title 01-13 (...)", "Title - Ep03", "Title 08 (1080p ...)" (a number ending the title is tried as
the title's first: "Mob Psycho 100"). `_season_entry`: season N is "Name Season N" walked by AniList's sequels
(`anilist._resolve_season`, stepping past a season's later parts -- "Season 3 Part 2" -- unless that reaches no
season: Chitose's "S2" is its "2nd Cour"), else the name itself only if it is a later season; season 0 (S00Exx)
only an entry that is no season, else unmatched -- a special was shown as the show's episode of its number; a year
picks "Name (2011)" or among same-named entries. A number past a later season's end counts from the show's first
episode ("Black Clover Season 2 - 176" is its 6). A user's saved choice whose key lost the name's season
("honzuki no gekokujou" for "S04E23") comes after what the name itself says, and so does one for an Erai name whose key dropped its season words ("Beastars Final Season - 01 ~ 12" has the key "beastars"; the choice made for Season 2 took the final season's HEVC batch as a Season 2 upgrade, Nov 2026). Search (`anilist_matches`) first asks
AniList for the sequel chains such names walk -- kept only for entries bankai had to do with (1,900 of 20,700) --
a few requests, kept a week. Of 2,334 nyaa (1_2, 1_3, 1_4) and nekobt names, 882 were unmatched and several
dozen wrong (Mushoku Tensei S3 as S2, AoT S04 as S3 Part 2, specials); 406 are left, 166 of them in Chinese or Japanese script only,
raws and non-anime (Nov 2026).

Search (`/a/search`, the old `/a/discover`, `/anime` and `/a/erai` lead there) has five sources -- nyaa, nekobt, AniRena (Dec 2026: its listing page read, `web/anirena.py`; the query goes as typed, with AniRena's operators -- `"exact phrase"`, `!word`, `group:name`; no account: that is for uploading; downloads ask its magnet redirect then, `source: anirena`), AnimeZ, and Erai-raws' own listing (its tab until Nov 2026: `AnimeErai inSearch`, its own filters and Download/Replace) -- switched at the top right and remembered (`bankai:anime-discover` in the browser; the search
and the filters both have -- quality, publisher, title/description terms, minimum seeders -- go along on a switch,
the other source showing the same search; Nyaa's category and nekobt's languages and batches stay each its own): **nyaa.si** (`web/anime.py`, RSS + listing) and **nekobt.to** (`web/nekobt.py`, its JSON API `/api/v1/torrents/search`; rows in Nyaa's shape plus source type, codec and languages). nekobt reads a list of languages as all of them, so subtitles (a release's own or a fansub's) and audio are asked one language per request and merged: any of them; the choices come from `anime.nekobt_languages`. A publisher nekobt knows as a group is asked by `group_id`. Batches alone or single episodes alone: nekobt's own `batch=true|false`. Each page shows the requests it made (`sent`). nekobt downloads go by magnet alone (`source: nekobt`, empty torrent/detail links). Rows say what the library has of their entry (`anime.mark_owned`: `owned`, `episodes`; "In library", "5/12 in library"), and so does the download dialog (`/api/anime/owned`). With it the audio and subtitle languages of those episodes (`languages`: the `track_cleanup` inventory's tracks plus subtitle files beside them, `<stem>.de.ass`; per language how many episodes have it), and `gains`: German audio or subtitles a nekobt release lists that some of them lack (`GAIN_LANGUAGES`) -- worth a Replace, since a download leaves episodes the library has out. Minimum seeders on every source (nekobt has no such filter: bankai's own). The "Title contains" and "Description contains" filters take any of their terms, and a term written `!720p` leaves out what has it (`anime.terms_match`, Dec 2026, after AniRena's operator).

**One file per episode** (`processor.anime._one_file_per_episode`): files of one download that are one episode's parts ("01 (Part One)", "01 (Part Two)", `part_number`) are joined into one (`_join_parts`: mkvmerge, lossless, ASS subtitles joined script by script with each part's styles, `merge_ass`; checked by length); any other second file of an episode goes to Files to match. Erai's Re:Zero batch staged both parts of its double-length first episode as S01E01, the second over the first (Nov 2026). A Replace with an episode map downloads only the ticked episodes' files.

A download that is no replacement (no `replace_existing`, no `--episode-map`) never takes an episode the library has (`anime_files.in_library`: the library's own copy, staging not counted -- a staged one is a download to carry on with): once qBittorrent knows the torrent's files, those episodes and their subtitles get priority 0 (`_leave_out_owned`), a torrent with nothing new is removed undownloaded (`already_in_library` in the result), and filing leaves out whatever got through (`skip_owned`), so no second copy waits in staging beside the library's. Swapping an episode for another release is Replace.

**Every torrent is some job's** (`web/torrent_ties.py`, Oct 30 2026). Each pass of the release reconciler (`erai`, every 20 s from startup) reads bankai's anime category from saved state alone -- qBittorrent's list, the job records (`--info-hash`, a running job's active torrent), the queue, the release table -- so no restart or crash loses a torrent: one finished with no owner and an episode the library lacks is taken up after 15 min as a "complete" release and filed by the usual job (`--publish`); one whose episodes are all in the library goes after 2 h (`cleanup_after_success`); anything else (still downloading, held on purpose, no episode in its name, blacklisted) is only counted ("in qBittorrent with no job" on the Dashboard). Deleting a job from the queue takes its torrent (bankai's categories only, unless another job or a driven release still reads it). The queue's tidy no longer takes a release marked `duplicate`/`done` for finished work: My Hero Academia S07E05-08 were tidied away as "duplicate" on Oct 29 and their torrents sat seeding unfiled. `processor/direct.sweep` also removes unfinished `bankai-direct` torrents no running job reads after 2 h.

A blacklisted entry is never downloaded, whoever queued it: `anime-download` refuses it (`Series blacklisted`, also through `--episode-map`) and the queue's tidy removes its failed jobs instead of running them again (Utawarerumono, run again the night after it was blacklisted, Oct 2026). Its folder still shows in the library, with a Blacklisted badge: the library shows everything on disk.

Keys: canonical `anilist:<id>|<ep>`, blacklist/review cards `anilist:<id>`, job
args `--anilist-id/--anilist-title`. Jellyfin's anime library reads the NFO files
(NFO reader only, no online metadata fetchers).

**The AvistaZ network** (Nov 2026, `web/avistaz.py`): AnimeZ (anime, ex-AnimeTorrents), AvistaZ (Asian films and
shows, some German-dubbed) and CinemaZ (Dec 2026: films and shows from outside Asia; everywhere AvistaZ is, `MAS_SITES`).
The API refuses accounts of the newcomer rank ("Only member rank and above can use API"): asked again hourly, so it works
by itself once the user is promoted -- private trackers on one API (`/api/v1/jackett/auth` with name, password and PID -> a
bearer token, kept in `avistaz_tokens.json` mode 600, renewed once on a 401; `/api/v1/jackett/torrents`, 50 rows, one
request every 6.1 s per site). Logins: `anime.animez_username/password/pid` (Anime Settings -> Sources) and
`[avistaz]` / `[cinemaz]` `username/password/pid` (Movies & Shows Settings; an account each); a key ending in `pid` is a secret. Rows name their audio and
subtitle languages (`language_code` makes them nekobt's codes): Search's AnimeZ source filters by both, quality,
batches (more than one file), publisher, seeders, and AnimeZ's own format (`format[]`; without one every anime format,
never its manga) and freeleech; the drawer shows the row's facts (`/api/anime/animez/description`, the API has no
description). A download fetches the `.torrent` with the token (`fetch_torrent`; no magnet): `anime-download` takes
AnimeZ links, `processor.direct._link` AvistaZ ones. AvistaZ joins the Torrents page's search (`direct.search`) and the
German review (`mas_releases.discover`: its newest `AVISTAZ_PAGES` pages per kind whose audio has German -- the
tracker's word, `german_audio`, stands where the name says nothing; a resolution missing from the name is added).
**Private torrents seed** (`torrent/seeding.py`): `QBittorrentClient.remove` hands a finished torrent qBittorrent marks
`private` whose seeding is not done (the site's H&R rules, 2026-10-21: the seed time of what was downloaded -- 72 h + 2 h per GB to 50 GB, then 100 ln(GB) - 219 h, 472 h at 1000 GB -- or 0.9 of it uploaded back; under 10% downloaded may go at once; a partial torrent of 10% or more is held too, kept running, its time counted from the hold) to `hold_unseeded` -- moved
into category `bankai-seeding`, out of every category bankai tidies, kept in `seeding_holds.json`, force-started
(qBittorrent's queue -- 10 uploads, 20 torrents -- would leave it queuedUP, not announcing; the pass starts it again
while it owes) -- and pass
`private_seeding` (30 min) removes it with its files once done. `force=True` (the qBittorrent tab's delete) removes at
once. Every place bankai tidies a torrent away would otherwise have left a hit and run. The release reconciler reads the held
torrents too (only for its releases, not the unowned-torrent scan): a release asked again of a held torrent -- more
episodes from the same discs -- sat "queued" for good, its torrent out of the anime category.

**A .torrent wherever a magnet goes** (Nov 2026, `torrent/uploads.py`, `components/torrent-link-field.tsx`): every
magnet field (the Replace dialog of the anime and Movies & Shows libraries and followed shows, the MAS queue's torrent
picker) takes a `.torrent` too, through zon's `FileDrop` (drop, click, paste). `POST /api/torrents/upload` (base64 JSON)
keeps it as `uploaded_torrents/<hash>.torrent` (mode 600: a private tracker's file holds the passkey; 90 days) and
answers a plain magnet of its hash, so every path goes on as with a magnet; `QBittorrentClient.add` hands qBittorrent
the kept file for such a magnet (a private torrent's magnet finds nothing), and the magnet preview reads the file's own
list (`uploads.metadata`) instead of the swarm.

**Blu-ray disc images** (`processor/bdmv.py`): a "COMPLETE BLURAY" release is the discs as they are -- `BDMV/STREAM/*.m2ts`
named by number, menus, NCOP/NCED, `BDMV/PLAYLIST/*.mpls` (AnimeZ's iFPD Oshi no Ko: 2 discs, 201 files, 83 GB); filing
knew no `.m2ts` and such a torrent failed. Now the playlists are read with `mkvmerge -J`: an episode is a playlist of 15
minutes or more, the same clips and length once, a "play all" (other playlists within its clips adding up to its length)
left out, and so are a menu's loop (one clip played over and over) and the extras (audio languages other than most of
the disc's long playlists) -- Oshi no Ko's menu loops, 27 and 45 minutes, were taken for episodes 1 and 6 and moved
every episode after on (Nov 21 2026) --, in disc order then by first clip, numbered on across discs; each remuxed losslessly (every track, chapters) into
`.bankai-bdmv-<hash>` beside the download as `Episode NN.mkv`, filed like a batch, the work folder removed after. A film
is the longest playlist (anime and Movies & Shows films). The discs stay to seed. The magnet preview says a torrent is a
disc image (`disc_image`): a Replace or missing-episode fill downloads it whole and takes the ticked episode numbers
from the playlists' numbering (`remux_episodes(only=…)`); the dialog says so instead of "nothing would be taken".

**German dubs** (Nov 28 2026, `web/anime_german.py`, page `/a/german`, sidebar Anime -> German dubs, count
`anime_german`): the Movies & Shows review's anime side (`mas_releases` leaves anime out). Pass `anime_german` (30 min;
"Look now") reads releases with German audio from nekobt (its `audio_lang=de` filter: the newest page and four more back a
pass until its first, `cursors`; and its "German"/"Deutsch" searches), AnimeZ (the same, when its login may use the API --
an account below "member" rank is refused: "Only member rank and above can use API"), Prowlarr (German names only, no
descriptions there), nyaa (German searches) and AniRena (`web/anirena.py`, Dec 2026: "German", "Ger", "GerDub",
"Deutsch" -- its search wants every word, so "German Dub" misses "Ger Dub" -- three pages each; its `lang=german`
filter counts German subtitles and uploaders tag German dubs "English", so German is read from names and descriptions;
each release's info hash read once from its magnet redirect, `anirena_hashes`). German is told (`german_by`) -- the name read by `name_evidence` (Dec 2026): plainly ("Ger Dub", "GerDub", "German DL", "Dual Audio ... German", "German AC3", a scene name's bare "German") is `name`; German only as a tag ("[GER]") or in a list of languages ("JAP.ENG.GER") is weak: its description is read, and without one saying audio the release is shown tagged Unsure (`unsure`; Prowlarr's at once, it has no descriptions); Erai-raws' "[GER]" is their German-subtitle tag and is left out (Made in Abyss was offered as a dub). Stored rows are read again by the rule in `review`. Before that, German was told three ways: the source lists it, the name
says it (`named_german`: `german_audio_named` plus "GerDub"), or the description does (`german_in_description`: a
MediaInfo audio track, "German Dub", an "Audio: Japanese, German" line read up to where the subtitles are named -- "Audio:
Japanese | Subtitles: German" and "German subtitles" are no audio); a release whose name mentions German without saying
audio has its description read, 120 a pass, the answer kept (`descriptions`). nyaa's multi-audio names (`_nyaa_multi`, Dec
2026: "Multi Audio", "MULTi", "Ger"; the newest page and one older a pass) wait in `pending` until read: half of those sampled
had a German dub. The Pirate Bay's and kickasstorrents' come from `web/german_sweep.py` (`_swept`: named as anime releases are,
or the AniList entry's year is the name's). Names are matched by `anime.anilist_matches`;
a name giving a season and no episode is a batch (`season_pack`: the matcher reads "Show - S01 [BD]" as episode 1). The
review (`review`): a card per AniList entry -- not in the library, or in it with N of its episodes in German (the track
inventory, `library_german`) -- with the releases that bring German: each says which episodes it would replace (on disk
without German) and add; one bringing nothing is left out, blacklisted entries too. Download (`POST
/api/anime/german/{id}/download`): episodes on disk without German -> `erai.replace_from_magnet` with the ones not on disk
filled from the same torrent (`missing`, numbered as the library shows them); else `anime_missing.enqueue_download`,
`publish`. Replace (a release whose episodes are on disk without German) opens the library's Replace dialog first,
filled in (`POST .../{id}/plan`: magnet, files, missing episodes; `MagnetReplaceDialog` `initialMagnet`), and marks
the release queued once confirmed (`.../queued`); a queued release's episodes no longer count for the anime's other
releases, so one Frieren batch queued takes the others off the review. AnimeZ and indexer links are fetched and kept as
uploaded `.torrent`s (`_german_magnet`; Uindex swaps Prowlarr's magnet and download-link fields, so either is read as
what it is). Removing goes by the release's name (`plain_name`, `discarded_names`), in this review and Movies & Shows'
alike: one torrent from two indexers at two rounded sizes, one without its info hash, came back as the other's copy. Remove (`/discard`),
"Wrong anime?" / Link (`/link`, names like it follow, `links`). "Not this anime" (`/reject`, Dec 2026) keeps
name -> entry in `rejected`: later releases of the name are not matched to it (an indexer's leaves the review, another
source's waits unmatched) -- removing went by the whole name, so each new release of the series Dark came back as the
OVA Dark. Left out without a word: a release named as a Movies & Shows title its AniList match is not (`mas_title`,
by TMDB id through the anime lists, else the years; a year in the name tells namesakes apart: Iron Man (2010) is the
anime), and an anime film Movies & Shows has with German (`mas_film`: A Silent Voice, Scarlet) -- the snapshot hands
`review` the Movies & Shows library. Nothing downloads on its own. First pass: 1,191 German
releases looked at, 135 anime (107 not in the library, 26 without German), 47 unmatched.

German dubs, queued releases (Dec 2026, `anime_german.settle`): a release stays "queued" only while its download
runs. Its job -- by the id kept when queued, else (that id is the queue entry's; the job that ran has its own) by the
torrent's info hash over every anime-download job, archived ones too (`_jobs_by_hash`, seconds: the pass only, `deep`)
-- or the Replace download the release reconciler drives (`erai` state: done / existing / duplicate / replaced are
done, failed / removed failed). Done: status `done`, off the page; failed: back in the review with `failed` (why),
shown on the row. Before, 64 releases filed long ago still read "Queued".

German dubs, continued (Nov 28 2026): a blacklisted anime is shown with a Blacklisted tag, not left out, and
offered no Download (its downloads are refused). Each pass matches again every release still waiting (`discover`), not
only those found again -- a source read back past its older pages lists them no more -- so a better matcher reaches them.

**Anime films: the anime library or Movies & Shows** (Dec 1 2026, `anilist.film_home`, `anime_missing.film_place`):
every anime download AniList files as a film (`enqueue_download` with `kind="movie"`: German dubs, Search) is placed
before it is queued. More than one episode: a show, whatever AniList says (Tatsuki Fujimoto 17-26, a "movie" of
eight) -- filed by its files' numbers, its own collection's Season 01. A chain of SEQUEL / PREQUEL / PARENT /
SIDE_STORY / SUMMARY links, walked through other films, reaching a TV/ONA/OVA entry: its show's Season 00 (JUJUTSU
KAISEN 0, Take On Me, Kizumonogatari) -- the entry's episode 1, published. No tie to a series: a film for Movies &
Shows (Spirited Away, Your Name, Maquia), published straight into the film library (`processor.anime.publish_film`,
`--publish` now goes for films too; before, every anime film waited in `staging/Movies` and showed in the Movies &
Shows queue). Unsure -- AniList unreachable, or a series linked only as ALTERNATIVE / OTHER (Akira's remake series, the
Mononoke films) -- it is downloaded and kept in Anime -> Review's Files to match (`--film-review <why>`,
`anime_unsorted.add(film=True)`; never `staging/Movies`, which the Movies & Shows queue lists), where Match files it
into a show and **Movies & Shows** (`POST /api/anime/unsorted/movie`, `anime_unsorted.file_as_film`) makes it a film
named as AniList names it. `film_home` ("anime" / "movie") on `/api/anime/download` and
`/api/anime/german/{id}/download` says it by hand.

**Release names: one set of rules** (`src/bankai/release_names.py`, Nov 28 2026). What a name, a description or a
track tag says is read there and nowhere else: `SEASON_EPISODE` (was written three times: processor/anime,
torrent/worker, web/anime), `GERMAN_CODES` / `is_german` / `names_german` (five copies: media, anime_library,
anime_dubs, processor/anime twice), `german_audio_named` (from the pipeline, which re-exports it; "GerDub" now counts),
`mentions_german`, `audio_languages` (MediaInfo, from uploaders) and `german_in_description` (from anime_german). Which
anime a release is stays `web.anime.release_readings` / `anilist_match` -- the one matcher every page and pass uses.
Polish rules there, never a copy in a page. The matcher, Nov 28: a first season's pack ("Show - S01 [BD]") has no
episode (it was episode 1); `SxxEyy` counts within its season, past an entry's end into the season's next part
(Dr. STONE S04E29 = SCIENCE FUTURE Cour 3 ep 5), a bare number still from the show's start; `anilist._next_season`
steps through a special or film between two seasons (Dr. STONE's Ryusui); several entries of one name that are one
show's seasons in order resolve to the first (`_settle_ambiguity`: DAN DA DAN) -- unrelated ones stay ambiguous; a
reading whose own name ends in the season number is that season, and "Name N" is tried for season N (Cyberpunk:
Edgerunners 2, linked OTHER on AniList); their sequel links are fetched for ambiguous names too; names the offline
index does not know at all are looked up on AniList's search (`anilist.look_up_names`, an exact title only, once a
week a name, `anime_metadata/anilist_name_lookups.json`: TANK CHAIR, Devils' Crest). Still unmatched by design:
S00 specials no special entry answers for, JoJo's TV-style part numbers, two entries titled alike (Cat's♥Eye 1983/2025)
-- Link them by hand.

German dubs, Nov 28 (later): a season's pack covers the whole library season -- the entry and the later parts that
follow it (`season_parts`: AniList's "Season 2" and "Season 2 Part 2", both Season 2 on disk, E01-E13 and E14-E25), as
(entry, episode) pairs; a range picks from that run ("14 ~ 25" = Part 2), a name naming a part keeps to it. Replace and
its preview map by the library file's own SxxE<N>, so Re:ZERO S02's 25 files replace both entries. Each release says
`batch`; the page filters Batches / Single episodes. The Replace dialog's preview is a table of what it takes (episode,
torrent file, library file, size) with the rest folded under "N other files left out" by reason, and the magnet
field's drop area hides once a magnet is in it.

**The Replace dialog's matching is adjustable** (anime, Nov 29 2026): every video file of the torrent is a row with a
tick box (taken or not) and an episode picker -- every episode of the ticked episodes' seasons, on disk or not, its title,
"has German" -- preset to the automatic match; files not ticked are preset to the episode their name says, not taken.
The preview gives the choices (`targets`, `files[].target`, from `_anime_targets` in app.py over the library listing). On
Replace the picks go as `assignments` ({file: its path in the torrent, anilist_id, anilist_episode}) to
`erai.replace_from_magnet`, which replaces the library files of those episodes and fills the rest, and hands the job
`--file-map PATH=AID:EP` instead of `--episode-map`: only those files are downloaded (`_keep_only`, the rest priority 0)
and each is filed as picked (`processor.anime.picked_episode`, by the path's last parts), whatever its name says. One
episode picked twice is refused. Movies & Shows keeps the read-only table.

German dubs, packs of several seasons (Dec 1 2026): a name naming seasons ("S01+S02+S03+S04", "S01-S04", "Season
1-2": `season_span`) holds them all, each season's entries (`seasons_of`, AniList's sequels from the matched entry,
past a short TV in-between of six episodes or fewer after a longer season -- The Seven Deadly Sins' Signs of Holy War);
a range past the entry's end runs on into the next season ("Bye Bye, Earth 01-20"); a range read as its first episode by
the matcher ("01-12" -> 1) is a pack (`release_episode`). Their AniList facts are fetched where not kept
(`fetch_seasons`, each pass and before a download). Download of a multi-season pack with nothing to replace reads the
torrent's file list and files each file as its episode (`assignments`: SxxEyy over the pack's seasons, a bare number over
the whole run) through `erai.replace_from_magnet(assignments=…)` -- one entry's download filed only the first season.
Before: Overlord's four seasons counted 13 episodes.

**Dialogs take 80% of the window** (Nov 28 2026, the user's word; `index.css`): every `dialog-content` at least 80vw x
80dvh, except alert dialogs (their own slot), `size='sm'` and dialogs marked `data-confirm` (a question and its buttons:
the cleanup, age-rating, delete and discard confirmations). Larger ones keep their size. Inner lists should grow with it
(`MagnetReplaceDialog`'s file list: `flex-1`, not `max-h-56`).

## The same video filed as two episodes (Dec 2026)

`fingerprints.twice()` (path -> the other files that are the same picture, kept in `fingerprints_twice.json`, brought up
to date by the fingerprint pass; `duplicates()` over the whole library is too slow for a page) goes onto the library's
episode rows as `twice` (`anime_verify.annotate_twice`): with which episodes, and which one is filed wrongly, from
what the episode check saw in either file. These are wrong files, not spare ones: SPY x FAMILY S01E01-12 were season 2's.
Never delete "the duplicate" without looking at `wrong`.

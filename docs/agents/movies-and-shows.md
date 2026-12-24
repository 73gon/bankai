# Movies & Shows: torrents, review, followed shows

_Moved verbatim from AGENTS.md (Dec 2026); section numbers are the old ones._

## 15e. Torrents (Movies & Shows)

Page `/mas/torrents`: "From magnet or .torrent" takes a release one has (`POST /api/direct/magnet`: the magnet, or a dropped file's, made a search row, `direct.from_magnet`) on to the same download dialog. Any release Prowlarr finds (Movies or TV categories; quality, title has / lacks,
minimum seeders -- Prowlarr gives no descriptions to filter on), downloaded **as it is** into a library
root picked per download (`web/direct.py` `targets()`: every Movies and Shows root, "English" when the
folder ends in `_en`; the anime roots are left out -- anime is filed by AniList from the Anime page).
No dub, sync or review. Job `direct-download` (`processor/direct.py`): its own lane, no pipeline slot
(`jobs._is_direct_job`), and its own qBittorrent category `bankai-direct` -- under `bankai` the anime automation,
while off, paused it with the rest of its backlog. A movie is its largest video that is no sample (`matcher.is_sample`: "-sample" ending or opening the name, a
`Sample` folder) -- a scene release packs the film in RARs beside its sample, and the sample was filed as The
Mandalorian and Grogu, one minute long (Nov 2026); such a release is rejected and removed (no unrar here) --
`<root>/<Title (Year)>/<Title (Year)>.ext`; a
show's files go by their SxxEyy into `<show>/Season NN/<show> - SxxEyy.ext` -- the root's own folder
for the show when it has one (matched with or without its year), flat when that folder is flat. A file
already there is never replaced. No stall limit (Nov 2026, the user's word): a seederless or slow download waits as long as it takes --
after an hour without progress it was failed, its torrent and what it had fetched deleted (The Breadwinner at 11.8%).
A release whose own link fails (Prowlarr answers 429 to every grab from an indexer it has disabled; 1337x, its site
down, gives no info hash) is taken from another indexer listing the same name (`direct._elsewhere`: letters and
digits compared, most seeders): before, such jobs failed in their first second however often run again (Nov 2026).
**Retry takes up what the failed attempt downloaded** (Nov 19 2026): a direct download records its torrent on the job (`BgJob.torrent_hash`); Retry hands it on as `--info-hash` while qBittorrent still has it, and `download_direct` takes a torrent qBittorrent already holds without fetching the release's link (Animals: the retry's 1337x link answered 429 beside the first attempt's finished download). The sweep keeps a failed queued job's torrent a week (`RETRY_KEEP_SECONDS`), not 2 h. A retried attempt is archived to `jobs_archive`, not deleted, and its log shows above the new one's (`BgJob.retry_of`, `bgjobs.tail`). Error texts leave out the link (`_plain`, Prowlarr's carry its API key), and `reasons.classify_reason` reads no
links: the base64 of one held "vOe" and a 429 showed as "Stream extraction failed". Search rows keep their links server-side (`direct.found`): Prowlarr's
download links carry its API key.

**A match renames** (Nov 28 2026, `web/mas_rename.py`): matching a Movies & Shows title by hand (`POST
/api/mas/library/match`) used to change only what bankai showed; the folder and files kept their names (Jellyfin reads
the folder; new downloads looked for the show's folder by name). Now every folder of the title, in each root, takes the
name a download would get (the title's proper `Title (Year)`, or another folder of the title already there, which it
joins), and every video its download name (`direct.placements`, given the folder: a film's main file `Title
(Year).ext`, an episode `Season NN/Show - SxxEyy.ext` -- or beside the others in a flat show folder), subtitles, NFO
and thumbnail with it (`anime_layout._companions`). A folder is renamed whole (extras, artwork come along) when its
new name is free -- on NTFS a change of case alone goes through a name of its own --, else its videos move in one by
one. Never over a file; a title the library worker is rewriting is refused. Journaled (`mas_rename_moves/*.jsonl`);
the toast's Undo (`POST /api/mas/library/rename/undo`) puts the last run back. The match moves to the new folder
name; encodes and the track inventory follow; Jellyfin is told. Undoing a match renames nothing. A film without a
year is `Title.ext` now, downloads too (was "Title (unknown)").

## 15e2. Review (German-dubbed films and shows)

Page `/mas/review` (sidebar Movies & Shows -> Review, count `mas_review`), `web/mas_releases.py`, pass `mas_review`
(30 min; "Look now" on the page): Prowlarr is asked for "German DL" and "German" in the Movies and TV categories;
a release is kept when its tags -- after the year, else after the title its name gives -- say German audio
(`pipeline.german_audio_named`; "The Good German (2006)" is a title, "German Subbed" no audio), it has a seeder,
it is 1080p or more (`sharp`: a name naming no resolution -- DVDRip, XviD -- is SD and goes too; Nov 2026),
and it is no anime show (TMDB's Animation from Japan, `anime_show`, kept in the match as `anime`: scene names --
"Cowboy Bebop S01 German Dubbed DL" -- carry no anime marks; anime films stay),
and it is no anime (a bracketed group or an anime streaming site, and a name AniList knows -- the anime
automation's). Each is matched to TMDB by the title and year its name gives (`_match`: TMDB's names, the German
one too, compared without umlauts; a name with its German subtitle -- "Bridget Jones Verrueckt nach ihm" -- by
its first words and the year), the match kept per name in `mas_releases.json` (`matches`). What the library has already is offered
all the same, marked (below). Nothing downloads on
its own: Download (`POST /api/mas/review/{id}/download`) is a `direct-download` "by language" (each file by its
own audio into the German or English folder), named as TMDB names the title; Remove (`/discard`) offers it no
more; an unmatched release is linked by hand (`/link`, TMDB search; the name is matched so from then on),
downloaded as its name reads, or removed. Waiting releases the indexers stop listing go after 30 days. One row per torrent: its info hash, else its name
and size (`_same`) -- not its link: LimeTorrents' carries a new token every search, and each pass added the same
release again (one film 24 times, 1,265 rows for 386 releases); rows of one name and size are folded into one on
read (`_fold`, a decision kept over a waiting copy). A card shows its best-seeded four releases, the rest behind
"Show N more". "WEB-DL" is no "German DL" (`german_audio_named`): "... AMZN WEB-DL ... German Sub" passed. The
review leaves out what is no longer to decide: downloaded releases (the queue's) and whatever the library has in
German by now -- a film, an episode, or a season whole by TMDB's episode count (`matches[...]["seasons"]`) --
read from the library's held tree (`_library`, `library_walk`), never the disk: the page must not wait on G:.
A card's "Wrong title?" and a row's link icon link releases to another TMDB title (`/link`, as for unmatched). First
pass (Nov 10 2026): 547 German releases looked at, 221 titles and 62 unmatched for review.

**Uploaders followed** (Nov 2026, `web/uploaders.py`; Review -> Uploaders): QxR on kickasstorrents uploads German
dual-audio encodes whose names say only "English" or nothing, and Prowlarr gives no description or uploader. A followed
uploader's listing (`/user/<name>/<page>/`, 20 a page; kickasstorrents.to answers without Cloudflare) is read: the
newest page every pass, then back through the older ones until the first upload; each upload's page once, for its
magnet, size, seeders and the description's MediaInfo (`Audio #n: German / ...`). Those with a German audio track go into
the review (`german_candidates` -> `mas_releases.discover`, `german_audio`). A German word in the name is not enough:
QxR's "English + German" UHD releases carry German audio description as a separate `.ac3` among the extras, the MKV
English alone. Pass `uploaders` (15 min, at most 60 pages, one every 2 s; ~4,000 QxR uploads read back in about a
day), German finds' seeders read again after 3 days. The Pirate Bay too (Freddy1714's "MULTi" releases): apibay's `q.php?q=user:<name>` lists an uploader's newest 50 (no older, so following catches what comes from then on; `user:` finds nothing for re-uploaders like QxR's EXTRG), `t.php?id=` gives the description -- behind Cloudflare it answered 429 for days, so one is read every 30 s, 10 a pass, and on a 429 none for 6 h, doubling to a day (`blocked_until`, shown in the dialog). A description's MediaInfo is read in either form: kickass's short lines and the full text's `Audio #2` section with `Language : German` (subtitle sections do not count). Store `mas_uploaders.json`; `/api/mas/uploaders` (GET, POST,
DELETE `/{site}/{name}`).

**The German sweep** (Dec 2026, `web/german_sweep.py`, run at the end of the `uploaders` pass): German audio on The Pirate
Bay and kickasstorrents whoever uploaded it. The reviews searched for "German" and "German DL" alone: of 151 releases
naming German in a list of codes ("MULTi.LAT.FRE.GER.ITA") 148 were in no review, nor any whose description alone says it.
A pass reads the top lists of categories 207/211/208/212 and 16 of `searches()` (multi, ger, german, dual with each year
and season; a search answers 100 at most), takes names that say German, and reads 45 descriptions, one every 8 s, MULTi and
dual names first; kickasstorrents gets one search a pass. A 429 is waited out as above. **apibay answers "Torrent does not
exsist." (id 0) for a torrent's first hours, and its cache keeps that a day**: read as a description it meant no German,
and from Nov 17 to Dec 23 2026 hardly a followed Pirate Bay upload was found German. `tpb_description` returns None for it; nothing
is asked before 12 h (`DESCRIBE_AFTER`), and None is asked again after 26 h. MediaInfo's audio tracks decide over loose
words. `german_candidates` feeds `mas_releases.discover` and, for anime, `anime_german._swept`. Store `german_sweep.json`,
one pass at a time in any process (`german_sweep.lock`).

**What the library has, and Replace** (Dec 24 2026, the user: "sometimes I want to replace the existing one").
`web/mas_owned.py` reads the library's files from `library.db` **by TMDB id** (folder names differ from TMDB's: "Dune
Part One") and compares each release by its name and size: picture class, HDR, bitrate weighed by codec; an "AI
upscaled" 2160p counts as 1080p. Each release gets `compare` (`place` new / upgrade / owned, `verdict` better / same /
worse); the page lists a row per title, its releases best first (`mas_owned.order`: one that can be downloaded before
a better picture nobody seeds). Films below 1080p or with few bits are "Low quality" in the library (`low`).

- **Replace** (`POST .../download?replace=true`) downloads into the old file's own folder with `--replace-path` and
  `--keep-old`: `processor/direct.unfit` wants readable tracks, German audio and the old file's length (0.93-1.4 of
  it), else the old one stays and the job fails saying why. The swap is `web/kept_files.py`: the new file is brought to
  `<libraries>/.bankai-replaced/incoming` first, then renames; the old video and its subtitles are kept 7 days
  (`kept_files.json`, "Replaced" on the review page puts one back), deleted by the `job_archive` pass. A plain
  download of a film the library has answers 409. Replace with magnet link still deletes at once.
- **Instead** (`instead=true`): another release of the title still downloading is given up
  (`torrent_ties.give_up`). A review download deleted from the queue before it is done waits in the review again
  (`mas_releases.put_back`).

## 15f. Followed shows (English, from torrents)

Search → a show → **Torrent** tab → Follow (`web/mas_follow.py`, store `mas_follow.json`): every aired
episode TMDB lists is downloaded, no review. The dialog shows seasons, what the library has and an estimate
(median per-episode size of the indexers' releases at the chosen quality, else running time). Pass
`mas_follow` (10 min, 3 Prowlarr searches a pass, at most 6 follow downloads at once, 20 GiB reserve): a season
mostly missing → its pack, else single episodes (a pack search that found nothing turns into episode searches);
retried after 12 h; a season held only in English is searched with "German" every 3 days. Picking: right show
(`same_title`, "The Office US" counts), right season, no multi-season packs, German first, then quality (never
above the one chosen), then seeders; releases that failed before are skipped. Jobs are `direct-download` with
`--root-german/--root-english --follow <tmdb> --episodes S01E01,…`: each file goes by its **own audio**
(ffprobe; release name only if unreadable) into the German or English folder, an English file never beside a
German or English copy, a German one replaces the English-only copy (`direct.remove_with_sidecars`). Library
page: followed shows get cards even with nothing on disk; their drawer (`FollowedShowView`) lists every
episode German / English / Downloading / Missing / Not aired, with Search per episode or season (a Prowlarr
picker, filed the same way) and Look now. An English episode's subtitles count when they are a file beside
it (`<stem>.srt`, `.en.srt`, a `Subs` folder: `direct.english_subtitle_file`), in the drawer and on the library's
episode bar alike: the bar read only the file's own tracks and called Dexter S03-S05 "without English subtitles"
(Nov 2026). The bar reads the names from the held tree (`library_walk` keeps subtitle names beside the videos,
`lister`), no disk read per file. Films: the Torrent tab lists releases best first, Download files by
language the same way. TMDB numbering is used; a show the release groups number differently shows episodes
missing that are on disk under another number.

## 15g. German subtitles for German-dubbed files (`web/mas_subs.py`)

The scheduler pass `mas_subs` (hourly) gives a German-dubbed film or episode with no German subtitle track a
`<name>.de.srt` beside it (and `.de.forced.srt`, the same release's foreign-parts-only one). Anime needs none: every
German-dubbed anime file has German subtitles already (Dec 2026, 2,123 files).

- **Sources, no account**: OpenSubtitles' REST search by IMDb id (TMDB `external_ids`; the id padded to 7 digits,
  or it redirects), episodes by `episode-E/imdbid-…/season-S`; Gestdown by the show's TMDB id. OpenSubtitles hands
  out about 30 downloads a day before its bot check: bankai takes at most 20 in any 24 h, 4 a pass, and after a
  refusal (401/403/429, a web page) none for 12 h. BluRay/WEB releases are tried before DVD/TV ones.
- **Nothing unfitted is written**: the German track's silences are read with ffmpeg (`silencedetect`, the centre
  channel of 5.1; the whole file, minutes on G:/E:, kept in `mas_subs_speech/`), and the cues must fall on speech at
  one offset (±60 s, and maybe a 25/23.976 speed change) standing 4+ standard deviations above every other offset
  (`MIN_Z`: a film of constant talk lines up fairly well anywhere) and the same in each quarter of the file -- a different cut, a broadcast timing or another film is turned down. The subtitle is
  written moved onto the file's time, ads ("www…", "….app", "opensubtitles") dropped. Blade Runner 2049 (Dec 2026):
  a BluRay subtitle 14.5 s off, z 9.5, every quarter at −14.5 s; 12 Angry Men 13 s off, z 5.5; another film or
  random times 2.6–3.0. Downloaded subtitles are kept (`mas_subs_cache/`): judged again without a download.
- State `mas_subs.json`: per file done / trying / unfit / none (the last two looked at again after 30 days).
  Of 664 files without (Dec 2026) 496 are cartoon episodes (Adventure Time, SpongeBob, Avatar) with German
  subtitles on neither site.

## 15h. Artwork with the title on it (`web/mas_artwork.py`, `web/artwork_pick.py`)

Every card in ZonTV (and Jellyfin) should carry the title: the poster (Primary) and the landscape thumb (Thumb) are chosen
by bankai for every film and show matched to TMDB (Dec 2026). The other slots too since: the logo (best voted PNG in the
wanted language -- Jellyfin had fetched Avatar's Vietnamese one for a wrongly matched film), the backdrop (best voted
textless) and the season posters (as the poster). A logo must read on a dark background, where ZonTV draws every one:
`artwork_pick.light_first` passes over a logo whose opaque pixels' mean HSV value (brightest channel -- a red logo is not dark) is under 0.35
(`DARK`; measured at w300, kept in `artwork_value.json`) where a lighter one exists in the wanted languages, in order; anime logos alike
(`anime_artwork._automatic`). Only dark ones: the best voted stays, ZonTV brightens it. The rule for poster, thumb and
season posters, per folder (a thumb falls back to the best textless backdrop where TMDB has none with text -- a card
needs a picture; the library still marks it):

- **Language**: a folder in an English library (Jellyfin's library language, `root_languages`; by the root's name, `_en`,
  without Jellyfin) takes English. A German one follows `metadata.artwork_title_language`: `auto` takes English unless the
  German title is another name (letters compared, `titles_differ`) -- then German; `de` / `en` always that. Then the other of
  the two, then any language with text; textless never.
- **Clean, not an advertisement**: TMDB's pictures are read with RapidOCR (`pip install .[artwork]`; without it votes alone
  decide) and a picture counts as clean when every word read belongs to the title's English, German or original name (or a
  word like "Chapter"/"Kapitel"). The best-voted four of each language are looked at, in order, until a clean one is found;
  none clean: the best-voted with the title anyway, and the title marked.
- TMDB's titles and pictures come in one request (`append_to_response=images,translations`, row `v: 2`); besides the best 40
  the best six of each language are kept, as textless backdrops take all the votes.
- `mas_artwork.run(cards, dry_run=...)` is the pass; it writes over a poster or thumb another program left (the user's
  choice, Dec 2026) but never over one chosen by hand in the Artwork dialog. Jellyfin is asked for a normal refresh of the
  folder, never "replace all".
- What each title got is kept in `mas_artwork_auto.json` (`clean` / `unread` / `ad` / `none`): the library's
  "No text artwork" tag and filter list the titles to fix by hand.
- **Tuning, and the artwork lab** (Dec 2026). Every number the choice turns on is in `artwork_pick.Tuning` (`TUNING`
  the ones in use): `look` (4), `slack` (3 letters), `word_match` (0.8 of a word's letters found in a name),
  `block` (runs of 2 letters count), `foreign_share` / `foreign_min` (0.5 or 3 non-Latin letters: "another script"),
  `dark` (0.35), `tone_look` (6), `textless_thumb`, `title_language` (None: the setting). `choose`, `verdict`,
  `light_first` and `mas_artwork.automatic` take one. `in_use()` is `TUNING` with what
  was saved on the page over it (`artwork_rules.json`), and what everything goes by when no Tuning is given -- the
  anime cards too. `wide` (0: off): logos at least that many times as wide as tall go before taller ones **of the
  same language**. **Upkeep -> Artwork** (`/artwork-lab`, `web/artwork_lab.py`, `web/routes/artwork_lab.py`,
  `pages/ArtworkLab.tsx`; rebuilt Dec 22 2026, the first one was sliders over one title and could not do anything):
  `board` is every title's poster, thumb, logo and backdrop as in use, filtered by what deserves a look (`flags`);
  a title opens with why its picture was taken and every other one, a click takes it (`POST /api/mas/artwork`, by
  hand from then on); **Rules** tries other numbers on the whole library at once, shows before and after, and
  "Save" keeps them and writes the pictures of the titles they change (`POST /api/artwork-lab/rules`). A slot
  chosen by hand is never flagged nor changed. "Read the other N" reads candidates the choice never
  reached (into the same `artwork_text.json` / `artwork_value.json`). Found with it
  at once: Tenet's best poster read as "人 W" (a stylized letter), so "another script" on two letters; Bright's
  English posters adverts for "WARD", a character's name.

## Are the seeds really there (`torrent/swarm.py`, Dec 22 2026)

The Movies & Shows review and German dubs showed the seeder number the site listed: of 15 films and shows listed
with 1 seeder 2 had one, while anime listed with 1 on nekobt mostly had several. The pass `swarm_check` (10 min, the
due ones of what the reviews show) asks the swarms: `torrent/swarm_probe.py` -- standard library only -- is handed
to the python **inside qBittorrent's container** (`docker exec`), so it can only leave through the VPN; without
`vpn.control_url` nothing is asked. It announces to the magnet's trackers and a few public ones, asks the DHT, connects to the
peers and reads what they hold (bitfield / have-all); no piece is requested. Kept per hash in `swarm.json`.

- **alive**: a seed answered, or peers holding all of it between them, in the last 4 days. **dead**: nobody at two
  checks 5 h or more apart and no tracker counts a seed; or four over 2 days though trackers count under 5.
  **unsure**: not yet either. Asked again after 3 days / 4 days / 7 h. A check with under 3 trackers answering is
  thrown away (our connection, not the torrent).
- `swarm.dress` gives a review's release its verdict and the swarm's number. Dead ones are hidden behind "Show dead"
  and not counted in the sidebar; they come back when a seed does. "Check seeds" in the selection bar asks at once.
- **Private trackers' torrents are never asked for** (`swarm.private`): announcing them elsewhere breaks their rules.
- A seed behind a NAT without a forwarded port cannot be connected to and is not seen: hence the several checks, and
  trackers counting 5 or more are believed.
- **Downloads too**: the pass asks first for qBittorrent's unfinished torrents, running or stopped, that no seed is sending to
  (`swarm.downloads`). qBittorrent's tab shows the dot at Seeds and "Check seeds" in a torrent's menu; the queues say
  "has a seed" / "no seed answered" / "dead" beside a download nothing comes in for (`row["swarm"]`). It only says so: a
  download is never stopped or failed for it (no stall limit).

## The archive of downloads (`web/archive.py`, Dec 25 2026)

The user: every torrent downloaded is kept for the day a drive dies, and to go back to an older version. `archive.db`
(SQLite, state directory), one entry per info hash, **never overwritten by a replacement**: which entry the library's
files come from is worked out in `states` (newest first, per episode: `covers` = "m", "S01E02", "S01*",
"<AniList id>:<episode>"), so a newer download makes the older one "earlier". The module's docstring has the rest.

- Filled by `processor/direct._archive` as a download is filed, and by `collect` (pass `archive`, every 5 min) from the
  job records and the anime and manga release tables; the first run took in everything `jobs_archive` still knew
  (3,453 torrents). `.torrent` files are kept by `QBittorrentClient.remove` / `keep_files`, private ones 0600.
- Only real magnets are stored (`_clean`): an indexer's link carries Prowlarr's API key, a private tracker's magnet
  the user's passkey. Private `.torrent` files never go into a backup.
- Backup: `bankai-archive-<date>.zip` weekly to `bankai-backup` on every library drive, 8 kept. `restore` only adds.
- `archive_check` asks the swarms (each torrent about monthly, 24 an hour). `archive_substitutes`
  (`web/archive_fetch.py`) looks for a similar release for library titles with no living torrent (2 titles / 15 min);
  films and shows only with German audio where the library's copy has it (the user), a title there in English only its
  like; anime German-dubbed (the German dubs' review) before German-subtitled.
- "Get again" for films and shows goes through `web/mas_download.queue`, the review's own way (old file kept a week);
  anime through `erai.replace_from_magnet`.
- In the review the rest of a group is `place: "alternative"` once one was taken (`mas_releases._passed_over`),
  until a newer one is found, the download fails or its film is deleted.
- Direct downloads run at most `web.max_direct_downloads` (5) at once (`jobs._direct_room`); one receiving nothing after
  15 minutes gives its place up.

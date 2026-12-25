# AGENTS.md — bankai developer/agent reference

The quick reference for any agent (AI or human) working on this codebase: read it in full before making changes.
Each area of bankai has its own reference in `docs/agents/` (§7) -- read the one for the area you touch.

---

## 1. What bankai does

bankai fuses the **German dub audio** scraped from a streaming site (filmpalast,
aniworld, …) with the **HQ English video** obtained via torrent into a single
Plex/Jellyfin-ready MKV. It is operated through:

- a **CLI** (`bankai …`)
- a **web control panel** (`bankai web serve`) — served on port 9988

---

---

## 2. Repository layout

```
config.example.toml          Template for every config key (authoritative docs)
pyproject.toml               Python package / deps / entry point
scripts/install.sh           One-liner installer (sets up venv + Playwright)
docs/agents/                 Area references (see §7)
src/bankai/
  cli/
    main.py                  Typer CLI entry point (all subcommands)
    bgjobs.py                Background-job registry (detached processes)
  config.py                  Pydantic-settings config model
  logging.py                 Rich + ANSI logging setup
  notify.py                  Discord/webhook notifications
  backend/
    services.py              qBittorrent + Prowlarr API clients
    transfer.py              rsync → native-move fallback
  db/
    schema.sql               SQLite schema for the job queue
    state.py                 DB helpers
  metadata/
    tmdb_titles.py           TMDB titles: search, German names, a show's episodes (Movies & Shows; TVDB gone Oct 2026)
    tmdb.py                  TMDB artwork + genres
    anilist.py               Anime identity: AniList API cache, title index, resolve/settle
    offline.py               anime-offline-database per AniList id (titles, AniDB cross map)
  processor/
    extractor.py             Playwright / yt-dlp German stream downloader
    pipeline.py              Orchestrates all four stages end-to-end
    remux.py                 mkvmerge remux stage
    sync.py                  Audio-offset / atempo stage (alass + visual)
    visual_sync.py           Frame-hash visual alignment (coarse→fine)
  queue/
    models.py                Job dataclass
    worker.py                Async job runner
  scraper/
    base.py                  Scraper ABC
    http.py                  HTTP helper
    registry.py              Scraper registry
    backends/
      aniworld.py
      bs_to.py
      filmpalast.py          Primary German source — quote() URL-encoding fix applied
      kinox.py
  torrent/
    matcher.py               Fuzzy title matching
    prowlarr.py              Prowlarr search client (TorrentCandidate + info_hash)
    qbittorrent.py           qBittorrent API wrapper
    selector.py              Quality / size / seeder filter + leading-words guard
    swarm.py                 Whether a review release's seeds really answer (swarm_probe.py runs in qBittorrent's container)
    worker.py                Download + poll loop
  web/
    app.py                   FastAPI app factory (all API endpoints)
    availability.py          Background availability checker (filmpalast cache)
    artwork_pool.py          Every picture a title could show, for ZonTV (library.db); textless ones read for text
    mas_owned.py             What the library has of a film/show, and how a review release compares
    kept_files.py            Files a Replace took the place of: swapped safely, kept 7 days, put back
    archive.py               Every torrent downloaded, kept for good (archive.db); its backup; archive_fetch.py: out of it again
    mas_nfo.py               NFO files beside films and shows, from library.db (`bankai library nfo`)
    mas_download.py          Queue a film's or show's release, from the review or the archive
    german_sweep.py          German audio on public sites in names' language lists and descriptions (both reviews)
    discover.py              TMDB popular/trending + search + poster cache
    jobs.py                  Web-job queue (pending.json + snapshot)
    media.py                 ffprobe probe + repack helpers
    players.py               Who is watching (ZonTV, Jellyfin); no answer means somebody might be
    review.py                Per-file review state (stage / delay_ms / fps / drift)
    server.py                Static-file / SPA serving
    title_art.py             Backdrop, logo, poster and facts of every library title, from library.db, for the UI
    frontend/                Vite + React + Tailwind v4 SPA
      src/
        App.tsx              App shell: the sidebar, a page's tabs, the keys (docs/agents/frontend.md §0)
        shell/               places.ts (every page and where it is), search, vitals, theme, kept-pages, scroll-memory
        icons/               Licht Icons, the only icon set (zon.ts: zon/ui's own)
        pages/
          Library.tsx        Movies & Shows queue table (its studio: components/review/waveform-review.tsx)
          Discover.tsx       TMDB popular grid
          Search.tsx         TMDB search; German dub queue, or Torrent (follow a show / download a film)
          Server.tsx         Media-server browser
          Settings.tsx
        components/          bankai's own parts (StatusTag, SortHeader, CollectionGraph, …)
        lib/api.ts           Typed fetch wrappers for every API endpoint
      index.html             <html class="dark"> — dark mode always on
      postcss.config.js      @tailwindcss/postcss (v4)
tests/                       pytest — the whole suite passes (~1,760 tests, ~4 min)
```

---

---

## 3. Where it runs: seireitei

### keller (primary — runs the web UI + pipeline jobs)

> **Moved to WSL (Sept 2026).** bankai no longer runs as the Windows service
> `bankai-web`; that service is stopped and disabled. It runs inside the WSL2
> distro **seireitei** under systemd, together with qBittorrent, so the whole
> pipeline sits on one machine and off the laptop. The Windows rows below are
> kept because the media drives are still NTFS, reached via `/mnt/g`, `/mnt/e`.

| Property     | Value                                                                |
| ------------ | -------------------------------------------------------------------- |
| Distro       | `wsl -d seireitei` (Ubuntu 24.04, systemd, WSL2)                      |
| Repo / venv  | `/home/malik/projects/bankai` , `.venv` installed as `.[web]`         |
| Config       | `/home/malik/projects/bankai/config.toml`                             |
| State        | `/home/malik/.local/state/bankai/`                                    |
| Services     | `systemctl {status,restart} bankai-web` / `bankai-automation` / `qbittorrent` |
| Logs         | `journalctl -u bankai-web -f`                                         |
| Listens      | bankai `127.0.0.1:3003`, qBittorrent `127.0.0.1:8080`                 |
| Prowlarr     | `127.0.0.1:9696`, docker `deploy/seireitei/prowlarr/compose.yaml` (+ FlareSolverr), config `~/.config/prowlarr`; public indexers Knaben, The Pirate Bay, YTS, LimeTorrents, and through FlareSolverr (tag 1) 1337x, EZTV, kickasstorrents.to/.ws, ExtraTorrent.st, Uindex. A site behind Cloudflare passes Prowlarr's test when added and then fails every search: give it the tag (EZTV failed so from Oct 27 to 31 2026). Every German indexer Prowlarr knows is private. Moved here Oct 2026 when the mediaserver went dark |
| Reachable    | `http://seireitei:7003` , qBittorrent `http://seireitei:7004`         |
| Downloads    | `/mnt/g/qbit` (G:\qbit) — **not** inside the WSL image, see below    |
| Staging      | `/mnt/g/bankai/staging` — same volume as the library, so publish renames |
| Media roots  | `/mnt/g/media/{movies,shows,shows_anime}` — 9p, measured 88.9 MB/s    |
| Boot         | Windows task "Seireitei WSL Server" starts the distro and holds it open |
| Setup        | `deploy/seireitei/setup.sh` (idempotent, run as root)                 |

**Two processes.** `bankai-web` serves the UI; `bankai-automation` (`bankai anime
worker`) runs the anime automation cycle. The web unit sets
`BANKAI_ANIME_WORKER=external`, so it never runs the cycle itself: its Retry /
Run-now buttons write `erai_cycle_request.json`, and the worker's status comes
from its heartbeat `erai_worker.json`, both in the state directory. Without the
variable (tests, Windows) the web process runs the cycle as before. The two
share the release state under a file lock (`erai_state.lock`).

**The library worker** (Nov 2026): `bankai-library-worker` (`bankai library worker`, `web/library_worker.py`)
runs the passes that rewrite library files -- encode, browser audio, track cleanup -- when bankai-web is started
with `BANKAI_LIBRARY_WORKER=external`, so a restart of bankai-web (any deploy) no longer cuts an encode off. They
talk through files: the queues and rules where they always were, written by the web UI (a change to one makes its
pass due at once in the worker); the worker's heartbeat `library_worker.json` (every 2 s) carries each pass's
`progress` -- read through `encode_library` / `browser_audio` / `track_cleanup.current_progress()`, never the
module's `progress` dict from outside the pass -- and each pass's run for the Dashboard (`pass_row`). Shared state
files are written under `web/state_lock.StateLock` (a thread lock plus an flock), the four modules' `_LOCK`. One
process has the passes at a time: whoever runs them holds `library_passes.lock` (`claim`); bankai-web without the
variable takes it at startup, the worker waits for it (its recovery would throw away the half-written result of an
encode running in bankai-web), and a bankai-web finding it taken leaves the passes alone. On a change to bankai's
code the worker starts no new file, lets the running ones finish and exits 3; systemd (`Restart=always`) brings it
back on the new code -- nobody waits for an encode to end to update. Restarting the worker itself still stops its
encode (it goes on from its last finished step).

**Nothing on G: from the event loop** (Nov 2026). While qBittorrent writes large downloads onto G:, one stat
there can take minutes (105 s measured), and a stat made on the loop froze bankai-web whole: the HEVC pass
looked at every anime file inline (`check_hevc_upgrades`; now in a thread, and the pass and the episode-picture
pass run off to the side like `mas_follow`). `web/loop_watch.py` writes every thread's stack to the journal when
the loop has not run for 20 s (py-spy needs root) -- look there first when the UI hangs.

**A question to a Windows drive is dear** (measured Dec 25 2026): a stat on /mnt/g took 0.5 ms in September and 7-30 ms
with the machine's 6 processors overloaded (`/proc/pressure/cpu` at 75%: other projects' builds and renders), and writing
went from 89 to 5-10 MB/s -- on every /mnt drive, the SSD too; Linux's own disk did 108. It is the way through
Windows (9p, 64 KB a round trip), not the disk, and not Python. So a pass over the whole library asks the held tree
(`library_walk.files` / `lister`, `anime_files.held`), never the drive file by file.

**Tabs answer from snapshots** (`web/snapshots.py`): each tab's response is
kept built and gzipped, rebuilt in the background when its input files change,
and invalidated by any successful non-GET `/api/` request so the page's next
load waits for fresh data. A new tab endpoint that is slow should be a snapshot.

Downloads sit on G:, not on ext4 inside the image. The image lives on C:,
grows with everything written into it and never shrinks back, and reports its
virtual maximum as free space -- so the 100 GiB reserve never fired and 233 GB
of torrents filled C: to zero (Sept 2026). On G: the free space is real, and
download, staging and library share one volume.

The Windows service on keller and the mediaserver are history: `docs/agents/legacy-windows.md`.

---

## 4. Deploy (on seireitei, where the repo is the live instance)

```bash
cd /home/malik/projects/bankai
(cd src/bankai/web/frontend && npm run build)        # when the frontend changed; the build is committed
.venv/bin/ruff check src tests                        # all pass (CI runs it on every push)
.venv/bin/python -m pytest -q                         # all pass (~4 min)
git add -A && git commit -m "…"
sudo systemctl restart bankai-web                     # + bankai-automation when the release state / cycle code changed
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3003/api/health   # 200
```

The library worker restarts itself between files when bankai's code changes -- never restart it by hand
mid-encode. bankai-web has `KillMode=process`: a restart leaves running jobs alone (§8). Push only when the user
says so (`git push origin main`).

---

## 5. Key operational gotchas

### qBittorrent not answering

A running download waits for qBittorrent (`wait_until_complete`): no answer, a timeout or a forgotten login (401/403/5xx)
is waited out with growing pauses for up to 12 h (`UNREACHABLE_GIVE_UP_SECONDS`), logging in again; a torrent missing
from its list fails the job only after 10 minutes. Ten tries (a minute and a half) used to fail it: on Nov 17 2026
qBittorrent did not answer for six minutes while G: was busy and 16 Movies & Shows downloads failed at once. The queues'
selection bar has Retry for the ticked failed jobs (`QueueSelectionBar` `onRetry`, `retryJobs`).

### qBittorrent frozen on G:

On Dec 24 2026 fifty large downloads started at once and qBittorrent stopped answering for an hour: it wrote through
memory maps, and unmapping over 9p held a lock its every thread needs (all in `__vm_munmap`, one in `p9_client_rpc`:
`cat /proc/<pid>/task/*/wchan`). It runs with `Session\DiskIOType=SimplePreadPwrite` since (`disk_io_type` 3) -- keep it so.
`docker stop` cannot end a process waiting on G:; it goes once that write returns.

### Service restart kills jobs

Restarting `bankai-web` terminates all detached child jobs (nssm job object).
**Always confirm no job is running before deploying.**

### Frontend after a deploy

The SPA bundles are hash-named and `index.html` is served with
`Cache-Control: no-cache`, so a normal reload picks up a new build. (Before
that header, a hard refresh was needed once more after this change.)

### Rate-limited Prowlarr indexers

Rapid repeated searches (e.g. 5+ within 2 minutes) trigger Prowlarr's per-indexer
rate-limit. The indexer's `disabledTill` timestamp shows when it recovers. Wait
before re-running the torrent step.

---

## 6. Running tests

```bash
.venv/bin/python -m pytest -q                  # everything (~1,760 tests, ~4 min)
.venv/bin/python -m pytest -q tests/test_x.py  # one file
.venv/bin/python -m pytest -q -o faulthandler_timeout=60   # a hang: every thread's stack after 60 s
```

Tests are pure-Python (no live servers): they mock HTTP, ffprobe and the filesystem. Warnings are errors
(`filterwarnings = error`), so a leaked event loop or socket fails whichever test the garbage collector happens to
run in.

On seireitei the repo **is** the live instance, and bankai reads `config.toml` from the working directory.
`tests/conftest.py` (`_never_the_live_instance`) gives every test its own config, state directory and an
unreachable qBittorrent; before it existed, running the suite there paused every real download and wrote into the
live config (Oct 2026). Never remove it, and a new test that needs a config sets its own. Module-level asyncio
locks are `bankai.loop_lock.LoopLock` (one per event loop): a plain `asyncio.Lock()` held when one test's loop shut
down hung the next test waiting on it.

---

## 7. Area references (`docs/agents/`)

| File | What it covers |
| ---- | -------------- |
| `anime.md` | AniList identity, the file index, collections and disk layout, season names, missing episodes, Erai-raws, search and the matcher, German dubs, AvistaZ/AnimeZ and seeding, Blu-ray images, anime films |
| `library-upkeep.md` | The library worker's passes: Tracks, browser audio, track names, Shrink, Encode |
| `movies-and-shows.md` | Torrents page and `direct-download`, a match renames, the German review, whether seeds are really there, artwork and its rules, uploaders followed, followed shows |
| `manga.md` | Manga and light novels: identity, names, library, releases, chapters, auto review, plan, collections |
| `genres-and-library.md` | Curated genres, FSK age ratings, the Library page and moves between roots, the library index for ZonTV |
| `frontend.md` | The SPA: its design (places, look, words, parts), zon/ui, shared library and queue components, speed rules |
| `dub-pipeline.md` | The original dub pipeline: extraction, torrent, sync, remux, drift, review state, `_is_german`, torrent guards |
| `legacy-windows.md` | keller's disabled Windows service, the dark mediaserver, PowerShell pitfalls, old one-liners |

Architecture notes for the code itself:

- `web/app.py`'s `create_app` holds the endpoints that are not yet in `web/routes/<area>.py` (25 areas moved Dec 2026;
  left there: the anime library and its collections, the Dashboard, German dubs, the automation, unsorted files --
  blocks whose helpers are defined further down). A name the tests replace on `web.app` is looked up there when
  called (`app_mod.<name>`), not imported. A routes module's `register(app, ctx)` runs where its endpoints stood, takes what it shares from
  `create_app`'s locals (`ctx`) and returns what later code uses of its own. Routes modules have **no**
  `from __future__ import annotations`: FastAPI reads the endpoints' types, which are names local to `register`
  (as strings it could not resolve them, and request bodies became query parameters -- 422s).
- The anime release state (`erai_automation.json`) keeps the Erai catalogues in `erai_catalogs.json`; `erai._load_state`
  puts them back (`_attach_catalogs`). Read-only callers use `erai.state_for_reading()`.
- Slow tabs answer from snapshots (`web/snapshots.py`); nothing that may touch G: runs on the event loop
  (`web/loop_watch.py` logs every thread's stack after 20 s of a stuck loop).
- Where bankai-web's CPU goes: `curl -s '127.0.0.1:3003/api/debug/profile?seconds=60'` (`web/stack_sample.py`). Look there
  before guessing; it was files on G: asked for one by one (Dec 2026), which `library_walk`'s kept tree answers.
- Big JSON stores are written only when their text changed (the release state, the Erai catalogues, the Erai-raws
  index `erai_site.json`): an unchanged save used to make every reader parse megabytes again. Keep new stores so.
  Never hand work that takes `erai._STATE_LOCK` to a thread while the event loop's thread holds it (an RLock,
  re-entrant per thread): it deadlocks -- the reconciler holds it through its pass.
- Speed rules from the Dec 2026 rounds (measured page by page): an HTTP client is made with `bankai.net`
  (`async_client` / `client`), never with httpx directly -- a new one parses every root certificate, 100 ms of CPU;
  pages list torrents through `web/qbit_listing.py`; the release state is read with `erai.state_for_reading()`
  unless it is about to be changed and saved; `web/memory.py` hands freed memory back (glibc kept 3 GB); outside listings
  (nyaa, nekobt, a show's streaming-site episodes) are kept 90 s (`_kept_listing`); a pass that works per show
  must not re-read a state file per show (`anime_missing.available` is kept per state and file); a long list of
  cards renders its first ones at once and the rest just after (`lib/progressive.ts`, `useProgressive`); icons
  and the component library are one build file each (`vite.config.ts` `manualChunks`); per-job rows parsed from
  logs are kept on disk (`job_rows.json`); after a restart the Dashboard's snapshots are built first.
- The library index `library.db` (`web/library_index.py`, docs/agents/genres-and-library.md §15d3) is what ZonTV
  reads; its schema and ids are agreed with the ZonTV session -- change them only in step with it
  (`SCHEMA_VERSION`, `meta.schema_version`).
- Manga folder caches survive restarts (`manga_folder_stats.json`, `manga_contents_folders.json`): a folder unchanged
  since its archives were checked is trusted without a stat per book; `manga_library.forget` drops a folder bankai
  changed.

---

## 8. Things that must NOT happen

- **Never push code that breaks the test suite** (`.venv/bin/python -m pytest -q`: all pass).
- **Never restart `bankai-web` while a real job is running** — it killed the job until Nov 12 2026; since then
  the unit has `KillMode=process` (`deploy/seireitei/bankai-web.service`): a restart stops the web server alone,
  jobs run on under their own supervisors and the next bankai-web finds them in the registry. Check that the
  installed unit still says so (`systemctl show -p KillMode bankai-web`) before relying on it. That includes the
  Dashboard's **Encoding** lane: an encode cut off restarts its picture from zero (up to an hour of GPU work).
  With the library worker on (`BANKAI_LIBRARY_WORKER=external`) encodes, browser audio and track cleanup run
  there and a bankai-web restart leaves them; never restart `bankai-library-worker` by hand mid-encode -- it
  restarts itself between files when the code changes.
- **Never request more than 4000 waveform bins** from the API — the backend
  rejects it with 422 and the frontend silently shows a blank canvas.
- **Never call `review_mod.forget(path)` on a deleted file** — use
  `review_mod.set_stage(path, "deleted")` so the Deleted badge persists.
- **Never use bare string substrings to detect German audio tracks** — always
  use whole-word tokenisation (see §11).
- **Never identify an anime file by its folder name** — the file index
  (`anime_files.json`) says what each file is; the layout decides folders.
- **Never download a manga or light novel release the user did not approve** — discovery
  only ever adds "review" rows; `approve`, the Search page's Download and `auto_review` (the user's
  `manga.auto_review`, on since Nov 2026) are the only ways in, and `auto_review` never approves a
  guessed match.
- **Never add `autoprefixer` or `tailwindcss` v3 back** — the project is on
  Tailwind v4 (`@tailwindcss/postcss`); a `tailwind.config.js` would conflict
  with `@theme inline`.

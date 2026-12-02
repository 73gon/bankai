# The German dub pipeline (Movies & Shows)

The original pipeline: stream extraction, torrent, sync, remux, review studio.

_Moved verbatim from AGENTS.md (Dec 2026); section numbers are the old ones._

## 7. API quick-reference (web)

All endpoints are served by the FastAPI app at `/api/…`. Base URL on keller:
`http://192.168.178.27:9988`.

| Method | Path                                                       | Purpose                                                 |
| ------ | ---------------------------------------------------------- | ------------------------------------------------------- |
| GET    | `/api/health`                                              | Liveness check — returns `{"ok":true}`                  |
| GET    | `/api/titles`                                              | Unified queue+library row list                          |
| POST   | `/api/queue`                                               | Enqueue a new movie `{title, year, url?, site?}`        |
| DELETE | `/api/queue/{job_id}`                                      | Cancel / delete a queued/running job                    |
| GET    | `/api/jobs/{job_id}/log`                                   | Last N log lines for a job                              |
| GET    | `/api/media/info?path=…`                                   | ffprobe result + review state for a library file        |
| GET    | `/api/media/waveform?path=…&stream=…&start=…&dur=…&bins=…` | Peak envelope (max 4000 bins)                           |
| GET    | `/api/media/audioclip?path=…&stream=…&start=…&dur=…`       | Short MP3 clip                                          |
| GET    | `/api/media/videoclip?path=…&start=…&dur=…&height=…`       | Short H.264 clip                                        |
| POST   | `/api/review/repack`                                       | Remux with delay (+ optional `atempo` drift correction) |
| POST   | `/api/review/approve`                                      | Mark library file approved for transfer                 |
| POST   | `/api/library/delete`                                      | Delete library file (writes tombstone, shows "Deleted") |
| GET    | `/api/discover`                                            | TMDB popular / search results                           |

**Waveform endpoint hard cap:** `bins` parameter capped at 4000 by the backend
(`le=4000` Query constraint). Requesting more returns 422 and silently leaves
the canvas blank. Always pass `Math.min(4000, …)`.

**Concurrent ffmpeg cap:** `_FFMPEG_SLOTS = threading.BoundedSemaphore(4)` in
`app.py`. A 5th concurrent waveform/audioclip/videoclip request gets a 503
`{"detail":"transcoder busy"}`. The frontend retries up to 4× at 600 ms intervals.

---

## 8. Pipeline stages

```
extract  →  torrent  →  sync  →  remux  →  library
```

1. **extract** (`processor/extractor.py`) — Playwright/yt-dlp downloads the German
   audio (or video when visual sync is enabled) from filmpalast/aniworld/etc.
2. **torrent** (`torrent/worker.py`) — Prowlarr search → qBittorrent download →
   poll until complete. Prefers `candidate.info_hash` as the tracking key.
3. **sync** (`processor/sync.py` + `visual_sync.py`) — aligns German dub to the
   HQ reference using frame-hash visual matching (coarse→fine, median offset,
   Theil-Sen drift, confidence). Low confidence sets `needs_sync_review = True`.
4. **remux** (`processor/remux.py`) — `mkvmerge` merges HQ video + German audio
   with `--sync` delay and optional `--default-track`.

0. **German release first** (`selector.german_release_first`, on; Nov 2026) -- before any of it, Prowlarr is
   searched for "<title> German" (and by the German title TMDB gives, `_german_title`; episodes: the season pack
   first). A release whose name says German audio (`german_audio_named`: German / Deutsch / GER, but not
   "Subbed" / "GerSub" unless it also says DL or Dubbed), ranked by the selector with German preferred, is
   downloaded through the torrent stage (`manual_candidate`); if its tracks hold German (`direct.has_german`,
   ffprobe) it is copied losslessly into the library MKV (`_copy_into_mkv`, every track kept) with nothing to
   sync and no review flag; otherwise it is removed and the stages below run as before. The German track synced
   from a stream often needed its delay set by hand.

The pipeline is orchestrated in `processor/pipeline.py`. The web UI enqueues
jobs via `web/jobs.py` → `web/app.py`. Jobs are dispatched by `web/app.py`'s
lifespan thread-pool (96 tokens, `_FFMPEG_SLOTS = 4`).

---

## 9. Audio drift correction

When a German dub runs at a different speed than the reference (classic PAL 25fps
vs NTSC 23.976fps), a constant delay alone cannot fix the sync.

**How it's detected:** `visual_sync.py` computes a `drift_ratio` (Theil-Sen slope).
`pipeline.py` also probes the German source video fps (`_probe_fps`) and stores
`source_fps`, `reference_fps`, and `drift_ratio` in `review.py`'s `ReviewState`.

**How it's corrected in the web review player:**

- The review studio (`Library.tsx` → `WaveformReview`) shows a **Drift** row
  under the German waveform.
- If `drift_ratio` was measured by the pipeline, a **Suggest ×factor** button
  appears (preferred over the crude duration ratio).
- The user can fine-tune with `−/+` (±0.05% steps) and preview the waveform in
  real time.
- On **Approve**, if `stretch ≠ 1`, `api.repack()` is called with `{atempo, track_index}`.
- The backend (`media.py → repack_audio_drift`) runs:
  1. `ffmpeg -filter:a "atempo=…" -c:a aac -b:a 384k` → `stretched.mka`
  2. `mkvmerge --audio-tracks !{original_idx} <orig> --sync 0:<delay_ms> --default-track 0:yes <stretched.mka>` → overwrites the library file.

---

**Large files in the studio** (Nov 2026, `web/review_audio.py`): a waveform or clip read from the file pays for the
video between the audio packets -- The Odyssey (88 GB 4K remux): 52-70 s a two-minute waveform, the overview's
half-hour chunks never finished inside their minute, the studio loaded forever. A file of 12 GB or more is read once,
end to end, by one ffmpeg pass (`ensure`, started when the studio opens it: `/api/media/info` -> `audio_cache`) into
`<drive>/bankai/review_audio/<key>` (path, size, mtime): per audio track a mono 8 kHz PCM (detailed waveform), a
200 Hz `abs` envelope (overview) and an AAC 2.0 copy (clips). Waveforms then read those by offset; until ready the
endpoint answers `{preparing}` and the studio shows the read's progress, loading the lanes when it is done; audio clips
and the video preview's reference track come from the AAC copy. Caches untouched three weeks go. The video preview
decodes and scales on the GPU (`hevc/h264_cuvid`, `scale_cuda`, `h264_nvenc`; CPU fallback, `_GPU_PREVIEW`): 4K HDR on
the CPU ran at a few frames a second (46 s for 10 s), now 5-8 s, mostly reading the file.

## 10. Review state

Stored in a JSON file at `LOCALAPPDATA\bankai\review.json` (keller) or
`~/.local/state/bankai/review.json` (Linux).

Key fields per path entry:

| Field               | Meaning                                                          |
| ------------------- | ---------------------------------------------------------------- |
| `stage`             | `review` → `approved` → `transferred` → `deleted` (tombstone)    |
| `delay_ms`          | Constant audio delay already applied to the file                 |
| `needs_sync_review` | True when visual-sync confidence was low                         |
| `sync_confidence`   | 0..1 confidence from visual alignment                            |
| `auto_delay_ms`     | Offset the pipeline auto-applied (baseline shown in review)      |
| `source_fps`        | German source video fps (captured during pipeline, if available) |
| `reference_fps`     | HQ reference fps (captured during pipeline)                      |
| `drift_ratio`       | Measured drift slope (source speed / reference speed)            |
| `transfer_status`   | `idle` / `transferring` / `done` / `failed`                      |

`library_delete` writes `stage="deleted"` (tombstone) instead of removing the
entry — this makes deleted movies show a **Deleted** badge in the queue table even
after the file is gone. Re-downloading the same title resets the tombstone.

---

## 11. `_is_german` heuristic

`media.py → _is_german(lang, title)` decides which audio track is the German dub.

- **Language tag** (`lang`) is matched **exactly** against `{"ger", "deu", "de",
"german", "deutsch"}`.
- **Title string** is split into whole words (`re.findall(r"[a-z]+", title.lower())`)
  and each token is checked for membership. This avoids false positives from
  English track titles like _"Audio Description"_ or _"Extended"_ that contain
  the substring `"de"`.

---

## 12. Torrent selection guards

`selector.py → _filter_by_query` rejects candidates with **extra leading content
words** beyond the query title (e.g. the query "Obsession" would match "Toxic
Obsession" without the guard). The set difference `(cand_words − query_words −
stop_words)` must be empty.

`prowlarr.py` stores `info_hash` from the Prowlarr API `infoHash` field.
`torrent/worker.py` uses it as the primary tracking key (`known_hash`), and the
fuzzy fallback explicitly excludes `before_hashes` to avoid locking onto a
leftover torrent from a previous run of the same title.

---

# Legacy: keller's Windows service and the mediaserver

Kept for reference: the Windows service is disabled since Sept 2026 and the mediaserver dark since Oct 2026. Current operation is in AGENTS.md (seireitei).

_Moved verbatim from AGENTS.md (Dec 2026); section numbers are the old ones._

#### Windows side (drives only, service disabled)


| Property            | Value                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| Host                | `192.168.178.27`                                                                                   |
| SSH                 | `ssh keller` (alias; lands in Windows PowerShell)                                                  |
| OS                  | Windows 11 native                                                                                  |
| Repo                | `C:\bankai`                                                                                        |
| venv                | `C:\bankai\.venv`                                                                                  |
| Config              | `C:\bankai\config.toml` (env: `BANKAI_CONFIG=C:\bankai\config.toml`)                               |
| Web service         | nssm `bankai-web` (Automatic / LocalSystem)                                                        |
| Web URL             | `http://192.168.178.27:9988`                                                                       |
| Logs                | `C:\bankai\logs\web.log`                                                                           |
| ffmpeg/ffprobe      | `C:\bankai\bin\`                                                                                   |
| mkvmerge            | `C:\Program Files\MKVToolNix\`                                                                     |
| Library (staging)   | `C:\bankai\library\`                                                                               |
| Approved media      | `G:\media\movies` / `G:\media\shows`                                                               |
| Pending jobs JSON   | `C:\Windows\System32\config\systemprofile\AppData\Local\bankai\web_pending.json`                   |
| Review state JSON   | same `AppData\Local\bankai\review.json`                                                            |
| Downloads (local)   | `C:\bankai\downloads\`                                                                             |
| path_map            | `/downloads` → `C:/bankai/downloads`                                                               |
| Selector config     | `preferred_resolutions=["1080p","2160p"]`, `min_seeders=15`, `min_size_gib=1.0`, `max_size_gib=25` |
| max_concurrent_jobs | `1` (string coerced to int by Pydantic)                                                            |

**CRITICAL — never restart the service while a job is running.** nssm's job
object kills all detached child processes → job fails with empty reason.

### mediaserver (Linux — qBittorrent + Prowlarr + extraction)

> **Dark since Oct 2026** (no answer to ARP on .29). Prowlarr runs on seireitei now (see above);
> `[prowlarr] url` is `http://127.0.0.1:9696`. qBittorrent sits inside gluetun and cannot reach
> Prowlarr's loopback links, so bankai fetches each `.torrent` itself (`torrent.worker.fetch_torrent`)
> and hands qBittorrent the magnet it redirects to or the file.
> The German stream extraction ran here over SSH (`scraper.remote_extract_ssh`) for its display; it is
> empty since, and seireitei extracts itself (Playwright + its own Xvfb). Every filmpalast job failed with
> "No route to host" until then. The pipeline's HQ torrents go into qBittorrent's `bankai-dub` category
> (`torrent.worker.CATEGORY`): under `bankai` the anime automation, while off, paused them as its backlog.

| Property        | Value                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Host            | `192.168.178.29`                                                                                                        |
| SSH             | `ssh malik@192.168.178.29` (`ssh mediaserver` alias NOT configured on dev box)                                          |
| OS              | Ubuntu/Debian                                                                                                           |
| Repo            | `/home/malik/bankai`                                                                                                    |
| venv            | `/home/malik/bankai/.venv`                                                                                              |
| Config          | `/home/malik/bankai/config.toml`                                                                                        |
| qBittorrent     | `http://localhost:8080` (admin/437581), category=`bankai`, saves to `/downloads/bankai` → `/mnt/media/downloads/bankai` |
| Prowlarr        | `http://localhost:9696`, api_key=`a9f6b9c1fb0949598060ea0724cd79d5`, 7 indexers                                         |
| Xvfb            | `:99`–`:102` (headful Playwright extraction)                                                                            |
| Downloads mount | `/mnt/media/downloads`                                                                                                  |

---

### PowerShell remote execution pitfalls

- **Never** use `&&` in ssh commands from local PowerShell — use `;` instead.
- `$_`, `$var` in double-quoted strings are interpolated by local PowerShell.
  Escape them with a backtick (`` `$var ``) or ship as base64.
- Multi-line `run_in_terminal` often doesn't show output — prefer
  `execution_subagent` for reliable output capture, or use single-line commands.

### ffprobe encoding on Windows

All `subprocess.run` calls that invoke `ffprobe`/`ffmpeg`/`mkvmerge` on Windows
**must** pass `encoding="utf-8", errors="replace"` — otherwise the default cp1252
codec silently corrupts non-ASCII output (e.g. subtitle titles with 0x8D bytes),
yielding empty `MediaInfo` with 0 audio tracks. This is already applied in
`media.py` and `remux.py`.

---

## 14. Common one-liners

```powershell
# Check keller health
ssh keller "(Invoke-WebRequest -UseBasicParsing http://localhost:9988/api/health).StatusCode"

# Tail keller web log
ssh keller "Get-Content C:\bankai\logs\web.log -Tail 80"

# List running ffmpeg processes on keller
ssh keller "(Get-Process ffmpeg -ErrorAction SilentlyContinue).Count"

# Fetch last 40 lines of a specific job log (replace JOB_ID)
# From dev box PowerShell:
$log = (Invoke-RestMethod 'http://192.168.178.27:9988/api/jobs/JOB_ID/log').log
($log -split "`n" | Select-Object -Last 40) -join "`n"

# Kill all stuck ffmpeg on keller (use only when no job is running)
ssh keller "Get-Process ffmpeg -ErrorAction SilentlyContinue | Stop-Process -Force"

# Rebuild frontend only
cd src/bankai/web/frontend; npm run build

# Reset keller to latest without restarting the service (read-only sync)
ssh keller "cd C:\bankai; git fetch --all; git reset --hard origin/main"
```

---


## Deploying from the dev box (Windows, over ssh)

From a Windows machine rather than on seireitei itself. The test target and the mediaserver step are out of date: the suite is ~1,640 tests, and the mediaserver is dark.


```powershell
# 1. Build frontend (run from repo root on dev box)
cd src/bankai/web/frontend
npm run build

# 2. Run tests
cd d:\projects\mov_scraper
poetry run pytest -q          # must be 107 passed, 0 failed

# 3. Commit
git add -A
git commit -m "…"
git push origin main

# 4. Deploy to keller (now WSL under systemd, not the Windows service)
ssh keller "wsl -d seireitei -- git -C /home/malik/projects/bankai pull --ff-only"
ssh keller "wsl -d seireitei -u root -- systemctl restart bankai-web bankai-automation"
ssh keller "wsl -d seireitei -- curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3003/api/health"
# Expected output: 200

# Quoting: nesting ssh -> PowerShell -> wsl -> bash strips $variables and eats
# & and quotes. For anything non-trivial, base64 the script and decode it on
# the far side -- several silent failures came from exactly that.

# 5. Sync mediaserver (when pipeline/scraper/torrent code changed)
ssh malik@192.168.178.29 "cd /home/malik/bankai && git fetch --all && git reset --hard origin/main && git rev-parse --short HEAD"
```

**The web service on keller must always respond 200 after deploy.** If it does
not, check `C:\bankai\logs\web.log` via:

```powershell
ssh keller "Get-Content C:\bankai\logs\web.log -Tail 50"
```

---

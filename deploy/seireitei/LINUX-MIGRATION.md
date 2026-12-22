# keller: Windows + WSL → Ubuntu Server (plan, Dec 2026)

Ubuntu Server 24.04 LTS straight onto the NVMe. seireitei's contents come along, the hard drives stay NTFS
for now (ext4 + SnapRAID once a new big drive is bought). Nothing here is done yet.

## What runs today and where it goes

| Today | Where | On Linux |
| --- | --- | --- |
| bankai-web, -automation, -library-worker, senkaimon, the `*-preview` dev servers, Claude sessions | seireitei (systemd) | the same units, from the restored `/home` |
| gluetun (VPN) + qBittorrent, Prowlarr + FlareSolverr | seireitei (Docker) | the same compose files (`deploy/seireitei/vpn`, `prowlarr`) |
| Tailscale | **both** Windows and seireitei | seireitei's only; the Windows node "keller" goes away |
| Jellyfin (+ Shokofin plugin) | Windows service, data in `C:\ProgramData\Jellyfin\Server` (~107 GB) | Jellyfin from its apt repo; data copied, paths rewritten (below); metadata and cache on F: |
| OpenPanel server (`C:\openpanel\server`, Rust, port 3001) | Windows service (nssm) | built again with cargo, a systemd unit |
| cloudflared tunnel | Windows service | the cloudflared package, the **same tunnel token** |
| zon-watch (Jellyfin watchdog → Discord, every 10 min) | Windows scheduled task | a systemd timer; the webhook from `C:\ProgramData\zon-watch\webhook.txt` |
| "Seireitei WSL Server" task, `.wslconfig`, swap.vhdx | Windows | gone: plain systemd boot, swap file on F: |
| portproxy rules 8080/9696/8989/7878/81 → 192.168.178.29 | Windows | **dropped**: they point at the dark mediaserver |
| portproxy 6515 → WSL | Windows | not needed (find out what 6515 is first) |
| Steam, CurseForge (F:), GameInput, Xbox, Logitech | Windows | not taken over |

Drives: C: SanDisk Extreme Pro 500 GB NVMe (system) · F: Samsung 860 EVO 500 GB SATA SSD ·
G: ST12000VN0008 12 TB · E: ST4000DM004 4 TB · D: **ST2000DM001** 2 TB (a model with a poor failure record:
check its SMART readings before trusting it with anything).

## Decisions before the day

1. F: holds `SteamLibrary` and `curseforge`. Without games on this PC they can go, and F: becomes Linux's
   fast data disk (Jellyfin metadata and transcodes, swap, later the SSD cache in front of the pool).
2. Shoko: `deploy/seireitei/shoko/compose.yaml` exists but isn't running, while Jellyfin has the Shokofin
   plugin. In use or not?
3. What listens on 6515 (forwarded into WSL)?
4. A small UPS: NTFS on Linux after a power cut may mount read-only until checked.

## The day

### 0. A week before
- `sudo smartctl -a` on every drive (or CrystalDiskInfo on Windows).
- Dry-run the Jellyfin path rewrite on a **copy** of its database (step 4), so the day holds no surprises.
- A USB stick with Ubuntu Server 24.04, one with Clonezilla, and keep a Windows install stick in a drawer
  (`chkdsk` after a power cut: Repair → Command Prompt → `chkdsk G: /f`).

### 1. Save everything off C: (Windows still running)
- Stop the encode lane first (Dashboard idle), then in an elevated PowerShell:
  - `wsl --shutdown`; `wsl --export seireitei G:\migration\seireitei.tar` (~160 GB, an hour or two)
  - stop JellyfinServer; `robocopy C:\ProgramData\Jellyfin\Server G:\migration\jellyfin /E /COPY:DAT /R:1 /W:1`
  - `robocopy C:\openpanel G:\migration\openpanel /E /XD target`
  - `C:\ProgramData\zon-watch`, `C:\Users\admin\.wslconfig`, `G:\wsl\*.ps1` → `G:\migration\windows`
  - anything else of yours on C: (Desktop, Documents, Downloads) → `G:\migration\home`
  - write down the cloudflared tunnel token (Cloudflare dashboard → Zero Trust → Tunnels) and the Tailscale
    admin login.

### 2. Image the whole NVMe (the way back)
- Boot Clonezilla → device-image → save the NVMe to `G:\migration\image` (C: has ~380 GB used; 1–2 h).
- Restoring this image gives back the exact Windows of today.

### 3. Install Ubuntu Server 24.04
- Boot the Ubuntu stick, install to the NVMe (whole disk), user `malik`, OpenSSH on.
- `sudo apt install ntfs-3g smartmontools nvidia-driver-570 docker.io docker-compose-v2 git build-essential`
  (the driver version: `ubuntu-drivers devices` says which).
- Mount the drives by UUID at the paths bankai already uses, so its config stays as it is —
  `/etc/fstab`, one line per drive (`sudo blkid` for the UUIDs):
  ```
  UUID=<G> /mnt/g ntfs3 uid=1000,gid=1000,umask=022,windows_names,nofail 0 0
  UUID=<E> /mnt/e ntfs3 uid=1000,gid=1000,umask=022,windows_names,nofail 0 0
  UUID=<D> /mnt/d ntfs3 uid=1000,gid=1000,umask=022,windows_names,nofail 0 0
  UUID=<F> /mnt/f ntfs3 uid=1000,gid=1000,umask=022,windows_names,nofail 0 0
  ```
  (`nofail`: a dirty disk no longer stops the boot; F: is reformatted ext4 later if decision 1 frees it.)

### 4. Restore and start
- Restore `/home/malik` from `seireitei.tar` (`tar -xpf … home/malik`), then
  `sudo deploy/seireitei/setup.sh` (systemd units, Docker, the compose stacks).
- Tailscale: `curl -fsSL https://tailscale.com/install.sh | sh`, `sudo tailscale up --hostname seireitei`
  (remove the old WSL node and the Windows "keller" node in the admin console first).
- Jellyfin: install from its apt repo, stop it, copy `G:\migration\jellyfin` into `/var/lib/jellyfin`, then
  rewrite the paths inside its databases (`C:\ProgramData\Jellyfin\Server` → `/var/lib/jellyfin`,
  `G:\media` → `/mnt/g/media`, `\` → `/`) with the script tried in step 0. Watch history stays with the items.
  Hardware transcoding: Dashboard → Playback → NVENC.
- OpenPanel: `cargo build --release` in its server folder, a systemd unit for port 3001.
- cloudflared: `sudo cloudflared service install <token>`.
- zon-watch: the same checks as a small script + systemd timer, posting to the same webhook.
- Check: `curl 127.0.0.1:3003/api/health`, Jellyfin plays a film, qBittorrent downloads through the VPN,
  the tunnel answers from outside, Claude sessions come back.

### Later (with a new 18–20 TB drive)
ext4 drive by drive (copy G: to the new drive, check, format G:, move E: and D: onto it, format them),
mergerfs to pool them into one `/srv/media`, SnapRAID for parity, `hd-idle` to let idle drives sleep.

## What changes for bankai
- `/mnt/g` etc. stay the same paths: no config change. The 9p bridge is gone (88.9 MB/s → the drives' own
  speed), so a stat on G: no longer takes minutes while qBittorrent writes.
- All 32 GB of RAM (no 22 GB cap), no ext4.vhdx growing on C:, no swap.vhdx left behind.
- `docs/agents/legacy-windows.md` and AGENTS.md §3 need rewriting afterwards (no WSL, no Windows interop).

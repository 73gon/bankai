"""Configuration loader.

Sources, in order of precedence (highest wins):
1. CLI flags (handled by Typer; passed in as overrides)
2. Environment variables prefixed ``BANKAI_`` with ``__`` as nesting separator
3. ``config.toml`` in the working directory (or path given via ``BANKAI_CONFIG``)
4. Built-in defaults

Use :func:`get_settings` for a memoized singleton, or :func:`load_settings` to
read fresh from disk (e.g. in tests).
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, HttpUrl, model_validator
from pydantic_settings import (
    BaseSettings,
    PydanticBaseSettingsSource,
    SettingsConfigDict,
    TomlConfigSettingsSource,
)


class OutputSettings(BaseModel):
    directory: Path = Path("/library")
    # Default layout (Plex/Jellyfin compatible):
    #   <directory>/Movies/<movie_folder_template>/<filename_template>
    #   <directory>/Shows/<show name>/<season_folder_template>/<series_filename_template>
    filename_template: str = "{title} ({year}).mkv"
    series_filename_template: str = "{title} - S{season:02d}E{episode:02d}.mkv"
    movie_folder_template: str = "{title} ({year})"
    season_folder_template: str = "Season {season:02d}"
    # When true, the pipeline skips work that would overwrite an
    # existing target file and posts a Discord notice (if configured).
    skip_existing: bool = True


class AudioSettings(BaseModel):
    codec: Literal["copy", "eac3", "ac3"] = "copy"
    language_tag: str = "ger"
    track_name: str = "German (Web-DL)"
    default_track: bool = True


class SyncSettings(BaseModel):
    mode: Literal["auto", "manual", "skip"] = "auto"
    threshold_seconds: float = 0.5
    alass_binary: str = "alass"
    # Visual frame-matching alignment: sample frames from the HQ video and
    # locate them in the German source to measure the true start offset
    # (and any speed drift) instead of guessing from durations alone.
    visual: bool = True
    # Cap the throwaway German match video's height; it only feeds tiny
    # perceptual-hash thumbnails, so low resolution is plenty and saves
    # bandwidth. 0 disables the cap.
    visual_max_height: int = 480
    # Minimum alignment confidence [0, 1] to auto-apply the detected offset
    # without flagging the title for manual review in the web UI.
    visual_min_confidence: float = 0.6
    # How many frames to sample across the runtime for matching.
    visual_sample_count: int = 9
    # Only auto-correct speed drift (atempo re-encode) when the detected
    # ratio matches a known PAL/NDF ratio at high confidence; otherwise the
    # drift is only reported and the constant offset is applied.
    visual_apply_drift: bool = False


class ScraperSettings(BaseModel):
    backend: Literal["ytdlp", "playwright", "auto"] = "auto"
    user_agent: str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36"
    request_timeout_seconds: float = 30.0
    # When true, the CLI prompts you to pick from search results before
    # running the pipeline. When false, it auto-picks the top match.
    interactive_pick: bool = False
    # Delegate the German-audio extraction to a remote host over SSH. Needed
    # when the local host can't run a real browser (e.g. a headless Windows
    # service): voe-style hosters require a display. The remote host runs
    # ``bankai extract`` (it starts its own Xvfb) and writes the audio into a
    # directory the local host can read back (e.g. an SMB share).
    remote_extract_ssh: str = ""  # e.g. "malik@192.168.178.29"
    remote_extract_cmd: str = ""  # remote invocation prefix, e.g. "cd /home/malik/bankai && .venv/bin/bankai"
    remote_extract_dir: str = ""  # remote output dir, e.g. "/mnt/media/downloads/bankai/extract"
    remote_extract_local: str = ""  # local path mapping to remote_extract_dir, e.g. "//192.168.178.29/downloads/bankai/extract"


class MetadataSettings(BaseModel):
    # TMDB's v3 API key or v4 read access token: Movies & Shows titles, German
    # names and episode lists, the anime library's artwork, genres. (TheTVDB's
    # keys, until Oct 2026, are ignored where an old config still has them.)
    tmdb_api_key: str = ""
    # Which title the poster and thumb of a film or show in the German libraries carry
    # (web.artwork_pick): "auto" is English unless the German title differs, then German;
    # "de" or "en" always that one. The English libraries always take English.
    artwork_title_language: Literal["auto", "de", "en"] = "auto"


class TransferSettings(BaseModel):
    root: Path = Path("/mnt/media12")
    movies_dir: Path = Path("/mnt/media12/movies")
    shows_dir: Path = Path("/mnt/media12/shows")
    anime_shows_dir: Path = Path("/mnt/media12/shows_anime")
    rsync_binary: str = "rsync"


class AnimeAutomationSettings(BaseModel):
    """Safety and scheduling policy for autonomous Erai-raws ingestion."""

    enabled: bool = False
    rss_url: str = "https://nyaa.si/?page=rss&u=Erai-raws&c=1_2"
    poll_interval_seconds: int = Field(default=900, ge=60)
    settle_minutes: int = Field(default=30, ge=0)
    min_free_space_gib: float = Field(default=100.0, ge=0)
    # Downloads asked for by hand (HEVC upgrades, replacements) run while
    # their remaining bytes leave this much free; on a tighter disk they go
    # one at a time.
    hand_download_min_free_gib: float = Field(default=10.0, ge=0)
    max_enqueues_per_cycle: int = Field(default=500, ge=1, le=10000)
    # Downloading is qBittorrent's job and costs bankai nothing, so it is not
    # capped here. Publishing is different: both ends of a transfer live on the
    # same spinning library disk, and concurrent large copies there lose far
    # more to seeking than they gain in parallelism.
    max_concurrent_transfers: int = Field(default=2, ge=1, le=16)
    # Anime jobs asked for by hand (the drawer, "Download all", "Upgrade all") running at once,
    # each following its torrent and then publishing; the rest wait in the queue. Every job is
    # a pair of processes (~65 MB): 76 at once from one "Download all" took 4.9 GB (Oct 2026).
    # qBittorrent downloads about this many at a time anyway.
    max_concurrent_downloads: int = Field(default=10, ge=1, le=64)
    # Replacing a queued AVC release with its HEVC encode can cost a Nyaa
    # detail fetch each, so the backlog is converted steadily rather than
    # in one burst.
    max_hevc_upgrades_per_cycle: int = Field(default=25, ge=0, le=500)
    backfill_enabled: bool = True
    backfill_request_delay_seconds: float = Field(default=2.0, ge=1.0)
    # The token in the user's own erai-raws.info feed links (`?token=...`). With it,
    # bankai reads Erai-raws' subtitle list for each release from its RSS feeds.
    erai_feed_token: str = ""
    # The user's erai-raws.info member login. Erai-raws often uploads an
    # episode's German subtitles later, separately, into a members-only
    # directory; with the login bankai fetches them. Off while either is empty.
    erai_username: str = ""
    erai_password: str = ""
    # The user's animez.to login (the AvistaZ network's anime tracker, ex-AnimeTorrents): its
    # name, password and PID (the passkey on the site's profile page). Search's AnimeZ source;
    # off while any is empty. Private: its torrents seed their H&R time (torrent.seeding).
    animez_username: str = ""
    animez_password: str = ""
    animez_pid: str = ""
    # When an episode's HEVC encode has no German subtitles but Erai-raws lists
    # them for another encode of it (AVC), take that one: German is required,
    # HEVC only preferred.
    german_avc_fallback: bool = True
    # A newly aired episode of a show being followed (its episode before on disk), aired in the
    # last two weeks: queued as soon as the missing-episode search finds a release with German,
    # not left as "1 available" for a click (web.anime_missing). Older missing episodes still wait.
    auto_download_new: bool = True
    # Episode pictures (see web.anime_thumbs), taken from each episode's own
    # video beside it as <episode>-thumb.jpg. Where in the episode: a share of
    # its length, or a fixed time into it (an episode shorter than that is
    # taken at the share instead). Changing either takes every picture again.
    thumbs_enabled: bool = True
    thumb_mode: Literal["percent", "time"] = "percent"
    thumb_percent: float = Field(default=50.0, ge=1.0, le=99.0)
    thumb_time_seconds: int = Field(default=600, ge=0, le=6 * 3600)
    thumb_width: int = Field(default=960, ge=320, le=3840)
    # Show artwork from TMDB beside AniList's poster and banner: backdrops,
    # logos, landscape thumbs and season posters, Specials included. Needs
    # metadata.tmdb_api_key.
    artwork_tmdb: bool = True
    # Release groups worth knowing, offered by Discover's publisher filter (Settings -> Publishers).
    # Matched without spaces or punctuation: "PHT Mini" finds "[PHTMini]".
    publishers: list[str] = Field(default_factory=lambda: ["Ironclad", "PHT Mini", "Erai-raws"])
    # Languages Discover's nekobt.to filters offer for subtitles and audio, as nekobt writes them
    # (de, en, ja, pt-br, es-419); Settings -> nekobt languages.
    nekobt_languages: list[str] = Field(default_factory=lambda: ["de", "en", "ja"])


    @model_validator(mode="after")
    def validate_rss_source(self) -> AnimeAutomationSettings:
        from urllib.parse import parse_qs, urlparse

        parsed = urlparse(self.rss_url)
        query = parse_qs(parsed.query)
        if (
            parsed.scheme != "https" or parsed.hostname != "nyaa.si"
            or parsed.username or parsed.password or parsed.port not in (None, 443)
            or parsed.path not in ("", "/") or parsed.fragment
            or query.get("page") != ["rss"]
            or query.get("u") != ["Erai-raws"]
            or query.get("c", ["1_2"]) != ["1_2"]
        ):
            raise ValueError("Use the HTTPS Nyaa RSS feed for Erai-raws in category 1_2")
        return self


class MangaSettings(BaseModel):
    """Manga and light novels (see web.manga_releases): found on nyaa, matched to
    AniList, downloaded once approved (by hand, or by auto_review), filed for OpenPanel."""

    # Looking for releases at all.
    enabled: bool = True
    # The review resolved without a click where the plan decides (web.manga_releases.auto_review):
    # the plan downloaded, releases that bring nothing set aside, one with a name that says
    # nothing tried at a time. Guessed matches always wait for the user. Off: all of it by hand.
    auto_review: bool = True
    # Where they are filed: a folder per series, "Vol 01.cbz" inside.
    library_dir: Path = Path("/mnt/d/books/manga")
    novels_dir: Path = Path("/mnt/d/books/light_novels")
    # Light novels looked for at all.
    novels: bool = True
    # The newest English literature uploads are read this often...
    poll_interval_seconds: int = Field(default=900, ge=300)
    # ...and each followed series searched for every this many days, a few a pass.
    search_interval_days: float = Field(default=7.0, ge=1.0)
    searches_per_pass: int = Field(default=6, ge=0, le=50)
    request_delay_seconds: float = Field(default=5.0, ge=2.0)
    # A category of their own, so the anime automation never touches them;
    # saved under qbittorrent.save_path/manga.
    qbittorrent_category: str = "bankai-manga"
    min_free_space_gib: float = Field(default=5.0, ge=0)
    # OpenPanel, the reader: told to scan after each download (it scans only at
    # startup otherwise). An admin's login; off while the URL is empty.
    openpanel_url: str = ""
    openpanel_username: str = ""
    openpanel_password: str = ""


class AvistazSettings(BaseModel):
    """The user's avistaz.to login (Asian films and shows, some with German audio): name,
    password and PID (the passkey on the site's profile page). Movies & Shows' Torrents page
    and its German review search it; off while any is empty. Private, like AnimeZ."""

    username: str = ""
    password: str = ""
    pid: str = ""


class CinemazSettings(AvistazSettings):
    """The user's cinemaz.to login: the same network's site for films and shows from outside Asia.
    Searched where AvistaZ is; an account, and a PID, of its own."""


class QueueSettings(BaseModel):
    search_workers: int = 2
    extract_workers: int = 3
    torrent_workers: int = 5
    sync_workers: int = 2
    remux_workers: int = 1


class PathsSettings(BaseModel):
    state_db: Path = Path("/config/bankai.sqlite3")
    work_dir: Path = Path("/work")
    downloads_dir: Path = Path("/downloads")
    # When true, the pipeline deletes intermediate artifacts (extracted
    # dub audio, synced audio, work-dir job folder) AND removes the
    # source torrent + downloaded video from qBittorrent once the final
    # MKV has been written. Set to false to keep everything for debug.
    cleanup_after_success: bool = True


class ProwlarrSettings(BaseModel):
    url: str = "http://prowlarr:9696"
    api_key: str = ""
    indexer_ids: list[int] = Field(default_factory=list)


class QBittorrentSettings(BaseModel):
    url: str = "http://qbittorrent:8080"
    username: str = "admin"
    password: str = "adminadmin"
    category: str = "bankai"
    poll_interval_seconds: float = 3.0
    # Map qBittorrent-reported (container) paths to local host paths.
    # Example: {"/downloads": "/mnt/media/downloads"}
    path_map: dict[str, str] = Field(default_factory=dict)
    # Optional explicit save_path passed to qBittorrent on add (container path).
    save_path: str | None = None


class SelectorSettings(BaseModel):
    preferred_resolutions: list[str] = Field(default_factory=lambda: ["2160p", "1080p"])
    preferred_codecs: list[str] = Field(default_factory=lambda: ["x265", "h265", "x264", "h264"])
    preferred_sources: list[str] = Field(default_factory=lambda: ["BluRay", "WEB-DL", "WEBRip"])
    preferred_groups: list[str] = Field(default_factory=list)
    # Audio-language tokens to prefer in release titles (case-insensitive
    # substring match against the title). Releases lacking any of these
    # tokens may still be picked, but matching ones get a bonus. Use an
    # empty list to disable the bonus entirely.
    preferred_audio_languages: list[str] = Field(default_factory=lambda: ["english"])
    # Before the German track is taken from a stream and synced, look for a torrent that carries
    # German audio itself ("German DL"): taken as it is, nothing to sync (processor.pipeline).
    german_release_first: bool = True
    min_seeders: int = Field(default=1, ge=0)
    max_size_gib: float = Field(default=80.0, gt=0)
    min_size_gib: float = Field(default=0.5, ge=0)

    @model_validator(mode="after")
    def validate_size_bounds(self) -> SelectorSettings:
        if self.min_size_gib > self.max_size_gib:
            raise ValueError("minimum torrent size cannot exceed the maximum")
        return self


class NotificationsSettings(BaseModel):
    webhook_url: HttpUrl | None = None
    on_success: bool = True
    on_failure: bool = True


class VpnSettings(BaseModel):
    """Where to ask whether downloads are going through the VPN.

    Set ``control_url`` to gluetun's control server when qBittorrent runs
    behind it. Left empty, bankai falls back to asking NordVPN on the laptop
    over SSH, which is how the Windows deployment worked.
    """

    control_url: str = ""
    # gluetun's control server stops answering anonymously after v3.40, and
    # the image tag follows releases, so the key is set up before it is needed.
    api_key: str = ""
    # qBittorrent's container, sharing gluetun's network: swarms are asked from inside it (torrent/swarm.py).
    container: str = "qbittorrent"


class ZontvSettings(BaseModel):
    """The household's ZonTV, asked who is watching (``web/players.py``). ``program_key`` is ZonTV's
    ``ZONTV_PROGRAM_KEY``, which opens that one address."""

    url: str = ""
    program_key: str = Field(default="", repr=False)


class JellyfinSettings(BaseModel):
    """The Jellyfin server showing the anime library, told what bankai changes in it.

    Jellyfin notices new and removed videos itself, but never reads a changed
    NFO file or a new episode picture again. With ``url`` and ``api_key`` set,
    bankai asks it to refresh the episodes it changed. ``library`` names the
    anime library; left empty, it is the one whose folder is the anime root's.
    """

    url: str = ""
    api_key: str = ""
    library: str = ""


class WebSettings(BaseModel):
    """Settings for the bankai web UI / HTTP API server."""

    host: str = "0.0.0.0"
    port: int = 9988
    # Maximum number of pipeline jobs allowed to run concurrently when
    # launched from the web UI. Extra requests queue and start as slots
    # free up.
    max_concurrent_jobs: int = 2
    # Films and shows downloaded as they are (Torrents, Review, Archive) at one time; the rest wait
    # in the queue. One nobody sends anything to does not count: it would hold the others up for good.
    max_direct_downloads: int = 5
    # When true, files the browser cannot play natively (e.g. 4K HEVC)
    # are transcoded on the fly with ffmpeg for the in-browser preview.
    transcode_fallback: bool = True
    # Directories on the media server scanned by the "Server" page. Show
    # transfers also reuse an existing matching series folder in these roots.
    server_movie_dirs: list[Path] = Field(default_factory=lambda: [Path("/mnt/media12/movies"), Path("/mnt/remote_media/movies")])
    server_show_dirs: list[Path] = Field(default_factory=lambda: [Path("/mnt/media12/shows"), Path("/mnt/remote_media/shows")])
    # Anime roots are listed separately so the Movies & Shows library can scan
    # its own two lists while the server library scans all three.
    server_anime_dirs: list[Path] = Field(default_factory=lambda: [Path("/mnt/media12/shows_anime")])
    # Seconds to cache TMDB discover/trending responses and ffprobe data.
    cache_ttl_seconds: int = 900


class Settings(BaseSettings):
    """Top-level settings, populated from TOML + env vars."""

    model_config = SettingsConfigDict(
        env_prefix="BANKAI_",
        env_nested_delimiter="__",
        extra="ignore",
        toml_file=None,  # set per-instance via classmethod below
    )

    output: OutputSettings = Field(default_factory=OutputSettings)
    audio: AudioSettings = Field(default_factory=AudioSettings)
    sync: SyncSettings = Field(default_factory=SyncSettings)
    scraper: ScraperSettings = Field(default_factory=ScraperSettings)
    queue: QueueSettings = Field(default_factory=QueueSettings)
    metadata: MetadataSettings = Field(default_factory=MetadataSettings)
    transfer: TransferSettings = Field(default_factory=TransferSettings)
    anime: AnimeAutomationSettings = Field(default_factory=AnimeAutomationSettings)
    manga: MangaSettings = Field(default_factory=MangaSettings)
    avistaz: AvistazSettings = Field(default_factory=AvistazSettings)
    cinemaz: CinemazSettings = Field(default_factory=CinemazSettings)
    paths: PathsSettings = Field(default_factory=PathsSettings)
    prowlarr: ProwlarrSettings = Field(default_factory=ProwlarrSettings)
    qbittorrent: QBittorrentSettings = Field(default_factory=QBittorrentSettings)
    selector: SelectorSettings = Field(default_factory=SelectorSettings)
    notifications: NotificationsSettings = Field(default_factory=NotificationsSettings)
    web: WebSettings = Field(default_factory=WebSettings)
    vpn: VpnSettings = Field(default_factory=VpnSettings)
    zontv: ZontvSettings = Field(default_factory=ZontvSettings)
    jellyfin: JellyfinSettings = Field(default_factory=JellyfinSettings)

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: PydanticBaseSettingsSource,
        env_settings: PydanticBaseSettingsSource,
        dotenv_settings: PydanticBaseSettingsSource,
        file_secret_settings: PydanticBaseSettingsSource,
    ) -> tuple[PydanticBaseSettingsSource, ...]:
        # Precedence (highest first): init kwargs > env > TOML file > defaults.
        toml_path = cls.model_config.get("toml_file")
        sources: list[PydanticBaseSettingsSource] = [init_settings, env_settings]
        if toml_path:
            sources.append(TomlConfigSettingsSource(settings_cls))
        sources.append(file_secret_settings)
        return tuple(sources)


def _config_path() -> Path | None:
    explicit = os.environ.get("BANKAI_CONFIG")
    if explicit:
        return Path(explicit)
    user = user_config_path()
    if user.exists():
        return user
    candidate = Path.cwd() / "config.toml"
    return candidate if candidate.exists() else None


def active_config_path() -> Path:
    """The config file in effect, which is the one every change must go to.

    Writes used to go to the user config path unconditionally. Where the
    settings actually came from ``config.toml`` in the working directory --
    the seireitei deployment -- the first save created a user config holding
    only that one key, and since the user config wins when it exists, the next
    start would have lost every other setting.
    """
    return _config_path() or user_config_path()


def user_config_path() -> Path:
    """Default user config location: ``$XDG_CONFIG_HOME/bankai/config.toml``."""
    explicit = os.environ.get("BANKAI_CONFIG")
    if explicit:
        return Path(explicit)
    base = os.environ.get("XDG_CONFIG_HOME")
    if base:
        return Path(base) / "bankai" / "config.toml"
    return Path.home() / ".config" / "bankai" / "config.toml"


def load_settings(config_path: Path | None = None) -> Settings:
    """Read settings fresh from disk + environment. Not memoized."""
    path = config_path or _config_path()
    # Mutate class-level config so the customised source picks up the path.
    Settings.model_config["toml_file"] = str(path) if path else None
    return Settings()


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Memoized settings singleton for normal application use."""
    return load_settings()


def reset_settings_cache() -> None:
    """Clear the memoized singleton (useful in tests)."""
    get_settings.cache_clear()

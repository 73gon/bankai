// Thin typed API client for the bankai backend.

export interface UpdateStatus {
  phase: 'idle' | 'waiting' | 'applying' | 'restarting' | 'done' | 'failed';
  available: boolean;
  supported: boolean;
  checking: boolean;
  current_commit: string | null;
  latest_commit: string | null;
  commits_behind: number;
  checked_at: number | null;
  active_jobs: number;
  detail: string | null;
  error: string | null;
  unavailable_reason: string | null;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (typeof body.detail === 'string') detail = body.detail;
      else if (Array.isArray(body.detail)) detail = body.detail.map((d: any) => d.msg).join(', ');
    } catch {
      /* ignore */
    }
    throw new Error(detail);
  }
  if (res.status === 204) return undefined as T;
  if ((options?.method ?? 'GET').toUpperCase() !== 'GET') return res.json() as Promise<T>;
  // The same answer as last time is the same object: a page refreshing or polling
  // then sets state it already has, and React leaves the page as it is instead of
  // laying out hundreds of rows again for nothing.
  const text = await res.text();
  const last = lastAnswers.get(path);
  if (last && last.text === text) return last.value as T;
  const value = JSON.parse(text) as T;
  lastAnswers.set(path, { text, value });
  return value;
}

// Each GET's last answer, as text and as the object it became.
const lastAnswers = new Map<string, { text: string; value: unknown }>();

// ---- Remembered answers -------------------------------------------------
// The last answer to each page's main request, so coming back to a tab shows
// it at once while a fresh one loads behind it. Held in memory for tab
// switches and, where it fits, in localStorage so a reload starts from it too.
const REMEMBER_PREFIX = 'bankai:answer:';
// localStorage holds about five million characters per site; no one answer
// may take a third of that.
const REMEMBER_MAX_CHARS = 1_500_000;
const remembered = new Map<string, unknown>();

function remember(path: string, value: unknown): void {
  // The same answer again (request() hands back the same object): already kept,
  // and writing a large one to localStorage again cost a tenth of a second a time.
  if (remembered.get(path) === value) return;
  remembered.set(path, value);
  try {
    const text = JSON.stringify(value);
    if (text.length <= REMEMBER_MAX_CHARS) localStorage.setItem(REMEMBER_PREFIX + path, text);
    else localStorage.removeItem(REMEMBER_PREFIX + path);
  } catch {
    /* storage full or unavailable: memory alone still serves tab switches */
  }
}

/** The last answer to a GET of ``path``, if this browser has one. */
export function recall<T>(path: string): T | undefined {
  if (remembered.has(path)) return remembered.get(path) as T;
  try {
    const text = localStorage.getItem(REMEMBER_PREFIX + path);
    if (text) {
      const value = JSON.parse(text) as T;
      remembered.set(path, value);
      return value;
    }
  } catch {
    /* unreadable: as if never stored */
  }
  return undefined;
}

/** The requests whose answers pages start from; see ``recall``. */
export const pagePaths = {
  dashboard: '/api/dashboard',
  qbittorrent: '/api/qbittorrent/torrents',
  animeReview: '/api/anime/review',
  animeBlacklist: '/api/anime/blacklist',
  animeLibrary: '/api/anime/library',
  animeAutomation: '/api/anime/automation',
  sidebarCounts: '/api/sidebar/counts',
  titles: '/api/titles',
  masLibrary: '/api/mas/library?include_episodes=true&rescan=false',
  mangaReview: '/api/manga/review',
  mangaLibrary: '/api/manga/library',
  titleArt: '/api/title-art',
} as const;

export function animeQueuePath(page = 0, pageSize = 100, includeDone = false, filters: AnimeQueueFilters = {}): string {
  const params = new URLSearchParams({
    page: String(page),
    page_size: String(pageSize),
    include_done: String(includeDone),
  });
  if (filters.q?.trim()) params.set('q', filters.q.trim());
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  if (filters.sort) {
    params.set('sort', filters.sort);
    params.set('direction', filters.dir ?? 'desc');
  }
  return `/api/anime/queue?${params}`;
}

async function remembering<T>(path: string): Promise<T> {
  const value = await request<T>(path);
  remember(path, value);
  return value;
}

// ---- Erai-raws ----------------------------------------------------------

export interface EraiRelease {
  info_hash: string;
  name: string;
  /** The torrent's magnet link (its hash and Nyaa's trackers). */
  magnet?: string;
  title: string;
  /** Erai's subtitle codes, the flags it shows: "us", "de", ... */
  subs: string[];
  german: boolean;
  resolution: string;
  size: string;
  category: string;
  published: number;
  page: string;
  /** bankai's status for the torrent, when it has one. */
  status: string | null;
  reason: string | null;
  /** The AniList episodes it covers: [n, n] for one episode, a batch's first and last. */
  episodes: [number, number] | null;
  /** From the name: Erai marks HEVC, and a release without the mark is AVC. */
  codec: 'hevc' | 'avc';
}

/** What taking an Erai-raws release for a review card would change. */
export interface ReplacementPlan {
  info_hash: string;
  name: string;
  batch: boolean;
  first: number;
  last: number;
  german: boolean;
  anilist_id: number;
  anilist_title: string;
  anilist_year: number | null;
  /** Picked in the dialog, not told from the name. */
  chosen: boolean;
  held_count: number;
  file_count: number;
  german_dubs_kept: number[];
  /** Library files it would replace that can be watched in German, while it lists no German. */
  replaces_german: number;
  /** The library files it replaces, and its magnet: for the matching table. */
  paths: string[];
  magnet: string;
}

export interface EraiPage {
  /** The show's page on the site when it has one but lists no release there. */
  empty_show?: string | null;
  configured: boolean;
  known: number;
  newest: number | null;
  complete: boolean;
  updated_at: number | null;
  /** Why the last read of the feeds failed, if it did. */
  error?: string | null;
  total: number;
  page: number;
  page_size: number;
  languages: Record<string, string>;
  items: EraiRelease[];
}

export type EraiResolution = '1080p' | '720p' | 'SD' | 'all';

export type EraiCodec = 'all' | 'hevc' | 'avc';

/** What Erai's category says a release is: an airing single, an encode, a batch, a movie or special. */
export type EraiKind = 'all' | 'airing' | 'encoded' | 'batch' | 'special';

export function eraiPath(
  page = 0,
  q = '',
  german: 'all' | 'yes' | 'no' = 'all',
  res: EraiResolution = '1080p',
  codec: EraiCodec = 'all',
  kind: EraiKind = 'all',
): string {
  const params = new URLSearchParams({ page: String(page), german, res, codec });
  if (kind !== 'all') params.set('kind', kind);
  if (q.trim()) params.set('q', q.trim());
  return `/api/anime/erai?${params}`;
}

// ---- Disk usage -------------------------------------------------------------

/** One part of an area: a kind of file, or one of bankai's own folders. */
export interface StoragePart {
  label: string;
  bytes: number;
  files: number;
}

/** A folder bankai knows of: a library, staging, the downloads, bankai's data. */
export interface StorageArea {
  key: string;
  label: string;
  path: string;
  /** The mount it is on; matches a volume's ``path``. */
  volume: string;
  bytes: number;
  files: number;
  /** Bytes of files counted in another area already: hard links, no space of their own. */
  shared_bytes: number;
  parts: StoragePart[];
  /** The downloads only: qBittorrent's torrents by how far they got. */
  /** ``bytes`` is what their files take on disk; ``downloaded`` what has arrived of them. */
  torrents?: { count: number; groups: Array<{ label: string; bytes: number; torrents: number; downloaded?: number }> } | null;
}

export interface StorageVolume {
  path: string;
  total: number;
  used: number;
  free: number;
  /** Used, but by nothing bankai knows of. */
  other: number;
}

export interface StorageUsage {
  scanned_at: number | null;
  duration_seconds?: number;
  scanning: boolean;
  volumes: StorageVolume[];
  areas: StorageArea[];
}

// ---- Dashboard ----------------------------------------------------------

/** A library title's pictures and ids (web/title_art.py), from the library index. */
export interface TitleArt {
  id: string;
  kind: 'movie' | 'show';
  library: string;
  name: string;
  year: number | null;
  tmdb_id: number | null;
  anilist_ids: number[];
  backdrop: string | null;
  logo: string | null;
  poster: string | null;
}

/** Its facts, for the head of its page. */
export interface TitleFacts {
  id: string;
  text: Partial<Record<'en' | 'de', { title: string | null; plot: string | null; tagline: string | null }>>;
  people: Array<{ role: string; name: string; character: string | null }>;
  rating: number | null;
  runtime: number | null;
  age_rating: string | null;
  genres: string[];
  original_title: string | null;
  trailer_youtube: string | null;
  imdb_id: string | null;
  /** A film's files as the track reader found them. */
  files?: Array<{
    path: string; container: string | null; duration: number | null; video_codec: string | null; bit_depth: number | null;
    width: number | null; height: number | null; hdr: string | null;
    tracks: Array<{ kind: string; lang: string | null; codec: string | null; channels: number | null; name: string | null; forced: number | null }>;
  }>;
}

export interface DashboardTask {
  title: string;
  detail: string | null;
  percent: number | null;
  started_at: number | null;
  href: string | null;
}

export interface DashboardWorker {
  id: string;
  name: string;
  busy: boolean;
  /** Running outside the lane's limit (qBittorrent's slow torrents). */
  extra?: boolean;
  task: DashboardTask | null;
}

export interface DashboardLane {
  key: string;
  label: string;
  description: string;
  /** null: no limit (transfers), or unknown (qBittorrent unreachable). */
  capacity: number | null;
  busy: number;
  workers: DashboardWorker[];
  /** "down" when the lane's worker is not reporting. */
  state: string | null;
  note?: string | null;
}

export interface DashboardDueItem {
  title: string;
  detail?: string | null;
  /** When it is due (scheduled work), or how long it has waited (queued work). */
  due_at?: number | null;
  since?: number | null;
  position?: number | null;
  count?: number | null;
  running?: boolean;
  href?: string | null;
  /** A scheduled pass: its name and interval, editable from its row. */
  pass_name?: string | null;
  every_seconds?: number | null;
  default_seconds?: number | null;
}

export interface DashboardDueGroup {
  lane: string;
  label: string;
  items: DashboardDueItem[];
  more: number;
}

/** Where an anime film goes: its show in the anime library, or Movies & Shows' films. */
export type FilmHome = 'anime' | 'movie';

export interface DashboardRecent {
  key: string;
  title: string;
  poster_url: string | null;
  /** book: a manga or light novel download filed (its books in ``episode_label``). */
  kind: 'movie' | 'show' | 'episode' | 'book';
  href: string;
  added_at: number;
  count: number;
  episode_label: string | null;
  /** Encoded again (smaller) rather than new: dated when that was done. */
  encoded?: boolean;
  /** What happened: new, encoded again, or written anew with tracks taken out. */
  change?: 'added' | 'encoded' | 'remuxed' | 'replaced';
}

/** One reading of the machine, for the Dashboard's System card. Rates are null on the first read. */
export interface SystemUsage {
  at: number;
  host: string;
  cpu: { percent: number | null; cores: number | null; load: number[] } | null;
  memory: {
    total: number;
    used: number;
    cached: number;
    swap_total: number;
    swap_used: number;
  } | null;
  network: {
    received_per_second: number | null;
    sent_per_second: number | null;
    /** Bytes each way since the distro booted. */
    received_total?: number;
    sent_total?: number;
    /** The busiest second either way since bankai-web started: the meters' scale. */
    peak_per_second?: number | null;
  } | null;
  gpus: {
    name: string;
    percent: number | null;
    encoder_percent: number | null;
    decoder_percent: number | null;
    memory_used: number | null;
    memory_total: number | null;
    temperature: number | null;
    power_watts: number | null;
    power_limit_watts: number | null;
  }[] | null;
  uptime_seconds: number | null;
  /** Each Windows drive's load (web/disk_load.py); null until the reader's first lines, or off Windows. */
  disks?: DriveLoad[] | null;
  /** What Jellyfin plays now, from which drive and how. */
  playing?: NowPlaying[];
}

export interface DriveLoad {
  name: string;
  letters: string[];
  /** Share of the time the drive was busy, 0-100. */
  busy: number | null;
  read: number;
  write: number;
  queue: number;
  /** Average time one read or write took over the last two seconds. */
  latency_ms: number | null;
  holds?: string[];
}

export interface NowPlaying {
  user: string | null;
  client: string | null;
  device: string | null;
  title: string;
  path: string | null;
  drive: string | null;
  paused: boolean;
  method: 'DirectPlay' | 'DirectStream' | 'Transcode' | null;
  position_seconds: number;
  runtime_seconds: number | null;
  transcode: {
    video_direct: boolean | null;
    audio_direct: boolean | null;
    reasons: string[];
    fps: number | null;
    hardware: string | null;
    done: number | null;
  } | null;
}

export interface Dashboard {
  generated_at: number;
  summary: {
    workers_total: number;
    workers_busy: number;
    due_total: number;
    downloading: number;
    download_speed: number;
    automation: 'running' | 'idle' | 'down';
  };
  lanes: DashboardLane[];
  due: DashboardDueGroup[];
  recent: { mas: DashboardRecent[]; mas_episodes?: DashboardRecent[]; anime: DashboardRecent[]; anime_episodes?: DashboardRecent[]; manga?: DashboardRecent[] };
}

// ---- Background actions -------------------------------------------------

export interface ActionStatus {
  id: string;
  kind: string;
  title: string;
  detail: string | null;
  status: 'running' | 'done' | 'failed';
  started_at: number;
  finished_at: number | null;
  result: any;
  error: string | null;
}

/**
 * POST an action to run in the background, then follow it until it is done.
 * The server answers at once; the page stays usable, the Dashboard shows it
 * under "Your actions", and this resolves with its result (or throws its error).
 */
async function runAction<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const started = await request<{ action_id: string }>(path, {
    method: 'POST',
    body: JSON.stringify({ ...body, background: true }),
  });
  for (;;) {
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    const action = await request<ActionStatus>('/api/actions/' + started.action_id);
    if (action.status === 'done') return action.result as T;
    if (action.status === 'failed') throw new Error(action.error || 'The action failed');
  }
}

export interface HealthResponse {
  status: string;
  version: string;
  library: string;
  ffprobe: boolean;
  ffmpeg: boolean;
  mkvmerge: boolean;
  tmdb_configured: boolean;
}

/** alive: a seed answered lately; dead: none did in several checks; unsure: none yet; unchecked: not asked. */
export interface SwarmVerdict {
  state: 'alive' | 'dead' | 'unsure' | 'unchecked';
  /** Seeds that answered at the last check, and how many the trackers count now. */
  seeds?: number;
  listed?: number;
  /** The share of the torrent the peers met hold between them. */
  whole?: number;
  checks?: number;
  checked_at?: number;
  alive_at?: number | null;
  /** They are sending to qBittorrent right now. */
  connected?: boolean;
}

/** One German release the Movies & Shows pass found. */
export interface MasReviewRelease {
  id: string;
  title: string;
  indexer: string | null;
  size_bytes: number;
  seeders: number;
  leechers: number;
  published: string | null;
  resolution: string | null;
  info_url: string | null;
  status: 'review' | 'queued';
  found_at: number;
  season: number | null;
  /** Whether its seeds are really there, as its swarm answered bankai (torrent/swarm.py). */
  swarm?: SwarmVerdict;
  /** How it compares with what the library has (web/mas_owned.py); none for an unmatched release. */
  compare?: MasCompare;
  /** The title, year and season its name gives. */
  guess?: { title: string; year: number | null; season: number | null };
}

/** What the library has of a film (its own file) or a season. */
export interface MasOwned {
  quality: string | null;
  hdr: string | null;
  codec: string | null;
  size: number;
  files: number;
  /** How many of the files have German audio. */
  german: number;
  /** Mbit/s, as H.264 would need for the same picture. */
  rate: number | null;
  languages: string[];
}

export interface MasCompare {
  /** Nothing of it there; better than what is there, or it adds German or episodes; no better. */
  place: 'new' | 'upgrade' | 'alternative' | 'owned';
  verdict: 'better' | 'same' | 'worse' | null;
  owned: MasOwned | null;
  /** Episodes of its season not there in German. */
  missing: number | null;
  /** "2160p" made from a 1080p picture. */
  upscaled: boolean;
  rate?: number | null;
  /** It can take the place of the library's files. */
  replace: boolean;
}

export type ArchiveKind = 'movie' | 'show' | 'anime' | 'manga';
/** One torrent downloaded once (web/archive.py). */
export interface ArchiveEntry {
  id: number;
  release: string;
  /** The library's file is of it; a newer download took its place; the library has it no more; or never downloaded, a release like the library's. */
  state: 'in_use' | 'earlier' | 'gone' | 'substitute';
  at: number | null;
  size: number | null;
  quality: string | null;
  /** "Season 1", "Episodes 1-12"; empty for a film. */
  covers: string;
  seeds_state: 'alive' | 'unsure' | 'dead' | null;
  seeds: number | null;
  checked_at: number | null;
  private: boolean;
  info_url: string | null;
  /** A substitute without German audio, none with it having been found. */
  no_german: boolean;
}
export interface ArchiveTitle {
  key: string;
  kind: ArchiveKind;
  name: string;
  year: number | null;
  cover: string | null;
  in_library: boolean;
  /** Episodes in the library (1 for a film), and how many of them a known torrent brought. */
  held: number;
  covered: number;
  entries: ArchiveEntry[];
  alternatives: number;
  at: number | null;
}
export interface ArchiveView {
  titles: ArchiveTitle[];
  totals: Record<ArchiveKind, { held: number; covered: number; torrents: number }>;
  backup: { at: number | null; places: string[]; problem: string | null };
}
export interface ArchiveAlternative {
  hash: string;
  release: string;
  size: number | null;
  seeders: number | null;
  info_url: string | null;
}

/** A file a better release took the place of, kept a week (web/kept_files.py). */
export interface MasKeptFile {
  id: string;
  title: string;
  release: string;
  file: string;
  at: number;
  until: number;
  bytes: number;
}

/** A TMDB title with the German releases found of it. */
export interface MasReviewTitle {
  key: string;
  kind: 'movie' | 'show';
  tmdb_id: number;
  name: string;
  year: number | null;
  poster_url: string | null;
  german_title: string | null;
  found_at: number;
  /** Best first. */
  releases: MasReviewRelease[];
  place: MasCompare['place'];
  owned: MasOwned | null;
  /** Its releases in the queue now. */
  downloading: Array<{ id: string; title: string; state: 'waiting' | 'running' | 'failed'; season: number | null; swarm?: SwarmVerdict }>;
}

export interface MasReview {
  titles: MasReviewTitle[];
  /** Releases no TMDB title answered for: linked by hand, downloaded or removed. */
  unmatched: Array<MasReviewRelease & { kind: 'movie' | 'show'; guess: { title: string; year: number | null; season: number | null } }>;
}

/** One German-dubbed anime release the anime pass found (web/anime_german.py). */
export interface AnimeGermanRelease {
  id: string;
  /** Its download failed: why. It is offered again. */
  failed?: string | null;
  source: 'nekobt' | 'animez' | 'prowlarr' | 'nyaa';
  source_label: string;
  title: string;
  size_bytes: number;
  seeders: number;
  leechers: number;
  published: string | null;
  resolution: string | null;
  info_url: string | null;
  status: 'review' | 'queued';
  found_at: number;
  /** Whether its seeds are really there, as its swarm answered bankai (torrent/swarm.py). */
  swarm?: SwarmVerdict;
  /** How German audio was told: the source lists it, the name says it, or the description does. */
  german_by: 'listed' | 'name' | 'description' | 'unsure' | null;
  episode: number | null;
  indexer?: string | null;
  /** First and last episode it holds; null when not known. */
  episodes?: [number, number] | null;
  /** Episodes (AniList entry, episode) on disk without German it would replace, ones not on disk it would add
   *  (null: not known) -- over a season's parts for a season's pack. */
  replaces?: Array<[number, number]>;
  adds?: Array<[number, number]> | null;
  german_already?: Array<[number, number]>;
  /** A pack of several seasons, as its name numbers them (Overlord S01-S04: [1, 4]). */
  seasons?: [number, number] | null;
  /** A batch (a season's pack, a range) rather than a single episode. */
  batch?: boolean;
}

/** An AniList entry with German releases found of it, and what the library has of it. */
export interface AnimeGermanTitle {
  anilist_id: number;
  name: string | null;
  romaji: string | null;
  cover: string | null;
  format: string | null;
  year: number | null;
  episodes: number | null;
  owned: number;
  owned_german: number;
  owned_unread: number;
  /** Not in the library, in it without German (or some), or in German whole. */
  state: 'missing' | 'no_german' | 'german';
  /** Blacklisted: shown, tagged; its downloads are refused while it stays so. */
  blacklisted: boolean;
  found_at: number;
  releases: AnimeGermanRelease[];
}

export interface AnimeGermanReview {
  titles: AnimeGermanTitle[];
  unmatched: AnimeGermanRelease[];
}

/** What matching a Movies & Shows title did on disk: its folders and files renamed to the title's name. */
export interface MasRenameResult {
  /** Renames done (folders and files, their subtitles too). */
  moved: number;
  /** Videos at a new path. */
  files: number;
  /** Not renamed: the new name taken, or the title busy (encode, tracks). */
  skipped: string[];
  /** Left as they are: extras, files whose names say no episode. */
  left: string[];
  /** The title's folder name(s) now. */
  folders: string[];
}

export interface DiscoverItem {
  name: string;
  kind: string;
  tmdb_id: number | null;
  year: number | null;
  release_date?: string | null;
  poster_url: string | null;
  overview: string | null;
  is_new?: boolean;
  available?: boolean;
  checked?: boolean;
  added?: boolean;
  in_library?: boolean;
  filmpalast_url?: string;
}

export interface VpnStatus {
  connected: boolean;
  status: 'connected' | 'disconnected' | 'unavailable';
  detail: string;
}

export interface PagedDiscover {
  configured: boolean;
  items: DiscoverItem[];
  page: number;
  page_size: number;
  total: number | null;
  has_next: boolean;
}

export interface TorrentCandidate {
  id: string;
  title: string;
  indexer: string;
  indexer_id: number | null;
  download_url: string;
  info_url: string | null;
  magnet_uri: string | null;
  info_hash: string | null;
  size_bytes: number;
  seeders: number;
  leechers: number;
  publish_date: string | null;
  runtime_seconds: number | null;
  eligible: boolean;
}

export interface TorrentSearchOptions {
  kind?: 'movie' | 'episode';
  seriesTitle?: string | null;
  season?: number | null;
  episode?: number | null;
  minSeeders?: number | null;
  maxSeeders?: number | null;
  minSizeGib?: number | null;
  maxSizeGib?: number | null;
}

export interface TorrentPolicy {
  min_seeders: number;
  max_seeders: number | null;
  min_size_gib: number;
  max_size_gib: number;
}

/** The AniList entry and episode a Nyaa release is, as told from its title. */
export interface AnimeAniListMatch {
  anilist_id: number;
  /** The romanised title, as a release would be named. */
  title: string;
  /** How it is shown: English, else romaji. */
  name: string | null;
  /** The AniList episode; null for a batch or when the title carries none. */
  episode: number | null;
  cover: string | null;
  /** Not in the contract: shown, and used to default to a movie, only when sent. */
  format?: string | null;
  year?: number | null;
  /** The entry's episodes the library has: a download leaves them out. */
  owned?: number[];
  /** How many episodes the entry has, when AniList says. */
  episodes?: number | null;
  /** The languages of the library's episodes the row is about (Matroska codes: ger, eng, jpn),
   *  with how many of the ``read`` episodes have each. */
  languages?: { read: number; audio: Record<string, number>; subtitles: Record<string, number> };
  /** What the release would bring those episodes: German audio or subtitles they lack. */
  gains?: { kind: 'audio' | 'subtitles'; language: string; episodes: number; of: number }[];
}

/** Where Search finds releases: Erai-raws has a listing of its own (``eraiReleases``), the rest these rows. */
export type AnimeSource = 'nyaa' | 'nekobt' | 'animez' | 'anirena';

export interface AnimeEntry {
  source: AnimeSource;
  /** Nyaa's number, nekobt's id (too long for a number). */
  id: number | string;
  title: string;
  download_url: string;
  detail_url: string;
  magnet_uri: string;
  info_hash: string;
  category_id: string;
  category: string;
  size: string;
  size_bytes: number;
  seeders: number;
  leechers: number;
  downloads: number;
  comments: number;
  trusted: boolean;
  remake: boolean;
  published_at: string | null;
  publisher: string | null;
  quality: string | null;
  season: number | null;
  episode: number | null;
  description: string;
  anilist: AnimeAniListMatch | null;
  /** nekobt only: the picture's source (BD Mini, WEB-DL ...) and codec, the languages it says it has. */
  video_type?: string | null;
  codec?: string | null;
  audio_langs?: string[];
  sub_langs?: string[];
  /** AnimeZ only: downloaded without its share counted (a private tracker's freeleech). */
  freeleech?: boolean;
  fansub_langs?: string[];
  groups?: string[];
}

/** Movies & Shows -> Torrents: a Prowlarr release, downloaded and filed as it is. */
export type DirectKind = 'movie' | 'show';
export type DirectRelease = {
  id: string;
  title: string;
  indexer: string;
  size_bytes: number;
  seeders: number;
  leechers: number;
  published: string | null;
  resolution: string | null;
  codec: string | null;
  source: string | null;
  /** Languages the name says besides English. */
  languages: string[];
  info_url: string | null;
  info_hash: string | null;
  /** Told from the name, to fill the download dialog. */
  guess: { title: string; year: number | null; season: number | null; kind: DirectKind };
};
export type DirectSearch = { query: string; kind: DirectKind; found: number; items: DirectRelease[]; problem: string | null };
export type DirectSearchOptions = { quality?: string; titleFilters?: string; excludeFilters?: string; minSeeders?: number };
/** A library folder a download can go to. */
export type DirectTarget = { root: string; library: 'movies' | 'shows'; language: string; drive: string; label: string; exists: boolean };

/** A download of a Torrents search row: into one root, or "by-language" (German / English folder by each file's audio). */
export type DirectDownloadBody = {
  id: string;
  kind: DirectKind;
  root: string;
  title: string;
  year: number | null;
  season: number | null;
  follow?: number | null;
  episodes?: string[];
  names?: string[];
};

export type FollowRoots = { German?: string; English?: string };
export type FollowQuality = '2160p' | '1080p' | '720p' | '480p';
export type FollowState = 'german' | 'english' | 'downloading' | 'missing' | 'upcoming';

/** A show followed in English: every aired episode downloaded, German where a release has it. */
export type FollowedShow = {
  tmdb_id: number;
  title: string;
  year: number | null;
  quality: FollowQuality;
  roots: FollowRoots;
  names: string[];
  added: number;
};

export type FollowSeason = { season: number; episodes: number; aired: number; german: number; english: number; downloading: number; missing: number };

export type FollowPreview = {
  tmdb_id: number;
  title: string;
  german_title: string | null;
  year: number | null;
  status: string | null;
  poster_url: string | null;
  seasons: FollowSeason[];
  counts: { episodes: number; aired: number; german: number; english: number; downloading: number; missing: number };
  estimate: { bytes: number; per_episode: number; basis: 'releases' | 'runtime'; samples: number };
  quality: FollowQuality;
  followed: FollowedShow | null;
  roots: FollowRoots;
  targets: DirectTarget[];
  problem: string | null;
};

export type FollowEpisode = {
  season: number;
  episode: number;
  name: string | null;
  aired: string | null;
  runtime: number | null;
  state: FollowState;
  paths: string[];
  extra?: boolean;
  quality?: string | null;
  /** English audio: whether it comes with English subtitles (null: tracks not read yet). */
  english_subs?: boolean | null;
};

export type FollowJob = { id: string; status: string; title: string; release: string; episodes: [number, number][]; season: number | null; reason?: string | null };

export type FollowDetail = {
  show: FollowedShow;
  info: { name: string; german: string | null; year: number | null; status: string | null; poster_url: string | null };
  episodes: FollowEpisode[];
  seasons: FollowSeason[];
  searches: Record<string, { at: number; found: boolean; query: string; release?: string; held?: string; results?: number }>;
  active: FollowJob[];
  failed: FollowJob[];
};

export type FollowOverview = FollowedShow & {
  poster_url: string | null;
  status: string | null;
  counts: Record<FollowState, number>;
  episodes: number;
};

export type MovieReleases = {
  tmdb_id: number;
  title: string;
  german_title: string | null;
  year: number | null;
  items: (DirectRelease & { german: boolean; fits: boolean })[];
  best: string | null;
  held: { German: string[]; English: string[] };
  roots: FollowRoots;
  found: number;
  problem: string | null;
};

export interface AnimeSearchOptions {
  category?: string;
  page?: number;
  quality?: string;
  publisher?: string;
  titleFilters?: string;
  descriptionFilters?: string;
  minSeeders?: number;
}

export interface AnimeSearchPage {
  items: AnimeEntry[];
  page: number;
  has_next: boolean;
  aliases: string[];
  /** The requests asked of the source for this page. */
  sent: string[];
}

export interface NekobtSearchOptions {
  page?: number;
  quality?: string;
  publisher?: string;
  titleFilters?: string;
  descriptionFilters?: string;
  subtitles?: string[];
  audio?: string[];
  /** true: batches alone; false: single episodes alone; unset: both. */
  batch?: boolean;
  minSeeders?: number;
}

export interface AnimezSearchOptions extends NekobtSearchOptions {
  /** AnimeZ's formats (TV, TV_SHORT, MOVIE, SPECIAL, OVA, ONA); none for all of them. */
  formats?: string[];
  freeleech?: boolean;
}

export interface HeldRelease {
  info_hash: string;
  title: string;
  reason: string;
  detail_url?: string | null;
  quality?: string | null;
  /** The release names German among its own language tags. */
  german_in_title: boolean;
  hevc: boolean;
  season: number | null;
  episode: number | null;
  /** A batch's first and last episode; a single release names one. */
  episodes: [number, number] | null;
}

export interface AnimeReviewItem {
  key: string;
  info_hash?: string;
  release_title?: string;
  source_title: string;
  title: string;
  year: number | null;
  poster_url: string | null;
  detail_url?: string;
  quality?: string | null;
  reason?: string;
  reasons?: string[];
  release_count?: number;
  /** Seasons held under this one card; a card is a whole show. */
  seasons?: number[];
  /** The per-season decision keys merged into the card. */
  keys?: string[];
  /** Blacklist: the AniList entry the card is linked to, if any. */
  anilist_id?: number | null;
  anilist_title?: string | null;
  linked?: boolean;
  updated_at: number;
}

/** An AniList entry, as the pick-an-anime dialog lists it. */
export interface AniListAnime {
  anilist_id: number;
  /** How it is shown: English, else romaji. */
  name: string | null;
  romaji: string | null;
  english: string | null;
  /** AniList's format: TV, TV_SHORT, MOVIE, OVA, ONA, SPECIAL, MUSIC. */
  format: string | null;
  episodes: number | null;
  year: number | null;
  cover: string | null;
}

// ---- Arcs: an anime season split into named seasons ------------------------

export interface AnimeArc {
  from: number;
  name: string;
}

/** A season that is one entry alone, so it can be split into arcs. */
export interface AnimeArcSeason {
  anilist_id: number;
  title: string;
  season: number;
  episodes: number;
  on_disk: number;
  arcs: AnimeArc[];
  suggested: AnimeArc[];
}

// ---- Curated genres ------------------------------------------------------

export type GenreLanguage = 'en' | 'de';

/** A genre of bankai's vocabulary: its id, a name per language. */
export interface GenreWord {
  id: string;
  en: string;
  de: string;
}

/** The rules: the vocabulary in priority order, and what maps onto it (keys casefolded). */
export interface GenreRules {
  language: GenreLanguage;
  vocabulary: GenreWord[];
  genres: Record<string, string[]>;
  tags: Record<string, string[]>;
  libraries: Record<string, string[]>;
  yields: Record<string, string[]>;
}

export interface GenreOverride {
  add: string[];
  remove: string[];
}

/** A title's genres now and as curated (a dry run). */
/** One anime collection or show with the FSK rating bankai gives it (web/age_ratings.py). */
export interface AgeRatingTitle {
  key: string;
  kind: 'anime' | 'show';
  name: string;
  year: number | null;
  tmdb_id: number | null;
  tmdb_name: string | null;
  /** How the TMDB show was found: anime-lists, name search, Jellyfin, by hand. */
  match: string | null;
  /** TMDB's ratings by country code. */
  ratings: Record<string, string>;
  /** "FSK-16"; null when nothing says one. */
  rating: string | null;
  age: number | null;
  source: 'hand' | 'de' | 'adult' | 'estimate' | null;
  /** What the rating is made from: "DE 16", "US TV-MA". */
  basis: string | null;
  /** Shows: Jellyfin's OfficialRating now; anime: what bankai wrote into tvshow.nfo. */
  current: string | null;
  written: string | null;
  due: boolean;
}

export interface AgeRatingPlan {
  titles: AgeRatingTitle[];
  configured: boolean;
}

export interface GenreTitle {
  key: string;
  item_id: string | null;
  name: string;
  year: number | null;
  library: string;
  type: string;
  before: string[];
  raw: string[];
  /** Where its raw genres came from: "TMDB", "AniList", or "Jellyfin" where TMDB has none. */
  raw_source: string;
  after: string[];
  ids: string[];
  /** Each genre id's reasons: "genre: Sci-Fi", "tag: superhero", "library: anime", "added". */
  reasons: Record<string, string[]>;
  dropped: Record<string, string[]>;
  unmapped: string[];
  /** Genres Jellyfin's own genres give that the curated list does not: about to go. */
  jellyfin_only: string[];
  /** Genres a click kept from jellyfin_only: Jellyfin's own, shown as the rules' (not as added by hand). */
  kept_from_jellyfin?: string[];
  override: GenreOverride | null;
  written: boolean;
  changes: boolean;
}

export interface GenrePlan {
  language: GenreLanguage;
  rules: GenreRules;
  vocabulary: Array<GenreWord & { titles: number }>;
  titles: GenreTitle[];
  unmapped: Array<{ raw: string; titles: number; examples: string[] }>;
  catches: Array<{ kind: 'tag' | 'genre'; raw: string; ids: string[]; titles: string[] }>;
  /** Raw genres dropped knowingly (mapped onto nothing), and the titles that carry them. */
  discarded: Array<{ raw: string; titles: string[] }>;
  unkeyed: Array<{ name: string; library: string; item_id: string }>;
  shared: string[];
  /** What bankai writes into Jellyfin: movies and series, all anime, or these anime collections (a trial). */
  write: { movies: boolean; anime: boolean; anime_cids: number[] };
  summary: { titles: number; changes: number; jellyfin: number; anime: number; written: number };
}

// ---- Manga and light novels ---------------------------------------------

/** "manga" is read as pictures (AniList's MANGA, ONE_SHOT), "novel" as text (NOVEL). */
export type MangaKind = 'manga' | 'novel';

/** An AniList manga or light novel, as cards and the pick dialog show it. */
export type MangaBookKind = 'volume' | 'chapter';

/** Books about to move into a series, or be renumbered in their own (`same`). */
export interface MangaMovePlan {
  anilist_id: number;
  same: boolean;
  unit: MangaBookKind;
  /** AniList's counts; null where it gives none. */
  counts: Record<MangaBookKind, number | null>;
  /** The numbers the series lacks, at most 500 of each. */
  missing: Record<MangaBookKind, number[]>;
  /** The books in its folder now (the ones being renumbered left out). */
  names: string[];
  files: {
    name: string;
    kind: MangaBookKind | null;
    number: number | null;
    suggested: { kind: MangaBookKind; number: number; name: string };
  }[];
}

export interface MangaEntry {
  anilist_id: number;
  name: string | null;
  romaji: string | null;
  english: string | null;
  /** AniList's format: MANGA, ONE_SHOT, NOVEL. */
  format: string | null;
  kind: MangaKind;
  volumes: number | null;
  chapters: number | null;
  /** AniList's status: FINISHED, RELEASING, HIATUS, ... */
  status: string | null;
  year: number | null;
  cover: string | null;
}

/** An anime on disk a series is linked to. */
export interface MangaAnimeLink {
  anilist_id: number;
  name: string;
  relation: string;
}

/** A series as the library and the review show it. */
export interface MangaSeries extends MangaEntry {
  /** Why it is followed: "anime", "library", "hand". */
  why: string[];
  anime: MangaAnimeLink[];
  /** What its folder holds: "Vol 1–12 · Ch 138–147"; "" when nothing. */
  owned: string;
  owned_volumes?: number;
  owned_chapters?: number;
  /** The highest volume and chapter number among its files. */
  last_volume?: number | null;
  last_chapter?: number | null;
  /** Its books on disk and their size. */
  books?: number;
  size?: number;
  /** What the drawer's Chapters tab counts: chapters (volumes for a light novel) in the library, of all. */
  count?: { unit: 'chapter' | 'volume'; have: number; total: number };
  /** A finished series whose every volume is on disk. */
  complete?: boolean;
  /** Its releases waiting for review. */
  waiting?: number;
  folder: string | null;
}

/** A row of a series' Chapters table: a run of chapters (volumes for a light novel), or a file apart. */
export interface MangaChapterRun {
  /** Null for a file that holds no chapter of its own that its pages name. */
  from: number | null;
  to: number | null;
  have: boolean;
  /** "other": a file whose name gives no single volume or chapter. */
  kind: 'volume' | 'chapter' | 'missing' | 'other';
  volume: number | null;
  /** Set on the missing run at the end when it spans volumes: "Vol 15–20". */
  volume_to: number | null;
  /** The volume's file, or the first chapter file. */
  via: string | null;
  /** Every file of the row: what ticking it moves. */
  names: string[];
  /** Where in the volume its pages do not say: worked out from its neighbours. */
  guessed: boolean;
  /** Why a file stands apart: Vol 0, a second copy, chapters another file holds too… */
  note: string | null;
}

export interface MangaBreakdown {
  /** What the rows count: chapters, or volumes for a light novel (an EPUB names no chapters). */
  unit: 'chapter' | 'volume';
  first: number;
  last: number;
  have: number;
  missing: number;
  /** Every file of the folder is in a row. */
  rows: MangaChapterRun[];
  volumes: Array<{ volume: number; state: 'file' | 'chapters' | 'unknown' | 'missing' }>;
  complete: boolean;
}

/** A release found on nyaa. */
export interface MangaRelease {
  info_hash: string;
  title: string;
  size: string;
  size_bytes: number;
  seeders: number;
  leechers: number;
  downloads: number;
  trusted: boolean;
  remake: boolean;
  published_at: string | null;
  detail_url: string;
  group: string | null;
  volumes: [number, number] | null;
  chapters: [number, number] | null;
  kind: MangaKind | null;
  /** The match is a guess: check it. */
  guess: boolean;
  /** How it was found: "feed", "search", "hand". */
  how: string | null;
  /** review, queued, downloading, publishing, done, failed, discarded, owned. */
  status: string;
  reason: string | null;
  error: string | null;
  progress: number | null;
  /** What it would add to the series' folder; "" nothing, null when it does not say. */
  adds: string | null;
  /** Of the volumes it adds, those the folder holds as chapter files: filed, they replace them. */
  replaces?: string | null;
  found_at: number;
  /** Downloaded: the books it filed, and those it left out with why (the library has them…). */
  copied?: string[] | null;
  left?: Array<[string, string]> | null;
  /** In the review, what it is to its series' plan: one of the fewest releases that bring everything
   *  ("plan", in ``order``); another version of books the plan or a download under way brings ("covered",
   *  sharing most with ``covered_by``); something more no release the plan may take brings ("extra");
   *  or its name says nothing ("unsure"). */
  role?: 'plan' | 'extra' | 'unsure' | 'covered';
  order?: number;
  covered_by?: string | null;
  /** Library page only: the series it is. */
  anilist_id?: number;
  name?: string;
}

export interface MangaReviewCard extends MangaSeries {
  releases: MangaRelease[];
}

export interface MangaFolder {
  kind: MangaKind;
  folder: string;
  title: string;
  year: number | null;
}

export interface MangaLibrary {
  series: MangaSeries[];
  followed: MangaSeries[];
  /** The collections: the AniList entries of one story kept together, in their order. */
  collections?: MangaCollection[];
  unmatched: MangaFolder[];
  downloads: MangaRelease[];
}

/** A manga collection: ``folder`` once two or more of its entries are on disk (one folder, an entry's inside). */
export interface MangaCollection {
  id: number;
  name: string;
  /** The user's own name, else null: the one its entries share. */
  custom: string | null;
  folder: string | null;
  members: number[];
}

/** What laying the manga out by collection would do: folders moved, books renamed (paths below the library's root). */
export interface MangaLayoutPlan {
  collections: Array<MangaCollection & { on_disk: number[] }>;
  folders: Array<{ anilist_id: number; kind: MangaKind; from: string; to: string }>;
  files: Array<{ anilist_id: number; kind: MangaKind; folder: string; from: string; to: string }>;
  skipped: Array<{ anilist_id: number; from: string; to: string; why: string }>;
  journals?: Array<{ name: string; at: number; moves: number; undone: boolean }>;
  journal?: string | null;
}

export interface MangaGraphNode {
  anilist_id: number;
  type: 'MANGA' | 'ANIME';
  format: string | null;
  title: string;
  year: number | null;
  cover: string | null;
  relation: string | null;
  on_disk: boolean;
  followed?: boolean;
  blacklisted?: boolean;
  /** A manga in the library: what its folder holds, "Vol 1–29". */
  owned?: string;
  /** The collection a manga is in, and whether that is the open series' own. */
  collection_id?: number | null;
  collection_name?: string | null;
  in_collection?: boolean;
}

export interface MangaDetail extends MangaSeries {
  description: string | null;
  genres: string[];
  authors: string[];
  banner: string | null;
  country: string | null;
  files: Array<{ name: string; size: number }>;
  releases: MangaRelease[];
  policy: { mode: string } | null;
  breakdown: MangaBreakdown;
  graph: {
    root: number;
    nodes: MangaGraphNode[];
    edges: Array<{ from: number; to: number; label: string }>;
    /** Its collection's entries in their order (just the series when in none): the graph's main line. */
    members?: number[];
    collection_id?: number | null;
    collection_name?: string | null;
  };
  /** The collection it is in, each entry with whether the library has it: the drawer's tabs. */
  collection?: {
    id: number;
    name: string;
    custom: string | null;
    members: Array<{ anilist_id: number; name: string; year: number | null; on_disk: boolean }>;
  } | null;
}

/** A manga or light novel an anime links to, for the anime drawer. */
export interface LinkedManga {
  anilist_id: number;
  title: string;
  format: string | null;
  relation: string;
  year: number | null;
  cover: string | null;
  owned: string;
  on_disk: boolean;
  followed: boolean;
  blacklisted: boolean;
  in_review: boolean;
  /** The anime asked about that link it, in the order asked. */
  anime?: number[];
}

export interface MangaBlacklistRow {
  anilist_id: number;
  title: string;
  format: string | null;
  cover: string | null;
  updated_at: number;
}

/** A nyaa release from the search, read and matched where it could be. */
export interface MangaSearchRow extends AnimeEntry {
  volumes: [number, number] | null;
  chapters: [number, number] | null;
  group: string | null;
  audiobook: boolean;
  kind: MangaKind | null;
  match: MangaEntry | null;
  guess: boolean;
  /** What bankai did with it already, if anything. */
  status: string | null;
}

export interface MangaStatus {
  enabled: boolean;
  followed: number;
  counts: Record<string, number>;
  review: number;
  last_poll: number | null;
  last_found: number | null;
  last_error: string | null;
  searched: number;
  openpanel: boolean;
  progress: { step?: string; series?: string };
}

/** The three libraries whose tracks are cleaned up, each by its own rules. */
export type BrowserAudioPreview = {
  files: number;
  replace: number;
  add: number;
  add_files: number;
  default: number;
  unsure: number;
  bytes: number;
};

export type BrowserAudio = {
  enabled: boolean;
  tried: string[];
  scopes: Record<TrackScopeName, BrowserAudioPreview>;
  done: Partial<Record<TrackScopeName, { files: number; bytes: number }>>;
  recent: { path: string; scope: TrackScopeName; replaced: number; added: number; default_moved?: boolean; grown: number; at: number }[];
  failed: { path: string; scope: TrackScopeName; error: string; at: number }[];
  waiting: Record<string, number>;
  current: { path: string; scope: TrackScopeName; step: string; started: number; size: number } | null;
};

export type BrowserAudioTrack = {
  lang: string;
  name: string | null;
  codec: string | null;
  profile: string | null;
  channels: number | null;
  bit_rate: number | null;
  default: boolean;
  becomes_default: boolean;
  action: 'replace' | 'add' | 'keep';
  aac_bit_rate: number | null;
  /** A replaced track's name with AAC for its codec (unchanged when it names none). */
  new_name: string | null;
};

export type BrowserAudioFile = {
  path: string;
  scope: TrackScopeName;
  tried: boolean;
  bytes: number;
  unsure: boolean;
  tracks: BrowserAudioTrack[];
};

export type TrackScopeName = 'anime' | 'shows' | 'movies';

/** One audio or subtitle language in a library. ``bytes`` counts the tracks that say their size. */
/** A title with tracks that name no language. */
export interface UnknownTrackTitle {
  title: string;
  files: number;
  tracks: number;
  /** A few of the tracks' own names. */
  names: string[];
}

/** One file's tracks that name no language; ``position`` is its place among the file's tracks of that kind. */
export interface UnknownTrackFile {
  path: string;
  relative: string;
  mkv: boolean;
  tracks: { position: number; name: string | null; codec: string | null; default: boolean; forced: boolean; bytes: number | null }[];
}

export interface TrackLanguage {
  code: string;
  name: string;
  files: number;
  tracks: number;
  bytes: number;
}

/** A library's rules: whether to clean it, and the languages to take out. */
export interface TrackRules {
  enabled: boolean;
  audio: string[];
  subtitles: string[];
}

/** What a library's rules change: files, tracks, bytes, and files put into MKV. */
export interface TrackPreview {
  files: number;
  tracks: number;
  bytes: number;
  convert: number;
}

export interface TrackScope {
  rules: TrackRules;
  /** Languages never taken out here: German and English, and Japanese in anime. */
  protected: string[];
  languages: { audio: TrackLanguage[]; subtitles: TrackLanguage[] };
  /** Files whose tracks are read, of ``files``. */
  read: number;
  files: number;
  preview: TrackPreview;
  /** Why files wait, by reason: "still seeding", "changed in the last hour". */
  waiting: Record<string, number>;
  done: { files: number; bytes: number };
  last: { path: string; audio: number; subtitles: number; converted: boolean; saved: number; at: number } | null;
  failed: { path: string; error: string; at: number }[];
  current: { path: string; started: number; size: number } | null;
}

/** The file being encoded: its step ("encode", "dolby_vision", "frame_times", "mux", "check"), share done, seconds left. */
export interface EncodeCurrent {
  path: string;
  step: 'trial' | 'encode' | 'dolby_vision' | 'frame_times' | 'mux' | 'check';
  fraction: number | null;
  started: number;
  size: number;
  codec: string;
  eta?: number;
}

/** A file worth encoding: its size, picture bitrate, what it becomes and about what that frees. */
export interface EncodeCandidate {
  path: string;
  /** The show it is of (its folder in the library); empty for a film. */
  group: string;
  size: number;
  mbps: number;
  /** What it is encoded as, and what it is now: "hevc", "h264", … */
  codec: string;
  source: string | null;
  estimate: number;
  /** Its place in the queue, from 1; null when not queued. */
  queued: number | null;
  /** Why its last encode failed, if it did. */
  failed: string | null;
}

/** One library on the Encode page: the files worth encoding, and why others are left out. */
export interface EncodeScope {
  /** Files whose video is read, of ``files``. */
  read: number;
  files: number;
  totals: { files: number; bytes: number; saving: number };
  candidates: EncodeCandidate[];
  /** Files left out, by reason: "Dolby Vision profile 5", "not worth it", … */
  left: Record<string, number>;
  done: { files: number; bytes: number };
}

export interface EncodeQueueItem {
  path: string;
  scope: string;
  size: number | null;
  estimate: number | null;
  codec: string | null;
  /** Why it waits its turn: "still seeding", "changed in the last hour", … */
  waiting: string | null;
}

export interface EncodeOverview {
  queue: EncodeQueueItem[];
  current: EncodeCurrent | null;
  done: { files: number; bytes: number };
  last: { path: string; codec: string; before: number; after: number; saved: number; ssim: number; dolby_vision: number | null; seconds: number; at: number } | null;
  failed: { path: string; error: string; at: number }[];
  scopes: Record<TrackScopeName, EncodeScope>;
}

/** A download's file bankai could not tell the episode of, waiting in Review to be matched. */
export interface UnsortedFile {
  id: string;
  name: string;
  /** Its folder inside the download ("OVA", "Movie"), empty at the top. */
  folder: string;
  size: number;
  /** Why it was not filed: "a special (season 0)", "no episode number", … */
  reason: string;
  /** What its name says, if anything: "S00E03" is season 0, episode 3. */
  season: number | null;
  episode: number | null;
}

/** An AniList entry a download's leftover files likely are. */
export interface UnsortedSuggestion {
  anilist_id: number;
  title: string;
  format: string | null;
  episodes: number | null;
  year: number | null;
  cover: string | null;
  /** How it relates to the download's own entry: "This release", "Side story", "Same show", … */
  relation: string;
}

/** The leftover files of one download. */
export interface UnsortedGroup {
  key: string;
  release_title: string | null;
  detail_url: string | null;
  anilist_id: number | null;
  anilist_title: string | null;
  added_at: number;
  size: number;
  files: UnsortedFile[];
  suggestions: UnsortedSuggestion[];
  /** An anime film bankai could not place: matched into its show, or sent to Movies & Shows. */
  film?: boolean;
}

export interface AnimeAutomationStatus {
  retry_pending: number;
  rss_url: string;
  feed_source: string;
  series_indexes: Array<{ title: string; complete: boolean; phase: string; error: string | null }>;
  enabled: boolean;
  running: boolean;
  paused: boolean;
  pause_reason: string | null;
  free_space_gib: number | null;
  download_free_space_gib: number | null;
  min_free_space_gib: number;
  poll_interval_seconds: number;
  settle_minutes: number;
  last_poll: number | null;
  last_success: number | null;
  last_error: string | null;
  last_enqueued: number;
  counts: Record<string, number>;
  held: Array<{
    info_hash: string;
    title: string;
    detail_url: string;
    quality: string | null;
    reason: string;
    updated_at: number;
  }>;
  backfill: {
    enabled: boolean;
    phase: string;
    page: number;
    complete: boolean;
    found_1080: number;
    fallback_720: number;
    queries_completed: number;
    queries_split: number;
    queries_pending: number;
    error: string | null;
  };
}

export interface AnimeLibraryEntry {
  path: string;
  rel_path: string;
  name: string;
  series: string;
  season: string | null;
  size: number;
  mtime: number;
  staged: boolean;
  stage: string;
  transfer_status: string;
}

export interface AnimeLibraryEpisode extends AnimeLibraryEntry {
  /** Encode the episode was downloaded as; null when missing or unknown. */
  codec?: 'hevc' | 'avc' | null;
  /** Carries a German dub, which Erai-raws never ships — never replaced. */
  german_dub?: boolean;
  /** Carries German subtitles; null while the file is not probed for them yet. */
  german_subs?: boolean | null;
  /** Movies & Shows: the picture as a release names it (2160p, 1080p, 720p, SD). */
  quality?: string | null;
  /** Movies & Shows: English subtitles in the file or beside it; null while its tracks are not read. */
  english_subs?: boolean | null;
  missing?: boolean;
  tba?: boolean;
  aired?: string | null;
  episode_title?: string | null;
  season_number: number | null;
  episode: number | null;
  /** The AniList entry a matched file is, on cards made of AniList entries. */
  anilist_id?: number | null;
  /** That entry's episode the file is. */
  anilist_episode?: number | null;
  /** Held inside another file ("S03E18-E21"): that file's name. */
  part_of?: string;
  /** Whether the file is the episode it is filed as (the episode check); absent until checked. */
  verify?: EpisodeVerify;
  /** Its video is also filed as these episodes; ``wrong``: this one is filed wrongly (null: not known). */
  twice?: { with: string[]; wrong: boolean | null; sure: boolean };
}

/** One file's episode check: its keyframes against TMDB's stills, its length, other files. */
/** A magnet link looked at before a replace: ``pending`` while the swarm has not answered. */
/** A ticked anime episode the library has no file of: its entry and number, and the library's season and episode. */
export interface MasUploader {
  site: string;
  name: string;
  label: string;
  /** Uploads read, and those with a German audio track. */
  read: number;
  german: number;
  /** The listing page the reading back has got to; done once it reached the first upload. */
  back_to_page: number | null;
  done: boolean;
  /** Uploads whose description is not read yet, and until when the site asked to wait (The Pirate Bay). */
  unread?: number;
  blocked_until?: number | null;
}

export interface MasUploaders {
  uploaders: MasUploader[];
  sites?: { id: string; label: string }[];
}

export interface MagnetMissingEpisode {
  anilist_id: number;
  anilist_episode: number;
  season_number: number;
  episode: number;
}

/** An episode a torrent file can be picked for in the Replace dialog (anime). */
export interface MagnetTarget {
  /** "AID:EP". */
  key: string;
  anilist_id: number;
  anilist_episode: number;
  /** The library's season and episode numbers ("S02E14" in ``label``). */
  season?: number;
  episode?: number;
  /** "S02E14", as the library numbers it. */
  label: string;
  title: string | null;
  /** Its library file's name; null when not on disk. */
  file: string | null;
  german: boolean;
}

/** A Prowlarr indexer over the last day (web/prowlarr_health.py). */
export interface IndexerHealth {
  id: number;
  name: string;
  enabled: boolean;
  flaresolverr: boolean;
  disabled_till: string | null;
  last_failure: string | null;
  queries: number;
  failed: number;
  /** Searches that found something. */
  found: number;
  avg_ms: number | null;
  last_found: number | null;
  state: 'ok' | 'off' | 'backing_off' | 'failing' | 'empty' | 'slow' | 'idle';
  advice: string;
}

export type DoctorKind = 'wrong' | 'unreadable' | 'length' | 'duplicate' | 'twice' | 'unmatched' | 'missing' | 'upgrade' | 'unknown_audio';

export interface DoctorIssue {
  kind: DoctorKind;
  label: string;
  severity: number;
  count: number;
  text: string;
  path?: string;
  groups?: string[][];
}

/** A show or film with something wrong in the libraries (web/library_doctor.py). */
export interface DoctorTitle {
  scope: 'anime' | 'shows' | 'movies';
  key: string;
  title: string;
  poster_url: string | null;
  link: string;
  issues: DoctorIssue[];
  score: number;
}

export interface DoctorReport {
  titles: DoctorTitle[];
  counts: Partial<Record<DoctorKind, number>>;
  labels: Record<DoctorKind, string>;
  severity: Record<DoctorKind, number>;
}

export interface ProwlarrHealth {
  reachable: boolean;
  error?: string;
  window_hours?: number;
  indexers: IndexerHealth[];
  problems?: number;
  checked_at: number;
}

/** Every episode of the anime an AniList entry belongs to, that a torrent file can be matched to. */
export interface MatchEpisodes {
  anilist_id: number;
  /** The library show's name, else the entry's. */
  name: string;
  in_library: boolean;
  targets: MagnetTarget[];
  /** Each season and the AniList entries it is made of. */
  seasons: { season: number; names: string[] }[];
  /** The show's AniList entries, in season order: what a file can be matched to. */
  entries: { anilist_id: number; name: string; season: number }[];
}

/** A torrent file picked for an episode in the Replace dialog. */
export interface MagnetAssignment {
  /** Its path in the torrent. */
  file: string;
  anilist_id: number;
  anilist_episode: number;
}

export interface MagnetPreview {
  info_hash: string;
  name: string;
  pending: boolean;
  size?: number;
  private?: boolean;
  trackers?: number;
  files?: Array<{ path: string; name: string; size: number; episode?: number | string | null; replaces: string | null; fills?: boolean; why?: string; target?: string | null }>;
  /** Anime: every episode of the ticked episodes' seasons, for the matching to be adjusted by hand. */
  targets?: MagnetTarget[];
  ticked?: number;
  covered?: number;
  /** Of the files it takes, those filling a ticked missing episode. */
  filled?: number;
  uncovered?: string[];
  /** A Blu-ray disc image: its discs, and its streams of a GiB or more (about its episodes). */
  disc_image?: { discs: number; long_streams: number } | null;
  known?: {
    erai?: { name: string; subtitles: string[]; german: boolean; resolution: string | null; published: number | null };
    release?: { status: string; title: string };
  } | null;
}

export interface EpisodeVerify {
  /** verified: the picture is this episode; wrong: certainly another; plausible: no picture, length fits;
   *  confirmed: the user said it is this episode; unsure: undecided (not shown). */
  verdict: 'verified' | 'wrong' | 'unsure' | 'plausible' | 'confirmed' | 'unchecked';
  checked_at?: number;
  confirmed_at?: number;
  error?: string;
  length?: { seconds: number; expected_minutes: number; source: 'TMDB' | 'AniList'; ok: boolean };
  picture?: {
    state: 'ok' | 'wrong' | 'unsure' | 'none';
    why?: string;
    expected?: string;
    expected_name?: string;
    score?: number | null;
    match?: string;
    match_name?: string;
    match_score?: number;
    /** The AniList entry and episode the picture's TMDB episode is, within the collection. */
    is?: [number, number];
  };
  /** Beside other files: two on one episode, past the entry's end, the same picture as another. */
  issues?: string[];
}

/** The three kinds of root the server library scans. */
export type ServerDirKind = 'movie' | 'show' | 'anime';

/** How a card's episodes are laid out: by its AniList entries, or -- folders no
 *  AniList entry answers for -- by its files' own numbers. */
export type CardNumbering = 'anilist' | 'files';

export interface AnimeLibraryShow {
  numbering?: CardNumbering;
  /** Whether the collection's poster and thumb have a clean picture with the title (anime_artwork.read_texts). */
  artwork_text?: ArtworkText;
  /** The AniList entry the card is (the first, when a folder holds several). */
  anilist_id?: number | null;
  anilist_ids?: number[];
  /** Files no AniList entry is known for: offer "Match on AniList". */
  unmatched?: boolean;
  /** AVC episodes an upgrade could actually replace (dubs are excluded). */
  avc_count?: number;
  hevc_count?: number;
  german_dub_count?: number;
  /** Episodes on disk with neither German subtitles nor a German dub. */
  no_german_count?: number;
  /** AVC episodes an HEVC upgrade is on its way for. */
  upgrading_count?: number;
  /** AVC episodes a search found an HEVC release with German subtitles for. */
  upgrade_available_count?: number;
  /** AVC episodes an upgrade search found no HEVC release with German for. */
  no_hevc_count?: number;
  /** When that search last ran (seconds since the epoch). */
  hevc_checked_at?: number | null;
  /** Missing episodes the background search found a release with German subtitles for, not queued yet. */
  missing_available_count?: number;
  /** The episode check: files in the library, checked as they are now, shown as another episode, undecided. */
  verify_files?: number;
  verify_checked?: number;
  verify_wrong?: number;
  /** Files whose video is another episode's too. */
  twice_count?: number;
  twice_wrong?: number;
  verify_unsure?: number;
  /** Files whose length does not fit their episode (and are not shown as another episode): half an episode, a recap. */
  verify_length?: number;
  /** Blacklisted by the user, yet its files are still in the library. */
  blacklisted?: boolean;
  /** Each tab's AniList entries. */
  season_anilist?: Record<string, Array<{ anilist_id: number; title: string }>>;
  /** The bankai collection the card is; null for a card that is in none. */
  collection_id?: number | null;
  /** The collection was renamed by hand, not named after an entry. */
  collection_name_custom?: boolean;
  /** The collection's entries in order; the owned ones can name it. */
  collection_entries?: Array<{ anilist_id: number; title: string; owned: boolean; season?: string | null }>;
  /** Each season's counted episodes in order, a letter each: d German dub, h HEVC, a AVC,
   *  u on disk (codec not read), s staged, m missing, t not aired. */
  strip?: Array<{ label: string; states: string }>;
  /** Seasons named by hand: the entry each opens with -> its name. */
  season_names?: Record<string, string>;
  downloaded_count: number;
  total_count: number;
  completion_state: 'empty' | 'upcoming' | 'partial' | 'complete' | 'unknown';
  finished: boolean;
  metadata_available: boolean;
  key: string;
  /** Every library folder behind this one card; more than one once merged. */
  folders: string[];
  title: string;
  /** AniList's romaji title, when the card is shown under another. */
  source_title: string;
  year: number | null;
  poster_url: string | null;
  episode_count: number;
  season_count: number;
  size: number;
  staged_count: number;
  episodes: AnimeLibraryEpisode[];
}

/** A release the background search found for missing episodes of a show; a batch once. */
export interface MissingRelease {
  info_hash: string;
  title: string;
  size_bytes: number;
  seeders: number;
  quality: string | null;
  hevc: boolean;
  batch: boolean;
  first: number;
  last: number;
  anilist_id: number;
  detail_url: string;
  /** The show's missing episodes it covers, by the drawer's own tabs and numbers. */
  episodes: Array<{ anilist_id: number; anilist_episode: number; season: string | null; season_number: number | null; episode: number | null }>;
}

export interface HevcUpgradeResult {
  ok: boolean;
  queued: number;
  downloads?: number;
  no_replacement: number;
  already_hevc: number;
  german_dub_kept: number;
  /** Episodes whose files the codec sweep has not probed yet. */
  not_probed?: number;
  /** Episodes left out: the files a release would replace are no longer the ones approved. */
  changed?: number;
}

/** One HEVC release an upgrade would download, what bankai takes it for, and every file it replaces. */
export interface HevcUpgradePlan {
  info_hash: string;
  title: string;
  detail_url: string | null;
  /** For the matching table; none when the release has only a .torrent link. */
  magnet: string | null;
  size_bytes: number;
  anilist_id: number;
  /** The AniList entry the release is taken for. */
  entry: string;
  first: number;
  last: number;
  episodes: number[];
  /** Episodes in its range kept for their German dub. */
  keeps: number[];
  replaces: Array<{ path: string; name: string; folder: string; episode: number; size: number }>;
}

/** What the library's bulk buttons act on: HEVC upgrades found, or releases found for missing episodes. */
export type AnimeBulkKind = 'upgrade' | 'missing';

/** One show a bulk action would take, with the episodes it covers there. */
export interface AnimeBulkShow {
  key: string;
  title: string;
  poster_url: string | null;
  anilist_ids: number[];
  episodes: Array<{ anilist_id: number; anilist_episode: number; season: string | null; season_number: number | null; episode: number | null }>;
  /** Releases to download; only for missing episodes. */
  downloads: number;
  size_bytes: number;
  /** Upgrade: what each release would replace, as the last look found it; null until looked at again. */
  plans?: HevcUpgradePlan[] | null;
}

export interface AnimeBulkResult {
  ok: boolean;
  shows: number;
  /** Episodes queued. */
  queued: number;
  /** Upgrade: downloads queued and episodes no replacement was found for on the second look. */
  downloads?: number;
  no_replacement?: number;
  changed?: number;
  /** Missing: releases already in the queue, and the episodes the queued ones cover. */
  duplicates?: number;
  episodes?: number;
  /** Shows whose queueing failed. */
  failed: string[];
}

/** A picture an artwork slot can show. */
export interface ArtworkCandidate {
  url: string;
  preview: string;
  source: 'anilist' | 'tmdb';
  label: string;
  lang: string | null;
  width?: number | null;
  height?: number | null;
}

/** One artwork slot of a collection: poster, backdrop, thumb, logo, banner, a season's poster. */
export interface ArtworkSlot {
  slot: string;
  label: string;
  /** The picture it shows now; null when there is none. */
  url: string | null;
  /** Chosen by hand rather than automatically. */
  chosen: boolean;
  candidates: ArtworkCandidate[];
  /** Movies & Shows: the picture Jellyfin shows in the slot now (Jellyfin's own when none is chosen). */
  jellyfin_url?: string;
  /** That picture is one Jellyfin fetched itself, not the one bankai wrote. */
  jellyfin_own?: boolean;
}

/** One AniList entry in a collection's relation graph. */
export interface CollectionNode {
  anilist_id: number;
  title: string;
  /** AniList's romaji title. */
  main_title: string | null;
  /** AniList's format: TV, TV_SHORT, MOVIE, OVA, ONA, SPECIAL, MUSIC. */
  type: string | null;
  year: number | null;
  first_aired: string | null;
  episodes: number | null;
  /** Episodes of it on disk. */
  on_disk: number;
  /** Some of it is on disk. */
  owned: boolean;
  poster_url: string | null;
  in_collection: boolean;
  /** The entry the collection is named and pictured after. */
  title_entry: boolean;
  /** Where a member is filed: "Season 2", "Specials"; null for a suggestion. */
  season: string | null;
  /** Where a suggestion is now: another collection, or none. */
  collection_id: number | null;
  collection_name: string | null;
  /** Taken out of every collection by hand. */
  alone: boolean;
}

export interface CollectionEdge {
  from: number;
  to: number;
  /** "sequel", "side story", "summary", "alternative", "spin-off", ... */
  label: string;
  main_line: boolean;
}

export interface CollectionGraph {
  /** The collection shown; null for the graph of an entry in no collection. */
  collection_id: number | null;
  /** That entry, when the graph is of one entry in no collection. */
  root_aid: number | null;
  name: string;
  title_entry: number | null;
  nodes: CollectionNode[];
  edges: CollectionEdge[];
  /** How the collection's entries make up its seasons; absent for an entry in no collection. */
  arrangement?: CollectionArrangement | null;
}

/** A collection's seasons: ``seasons[i]`` are the AniList ids of Season i+1 in
 *  order (later ones continue its numbering); ``specials`` make up Season 00. */
export interface CollectionArrangement {
  seasons: number[][];
  specials: number[];
  /** Arranged by hand rather than by the sequel chain. */
  custom: boolean;
}

/** A film on the server, as the Movies & Shows library presents it. */
/** Whether the poster and landscape thumb have a clean picture with the title on it (web/artwork_pick.py):
 *  "clean", "unread" (not read yet), "ad" (only cinema advertisements carry it), "none" (no art with text),
 *  "chosen" (picked by hand). Null until the automatic choice has looked at the title. */
export type ArtworkText = Partial<Record<'poster' | 'landscape', 'clean' | 'unread' | 'ad' | 'none' | 'chosen'>> | null;

export interface MasMovie {
  key: string;
  folders: string[];
  title: string;
  tmdb_id: number | null;
  year: number | null;
  poster_url: string | null;
  metadata_available: boolean;
  artwork_text?: ArtworkText;
  /** Matched to its TMDB title by hand (the drawer's Match), not by the folder name. */
  matched_by_hand?: boolean;
  file_count: number;
  /** The film's picture (its largest file): 2160p, 1080p, 720p or SD; null until the track reader got to it. */
  quality: string | null;
  /** Carries German audio; null until the track reader got to it. */
  german: boolean | null;
  size: number;
  /** Configured roots it was found under. */
  roots: string[];
  /** Files that are the film itself, not extras. */
  copies?: number;
  /** Mbit/s, as H.264 would need for the same picture; null until the file was read. */
  bitrate?: number | null;
  low_quality?: boolean;
  files: AnimeLibraryEntry[];
}

/** A series on the server, merged against its TMDB episode list. */
export interface MasShow {
  /** Episodes with more than one file. */
  twice?: number;
  key: string;
  folders: string[];
  title: string;
  tmdb_id: number | null;
  year: number | null;
  poster_url: string | null;
  artwork_text?: ArtworkText;
  /** Matched to its TMDB title by hand (the drawer's Match), not by the folder name. */
  matched_by_hand?: boolean;
  episode_count: number;
  season_count: number;
  size: number;
  roots: string[];
  downloaded_count: number;
  total_count: number;
  completion_state: 'empty' | 'upcoming' | 'partial' | 'complete' | 'unknown';
  finished: boolean;
  metadata_available: boolean;
  episodes: AnimeLibraryEpisode[];
  /** Episodes on disk with German audio, and with English only; the rest are not read yet. */
  german_count?: number;
  english_count?: number;
  /** Each season's counted episodes in order, a letter each: g German dub, e English with English
   *  subtitles, n English without them, u on disk (tracks not read), s staged, m missing, t not aired. */
  strip?: Array<{ label: string; states: string }>;
}

export type DiscoverSearchBy = 'title' | 'person' | 'studio';

export interface PersonSuggestion {
  name: string;
  tmdb_id: number | null;
}

export interface SearchResult {
  site: string;
  title: string;
  year: number | null;
  kind: string;
  url: string;
  release_name?: string | null;
  poster_url?: string | null;
  runtime_minutes?: number | null;
  in_library?: boolean;
}

export interface RecentRelease {
  site: string;
  title: string;
  url: string;
  kind: 'movie' | 'episode';
  year: number | null;
  poster_url: string | null;
  release_name: string | null;
  runtime_minutes: number | null;
  in_library: boolean;
}

export interface RecentReleasePage {
  items: RecentRelease[];
  page: number;
  feed: FilmpalastFeed;
  source_page_start: number;
  source_page_end: number;
  has_next: boolean;
}

export type FilmpalastFeed = 'new' | 'movies' | 'shows' | 'top';

export interface FilmpalastMirror {
  url: string;
  host: string;
  hint: 'ytdlp' | 'playwright' | 'direct';
  supported: boolean;
}

export interface FilmpalastDetails {
  title: string;
  url: string;
  kind: 'movie' | 'episode';
  year: number | null;
  poster_url: string | null;
  release_name: string | null;
  runtime_minutes: number | null;
  mirrors: FilmpalastMirror[];
  episodes: EpisodeItem[];
}

export interface PurgeResult {
  ok: boolean;
  blacklisted?: number;
  removed_torrents: number;
  deleted_files: number;
  deleted_folders: string[];
  freed_bytes: number;
}

export interface AnimeQueueFilters {
  q?: string;
  status?: string;
  /** Sorted on the server: a page is a slice, so sorting it here would only
   *  order the slice. */
  sort?: string;
  dir?: 'asc' | 'desc';
}

export interface AnimeQueuePage {
  jobs: Job[];
  total: number;
  /** Status -> row count for the current search, before the status filter. */
  counts: Record<string, number>;
  page: number;
  page_size: number;
}

export interface QBittorrentItem {
  hash: string;
  name: string;
  state: string;
  progress: number;
  size_bytes: number;
  seeds: number;
  peers: number;
  seeds_total: number;
  peers_total: number;
  dlspeed: number;
  upspeed: number;
  eta: number;
  added_on: number;
  /** Unfinished ones: whether anybody has it; null when not asked. */
  swarm?: SwarmVerdict | null;
}

export interface EpisodeItem {
  season: number;
  episode: number;
  title: string | null;
  url: string;
}

export interface Job {
  /** Anime jobs: the AniList entry the job files under. */
  anilist_id?: number | string | null;
  poster_url?: string | null;
  series_title?: string | null;
  id: string;
  kind: string;
  title: string;
  status: string;
  started_at: number;
  updated_at: number | null;
  finished_at: number | null;
  /** The release it came from. */
  torrent_source_title?: string | null;
  exit_code: number | null;
  final_path: string | null;
  step: number | null;
  total_steps: number | null;
  step_key: string | null;
  step_label: string;
  overall_percent: number | null;
  /** "running" narrowed to downloading | organizing | transferring; the status otherwise. */
  phase: string;
  /** Byte progress of the library copy, present once the transfer stage starts. */
  transfer_percent: number | null;
  /** While downloading: bytes a second and seconds left, as the torrent reports them. */
  download_speed?: number | null;
  download_eta?: number | null;
  /** A download with nothing coming in: whether anybody has it. */
  swarm?: SwarmVerdict | null;
  pending: boolean;
  action_required: boolean;
  reason?: string | null;
  reason_detail?: string | null;
  queue_position: number | null;
  queue_total: number | null;
}

export interface LibraryEntry {
  kind: string;
  path: string;
  rel_path: string;
  name: string;
  size: number;
  mtime: number;
  series: string | null;
  season: number | null;
  stage: string;
  delay_ms: number;
  needs_sync_review: boolean;
  sync_confidence: number | null;
  sync_user_approved: boolean;
  duration_delta_seconds: number | null;
  duration_compatible: boolean | null;
  auto_delay_ms: number;
  transfer_status: string;
  transfer_percent: number;
  repack_status: string;
  repack_percent: number;
  repack_kind: string | null;
  german_source_url: string | null;
  torrent_source_url: string | null;
  torrent_source_title: string | null;
}

/** Unified one-row-per-title view (library file OR in-flight/failed job). */
export interface TitleRow {
  row_kind: 'library' | 'job';
  id: string;
  title: string;
  kind: string;
  year: number | null;
  poster: string | null;
  created_at: number | null;
  updated_at: number | null;
  done_at: number | null;
  path: string | null;
  rel_path: string | null;
  name: string;
  size: number | null;
  mtime: number | null;
  series: string | null;
  season: number | null;
  stage: string | null;
  reason: string | null;
  reason_code?: string | null;
  reason_detail?: string | null;
  delay_ms: number;
  needs_sync_review: boolean;
  sync_confidence: number | null;
  sync_user_approved: boolean;
  duration_delta_seconds: number | null;
  duration_compatible: boolean | null;
  auto_delay_ms: number;
  transfer_status: string;
  transfer_percent: number;
  job_id: string | null;
  job_status: string | null;
  step_label: string | null;
  overall_percent: number | null;
  swarm?: SwarmVerdict | null;
  total_steps: number | null;
  pending: boolean;
  action_required: boolean;
  repack_status: string;
  repack_percent: number;
  repack_kind: string | null;
  repack_label: string | null;
  queue_position: number | null;
  queue_total: number | null;
  german_source_url: string | null;
  torrent_source_url: string | null;
  torrent_source_title: string | null;
}

export interface AudioTrack {
  index: number;
  order: number;
  language: string | null;
  title: string | null;
  codec: string | null;
  channels: number | null;
  default: boolean;
  is_german: boolean;
  sample_rate: number | null;
  duration: number | null;
}

/** A large file's audio, read once for review (``web/review_audio``). */
export interface AudioCacheStatus {
  ready: boolean;
  preparing?: boolean;
  percent?: number;
  /** Seconds left, once it can tell. */
  eta?: number | null;
  step?: string;
  error?: string;
}

export interface MediaInfo {
  /** Null for a file small enough to be read as it is. */
  audio_cache?: AudioCacheStatus | null;
  path: string;
  size: number;
  duration: number | null;
  video_codec: string | null;
  width: number | null;
  height: number | null;
  video_fps: number | null;
  has_german: boolean;
  browser_playable: boolean;
  stage: string;
  delay_ms: number;
  needs_sync_review: boolean;
  sync_confidence: number | null;
  sync_user_approved: boolean;
  duration_delta_seconds: number | null;
  duration_compatible: boolean | null;
  auto_delay_ms: number;
  source_fps: number | null;
  source_video_fps: number | null;
  reference_fps: number | null;
  drift_ratio: number | null;
  german_source_url: string | null;
  torrent_source_url: string | null;
  torrent_source_title: string | null;
  audio_tracks: AudioTrack[];
}

export interface ServerTitle {
  name: string;
  present: boolean;
  location: string | null;
  directory: string | null;
  /** A folder (a bare file otherwise: a film as one .mkv). */
  folder?: boolean;
}

/** A title dragged to another library root (web/library_moves.py). */
export interface LibraryMove {
  id: string;
  source: string;
  target: string;
  title: string;
  size: number;
  files: number;
  done_bytes: number;
  percent?: number;
  status: 'queued' | 'running' | 'done' | 'failed';
  step: string;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface LibraryMovePlan {
  source: string;
  target: string;
  from_kind: ServerDirKind | 'manga';
  to_kind: ServerDirKind | 'manga';
  files: number;
  size: number;
  same_drive: boolean;
  warnings: string[];
}

export interface ServerEpisode {
  name: string;
  path: string;
  size: number;
}

export interface ServerSeason {
  name: string;
  season: number | null;
  episodes: ServerEpisode[];
}

export interface SettingRow {
  key: string;
  value: any;
  secret: boolean;
  is_set: boolean;
}


// -- The artwork lab (web/artwork_lab.py) ------------------------------------------------------------------

export interface ArtworkTuning {
  look: number;
  slack: number;
  word_match: number;
  block: number;
  foreign_share: number;
  foreign_min: number;
  dark: number;
  tone_look: number;
  textless_thumb: boolean;
  title_language: 'auto' | 'de' | 'en' | null;
  /** Logos at least this many times as wide as tall go first; 0: any shape. */
  wide: number;
}

export interface ArtworkLabWord {
  word: string;
  letters: number;
  share: number | null;
  extra: boolean;
}

export interface ArtworkLabCandidate {
  path: string;
  preview: string;
  url: string;
  lang: string | null;
  votes: number | null;
  count: number | null;
  width: number | null;
  height: number | null;
  read: boolean;
  words: ArtworkLabWord[] | null;
  extra: number | null;
  foreign: boolean | null;
  verdict: 'clean' | 'ad' | 'foreign' | null;
  tone: number | null;
  group: string;
  position: number;
  looked: boolean;
  chosen: boolean;
  chosen_now: boolean;
}

export interface ArtworkLabSlot {
  slot: string;
  label: string;
  url: string | null;
  verdict: string;
  url_now: string | null;
  verdict_now: string;
  changed: boolean;
  steps: string[];
  candidates: ArtworkLabCandidate[];
  files: Array<{ path: string; language: string; url: string | null }>;
  /** The picture chosen by hand, which goes before the automatic one. */
  by_hand: string | null;
}

export interface ArtworkLabReport {
  kind: 'movie' | 'show';
  tmdb_id: number;
  key: string | null;
  name: string;
  year: number | null;
  titles: Record<string, string>;
  language: string;
  wanted: string[];
  titles_differ: boolean;
  tuning: ArtworkTuning;
  defaults: ArtworkTuning;
  reader: boolean;
  fetched: boolean;
  slots: ArtworkLabSlot[];
}

export type ArtworkBoardSlot = 'poster' | 'landscape' | 'logo' | 'fanart';
/** Why a slot deserves a look: text beside the title, another script, not read yet, no such picture, a dark or a tall logo. */
export type ArtworkFlag = 'ad' | 'script' | 'unread' | 'none' | 'dark' | 'tall';

export interface ArtworkBoardTitle {
  kind: 'movie' | 'show';
  tmdb_id: number;
  key: string;
  name: string;
  year: number | null;
  languages: string[];
  art: Record<ArtworkBoardSlot, { url: string | null; preview: string | null; by_hand: boolean }>;
  flags: Partial<Record<ArtworkBoardSlot, ArtworkFlag[]>>;
  /** What the rules asked about would show instead. */
  after?: Partial<Record<ArtworkBoardSlot, { url: string | null; preview: string | null }>>;
}

export const api = {
  health: () => request<HealthResponse>('/api/health'),
  // The UI's own settings, shared between devices (see lib/prefs.ts).
  uiPrefs: () => request<{ prefs: Record<string, unknown> }>('/api/ui/prefs'),
  saveUiPref: (key: string, value: unknown) =>
    request<{ ok: boolean }>(`/api/ui/prefs/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  vpnStatus: () => request<VpnStatus>('/api/vpn/status'),
  vpnConnect: () => request<VpnStatus>('/api/vpn/connect', { method: 'POST' }),

  discoverTrending: (kind: string, page = 0, pageSize = 50) => request<PagedDiscover>(`/api/discover/trending?kind=${kind}&page=${page}&page_size=${pageSize}`),
  discoverSearch: (q: string, kind: string, by: DiscoverSearchBy = 'title', page = 0, pageSize = 50) =>
    request<PagedDiscover>(
      `/api/discover/search?q=${encodeURIComponent(q)}&kind=${kind}&by=${by}&page=${page}&page_size=${pageSize}`,
    ),
  discoverPeopleSuggest: (q: string, limit = 8) =>
    request<{ configured: boolean; items: PersonSuggestion[] }>(
      `/api/discover/people/suggest?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  discoverGerman: (id: number, kind: string) =>
    request<{ tmdb_id: number; kind: string; english: string | null; german: string | null; year: number | null; release_date: string | null }>(
      `/api/discover/german?id=${id}&kind=${kind}`,
    ),
  // TMDB artwork is a public CDN resource; sending every image through the
  // single Bankai process created 50-100 avoidable backend requests per page.
  // Retain the proxy only for legacy/non-HTTPS artwork URLs.
  posterUrl: (url: string) =>
    // bankai's own images load as they are: the poster proxy fetches only
    // http(s) addresses. AniList's covers (s4.anilist.co) load directly.
    url.startsWith('/')
      ? url
      : url.includes('filmpalast.to/') || !url.startsWith('https://')
      ? `/api/discover/poster?url=${encodeURIComponent(url)}`
      : url,

  search: (q: string, kind: string, site?: string) =>
    request<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}&kind=${kind}${site ? `&site=${site}` : ''}`),
  recentReleases: (page = 0, feed: FilmpalastFeed = 'new') =>
    request<RecentReleasePage>(`/api/releases/recent?page=${page}&feed=${feed}`),
  filmpalastDetails: (url: string) =>
    request<FilmpalastDetails>(`/api/filmpalast/detail?url=${encodeURIComponent(url)}`),
  qbittorrentTorrents: () =>
    remembering<{ items: QBittorrentItem[] }>(pagePaths.qbittorrent),
  qbittorrentStart: (hash: string) =>
    request<{ ok: boolean }>(`/api/qbittorrent/torrents/${encodeURIComponent(hash)}/start`, { method: 'POST' }),
  /** An errored torrent run again: checked on disk, then started. */
  qbittorrentRetry: (hash: string) =>
    request<{ ok: boolean }>(`/api/qbittorrent/torrents/${encodeURIComponent(hash)}/retry`, { method: 'POST' }),
  qbittorrentStop: (hash: string) =>
    request<{ ok: boolean }>(`/api/qbittorrent/torrents/${encodeURIComponent(hash)}/stop`, { method: 'POST' }),
  qbittorrentRemove: (hash: string, deleteFiles = false) =>
    request<{ ok: boolean }>(
      `/api/qbittorrent/torrents/${encodeURIComponent(hash)}?delete_files=${deleteFiles}`,
      { method: 'DELETE' },
    ),
  torrentSearch: (q: string, runtimeSeconds?: number | null, options: TorrentSearchOptions = {}) => {
    const params = new URLSearchParams({ q });
    if (runtimeSeconds) params.set('runtime_seconds', String(runtimeSeconds));
    if (options.kind) params.set('kind', options.kind);
    if (options.seriesTitle) params.set('series_title', options.seriesTitle);
    if (options.season != null) params.set('season', String(options.season));
    if (options.episode != null) params.set('episode', String(options.episode));
    if (options.minSeeders != null) params.set('min_seeders', String(options.minSeeders));
    if (options.maxSeeders != null) params.set('max_seeders', String(options.maxSeeders));
    if (options.minSizeGib != null) params.set('min_size_gib', String(options.minSizeGib));
    if (options.maxSizeGib != null) params.set('max_size_gib', String(options.maxSizeGib));
    return request<{
      query: string;
      target_runtime_seconds: number | null;
      policy: TorrentPolicy;
      candidates: TorrentCandidate[];
    }>(`/api/torrents/search?${params.toString()}`);
  },
  /** A magnet link (or a dropped .torrent's) as a release the download dialog takes like a search's. */
  directMagnet: (magnet: string) =>
    request<DirectRelease>('/api/direct/magnet', { method: 'POST', body: JSON.stringify({ magnet }) }),
  directSearch: (q: string, kind: DirectKind, options: DirectSearchOptions = {}) => {
    const params = new URLSearchParams({ q, kind });
    if (options.quality) params.set('quality', options.quality);
    if (options.titleFilters) params.set('title_filters', options.titleFilters);
    if (options.excludeFilters) params.set('exclude_filters', options.excludeFilters);
    if (options.minSeeders) params.set('min_seeders', String(options.minSeeders));
    return request<DirectSearch>(`/api/direct/search?${params.toString()}`);
  },
  directTargets: () => request<{ targets: DirectTarget[] }>('/api/direct/targets'),
  directDownload: (body: DirectDownloadBody) =>
    request<Job>('/api/direct/download', { method: 'POST', body: JSON.stringify(body) }),
  followList: () => request<{ shows: FollowOverview[] }>('/api/mas/follow'),
  followPreview: (tmdbId: number, quality: FollowQuality) =>
    request<FollowPreview>(`/api/mas/follow/preview?tmdb_id=${tmdbId}&quality=${quality}`),
  follow: (body: { tmdb_id: number; quality: FollowQuality; root_german: string; root_english: string }) =>
    request<FollowedShow>('/api/mas/follow', { method: 'POST', body: JSON.stringify(body) }),
  unfollow: (tmdbId: number) => request<{ removed: boolean }>(`/api/mas/follow/${tmdbId}`, { method: 'DELETE' }),
  followDetail: (tmdbId: number) => request<FollowDetail>(`/api/mas/follow/${tmdbId}`),
  followRun: (tmdbId: number) => request<{ started: boolean }>(`/api/mas/follow/${tmdbId}/run`, { method: 'POST' }),
  movieReleases: (tmdbId: number, quality: FollowQuality) =>
    request<MovieReleases>(`/api/mas/movie/releases?tmdb_id=${tmdbId}&quality=${quality}`),
  animeSearch: (q: string, options: AnimeSearchOptions = {}) => {
    const params = new URLSearchParams({ q });
    if (options.category) params.set('category', options.category);
    if (options.page != null) params.set('page', String(options.page));
    if (options.quality) params.set('quality', options.quality);
    if (options.publisher) params.set('publisher', options.publisher);
    if (options.titleFilters) params.set('title_filters', options.titleFilters);
    if (options.descriptionFilters) params.set('description_filters', options.descriptionFilters);
    if (options.minSeeders != null) params.set('min_seeders', String(options.minSeeders));
    return request<AnimeSearchPage>(`/api/anime?${params.toString()}`);
  },
  animeSearchNekobt: (q: string, options: NekobtSearchOptions = {}) => {
    const params = new URLSearchParams({ q });
    if (options.page != null) params.set('page', String(options.page));
    if (options.quality) params.set('quality', options.quality);
    if (options.publisher) params.set('publisher', options.publisher);
    if (options.titleFilters) params.set('title_filters', options.titleFilters);
    if (options.descriptionFilters) params.set('description_filters', options.descriptionFilters);
    if (options.subtitles?.length) params.set('subtitles', options.subtitles.join(','));
    if (options.audio?.length) params.set('audio', options.audio.join(','));
    if (options.batch != null) params.set('batch', String(options.batch));
    if (options.minSeeders) params.set('min_seeders', String(options.minSeeders));
    return request<AnimeSearchPage>(`/api/anime/nekobt?${params.toString()}`);
  },
  /** AniRena: the query goes as typed, its operators and all ("exact phrase", !word, group:name). */
  animeSearchAnirena: (q: string, options: AnimeSearchOptions = {}) => {
    const params = new URLSearchParams({ q });
    if (options.page != null) params.set('page', String(options.page));
    if (options.quality) params.set('quality', options.quality);
    if (options.publisher) params.set('publisher', options.publisher);
    if (options.titleFilters) params.set('title_filters', options.titleFilters);
    if (options.minSeeders) params.set('min_seeders', String(options.minSeeders));
    return request<AnimeSearchPage>(`/api/anime/anirena?${params.toString()}`);
  },
  anirenaDescription: (id: string) =>
    request<{ description: string }>(`/api/anime/anirena/description?id=${encodeURIComponent(id)}`),
  animeSearchAnimez: (q: string, options: AnimezSearchOptions = {}) => {
    const params = new URLSearchParams({ q });
    if (options.page != null) params.set('page', String(options.page));
    if (options.quality) params.set('quality', options.quality);
    if (options.publisher) params.set('publisher', options.publisher);
    if (options.titleFilters) params.set('title_filters', options.titleFilters);
    if (options.subtitles?.length) params.set('subtitles', options.subtitles.join(','));
    if (options.audio?.length) params.set('audio', options.audio.join(','));
    if (options.batch != null) params.set('batch', String(options.batch));
    if (options.minSeeders) params.set('min_seeders', String(options.minSeeders));
    if (options.formats?.length) params.set('formats', options.formats.join(','));
    if (options.freeleech) params.set('freeleech', 'true');
    return request<AnimeSearchPage>(`/api/anime/animez?${params.toString()}`);
  },
  /** A .torrent dropped where a magnet goes: kept by bankai, answered with the magnet that stands for it. */
  uploadTorrent: (data: string, name: string) =>
    request<{ info_hash: string; name: string; size: number; files: number; private: boolean; trackers: number; magnet: string }>(
      '/api/torrents/upload',
      { method: 'POST', body: JSON.stringify({ data, name }) },
    ),
  animezDescription: (id: string) =>
    request<{ description: string }>(`/api/anime/animez/description?id=${encodeURIComponent(id)}`),
  nekobtDescription: (id: string) =>
    request<{ description: string }>(`/api/anime/nekobt/description?id=${encodeURIComponent(id)}`),
  animeDetail: (url: string) =>
    request<{ description: string; magnet_uri: string | null; publisher: string | null }>(
      `/api/anime/detail?url=${encodeURIComponent(url)}`,
    ),
  /** Download a Nyaa release as one AniList entry; ``episode`` null for a batch or a movie.
   *  ``publish``: straight into the library, not left staged for Transfer. */
  animeDownload: (entry: AnimeEntry, anilistId: number, kind: 'show' | 'movie', episode: number | null = null, publish = false, filmHome: FilmHome | null = null) =>
    request<Job>('/api/anime/download', {
      method: 'POST',
      body: JSON.stringify({
        release_title: entry.title,
        torrent_url: entry.download_url,
        detail_url: entry.detail_url,
        magnet_uri: entry.magnet_uri,
        info_hash: entry.info_hash,
        anilist_id: anilistId,
        kind,
        publish,
        episode,
        source: entry.source ?? 'nyaa',
        film_home: filmHome,
      }),
    }),
  torrentAction: (jobId: string) =>
    request<{ job_id: string; query: string; target_runtime_seconds: number | null; candidates: TorrentCandidate[] }>(
      `/api/torrent-actions/${jobId}`,
    ),
  chooseTorrent: (jobId: string, candidate: TorrentCandidate) =>
    request(`/api/torrent-actions/${jobId}`, { method: 'POST', body: JSON.stringify({ candidate }) }),
  chooseTorrentMagnet: (jobId: string, magnetUri: string, title?: string) =>
    request(`/api/torrent-actions/${jobId}`, {
      method: 'POST',
      body: JSON.stringify({ magnet_uri: magnetUri, title }),
    }),
  episodes: (show: string, season: number, site?: string) =>
    request<{ found: boolean; site: string | null; episodes: EpisodeItem[] }>(
      `/api/series/episodes?show=${encodeURIComponent(show)}&season=${season}${site ? `&site=${site}` : ''}`,
    ),

  queue: () => request<{ jobs: Job[] }>('/api/queue'),
  animeQueue: (page = 0, pageSize = 100, includeDone = false, filters: AnimeQueueFilters = {}) =>
    remembering<AnimeQueuePage>(animeQueuePath(page, pageSize, includeDone, filters)),
  /** Releases of one AniList episode, each checked to be that episode. */
  animeEpisodeSearch: (anilistId: number, episode: number, q?: string) => {
    const params = new URLSearchParams({ anilist_id: String(anilistId), episode: String(episode) });
    if (q) params.set('q', q);
    return request<{ items: AnimeEntry[]; queries: string[] }>(`/api/anime/episode/search?${params}`);
  },
  animeReviewReleases: (key: string) =>
    request<{ items: HeldRelease[] }>('/api/anime/review/' + encodeURIComponent(key) + '/releases'),
  markAnimeOwned: (payload: { key?: string; info_hashes?: string[] }, label = '') =>
    runAction<{ ok: boolean; cleared: number }>('/api/anime/review/owned', { ...payload, label }),
  animeReview: () => remembering<{ items: AnimeReviewItem[] }>(pagePaths.animeReview),
  /** The encode queue, the file being encoded, and per library the files worth encoding. */
  encode: () => request<EncodeOverview>('/api/encode'),
  /** Queue files to encode, in this order. */
  enqueueEncode: (paths: string[]) =>
    request<{ added: number; refused: string[]; queued: number }>('/api/encode/queue', { method: 'POST', body: JSON.stringify({ paths }) }),
  /** Take files out of the encode queue; null takes them all. */
  encodeToFront: (paths: string[]) =>
    request<{ moved: number }>('/api/encode/queue/front', { method: 'POST', body: JSON.stringify({ paths }) }),
  dequeueEncode: (paths: string[] | null) =>
    request<{ removed: number }>('/api/encode/queue/remove', { method: 'POST', body: JSON.stringify(paths ? { paths } : { all: true }) }),
  /** Manga and light novel releases waiting for a decision, a card per series. */
  mangaReview: () => remembering<{ items: MangaReviewCard[] }>(pagePaths.mangaReview),
  /** Approve a release: downloaded, then filed into the library. */
  /** What laying the manga out by collection would move and rename; nothing moves. */
  mangaLayout: () => request<MangaLayoutPlan>('/api/manga/layout'),
  /** Lay the manga out by collection: folders moved, books renamed, every move journaled. */
  applyMangaLayout: () => request<MangaLayoutPlan>('/api/manga/layout/apply', { method: 'POST' }),
  /** A collection's own name; "" gives back the one its entries share. Its folder follows. */
  renameMangaCollection: (collectionId: number, name: string) =>
    request<MangaLayoutPlan>(`/api/manga/collections/${collectionId}/name`, { method: 'POST', body: JSON.stringify({ name }) }),
  /** An entry into a collection by hand; with ``into`` null, the two entries into a new one. */
  includeInMangaCollection: (anilistId: number, into: { collection: number } | { with: number }) =>
    request<MangaLayoutPlan>('/api/manga/collections/include', {
      method: 'POST',
      body: JSON.stringify('collection' in into ? { collection_id: into.collection, anilist_id: anilistId } : { anilist_ids: [into.with, anilistId] }),
    }),
  /** Entries split off by hand: one on its own, several into a new collection together. */
  splitMangaCollection: (anilistIds: number[]) =>
    request<MangaLayoutPlan>('/api/manga/collections/split', { method: 'POST', body: JSON.stringify({ anilist_ids: anilistIds }) }),
  /** A whole collection merged into another. */
  mergeMangaCollection: (into: number, other: number) =>
    request<MangaLayoutPlan>('/api/manga/collections/merge', { method: 'POST', body: JSON.stringify({ collection_id: into, other_id: other }) }),
  /** Download a series' plan as it stands now: the fewest waiting releases that bring all they offer. */
  takeMangaPlan: (anilistId: number) =>
    request<{ approved: string[] }>(`/api/manga/series/${anilistId}/plan`, { method: 'POST' }),
  downloadMangaRelease: (infoHash: string) =>
    request<{ status: string }>(`/api/manga/releases/${infoHash}/download`, { method: 'POST' }),
  /** Discard a release: never offered again. */
  discardMangaRelease: (infoHash: string) =>
    request<{ status: string }>(`/api/manga/releases/${infoHash}/discard`, { method: 'POST' }),
  /** These releases are another series. */
  matchMangaReleases: (infoHashes: string[], anilistId: number) =>
    request<{ changed: number }>('/api/manga/releases/match', { method: 'POST', body: JSON.stringify({ info_hashes: infoHashes, anilist_id: anilistId }) }),
  /** Never look for a series again. */
  blacklistMangaSeries: (anilistId: number) =>
    request<{ discarded: number }>(`/api/manga/series/${anilistId}/blacklist`, { method: 'POST' }),
  /** A series out of the library: its folder deleted, its downloads stopped, and blacklisted unless ``blacklist`` is false. */
  removeMangaSeries: (anilistId: number, blacklist = true) =>
    request<{ deleted_files: number; deleted_bytes: number; folder: string | null; stopped: number; discarded: number }>(
      `/api/manga/series/${anilistId}/remove`, { method: 'POST', body: JSON.stringify({ blacklist }) }),
  /** Off the blacklist: its discarded releases wait for review again. */
  restoreMangaSeries: (anilistId: number) =>
    request<{ restored: number }>(`/api/manga/series/${anilistId}/restore`, { method: 'POST' }),
  followMangaSeries: (anilistId: number) =>
    request<{ followed: boolean }>(`/api/manga/series/${anilistId}/follow`, { method: 'POST' }),
  unfollowMangaSeries: (anilistId: number) =>
    request<{ followed: boolean }>(`/api/manga/series/${anilistId}/unfollow`, { method: 'POST' }),
  mangaSeries: (anilistId: number) => request<MangaDetail>(`/api/manga/series/${anilistId}`),
  /** Books of one series that are another's: into its folder, each under its new name. */
  /** Where books would go in series toId (fromId itself: renumbered), with a suggested number each. Nothing moves. */
  mangaMovePlan: (fromId: number, files: string[], toId: number) =>
    request<MangaMovePlan>(`/api/manga/series/${fromId}/move/plan`, { method: 'POST', body: JSON.stringify({ files, anilist_id: toId }) }),
  moveMangaFiles: (fromId: number, files: string[], toId: number, names: Record<string, string>) =>
    request<{ moved: number; folder: string; names: string[] }>(`/api/manga/series/${fromId}/move`, {
      method: 'POST', body: JSON.stringify({ files, anilist_id: toId, names }),
    }),
  mangaLibrary: () => remembering<MangaLibrary>(pagePaths.mangaLibrary),
  /** A library folder is this series. */
  matchMangaFolder: (kind: MangaKind, folder: string, anilistId: number) =>
    request<{ matched: boolean }>('/api/manga/library/match', { method: 'POST', body: JSON.stringify({ kind, folder, anilist_id: anilistId }) }),
  mangaBlacklist: () => request<{ items: MangaBlacklistRow[] }>('/api/manga/blacklist'),
  /** The manga and light novels these anime entries link to. */
  mangaLinked: (anilistIds: number[]) => request<{ items: LinkedManga[] }>('/api/manga/linked?anime=' + anilistIds.join(',')),
  /** AniList's manga or light novels by title; also takes an anilist.co link or an id. */
  mangaAnilistSearch: (q: string, kind?: MangaKind | null) =>
    request<{ items: MangaEntry[] }>('/api/manga/anilist/search?q=' + encodeURIComponent(q) + (kind ? '&kind=' + kind : '')),
  /** nyaa's English literature, searched by hand. */
  mangaSearch: (q: string) => request<{ items: MangaSearchRow[] }>('/api/manga/search?q=' + encodeURIComponent(q)),
  /** Download a release picked by hand, as this series. */
  downloadManga: (entry: AnimeEntry, anilistId: number) =>
    request<{ status: string }>('/api/manga/download', { method: 'POST', body: JSON.stringify({ entry, anilist_id: anilistId }) }),
  mangaStatus: () => request<MangaStatus>('/api/manga/status'),
  /** Look for releases now rather than at the next pass. */
  runManga: () => request<{ started: boolean }>('/api/manga/run', { method: 'POST' }),
  /** Dolby and DTS made AAC: per library what it would do, whether it is on, what was done. */
  browserAudio: () => request<BrowserAudio>('/api/browser-audio'),
  /** The files it would write anew, track by track. */
  browserAudioFiles: (scope: TrackScopeName, limit = 100) =>
    request<{ files: BrowserAudioFile[] }>(`/api/browser-audio/files?scope=${scope}&limit=${limit}`),
  /** Do these files next, even while it is off. */
  tryBrowserAudio: (paths: string[]) =>
    request<{ queued: number; skipped: number }>('/api/browser-audio/try', { method: 'POST', body: JSON.stringify({ paths }) }),
  setBrowserAudio: (enabled: boolean) =>
    request<{ enabled: boolean }>('/api/browser-audio', { method: 'POST', body: JSON.stringify({ enabled }) }),
  /** Each library's audio and subtitle languages, its rules and what they change. */
  tracks: () => request<{ scopes: Record<TrackScopeName, TrackScope> }>('/api/tracks'),
  /** Titles with tracks in one language (``und``: naming none); with ``title``, that title's files and tracks. */
  unknownTrackTitles: (scope: TrackScopeName, kind: 'audio' | 'subtitles', language = 'und') =>
    request<{ titles: UnknownTrackTitle[] }>(`/api/tracks/${scope}/unknown?kind=${kind}&language=${encodeURIComponent(language)}`),
  unknownTrackFiles: (scope: TrackScopeName, kind: 'audio' | 'subtitles', title: string, language = 'und') =>
    request<{ files: UnknownTrackFile[] }>(`/api/tracks/${scope}/unknown?kind=${kind}&language=${encodeURIComponent(language)}&title=${encodeURIComponent(title)}`),
  /** Take tracks out of their files: queued for the Tracks cleanup, which writes each file anew. */
  removeTracks: (tracks: { path: string; kind: 'audio' | 'subtitles'; position: number }[]) =>
    request<{ queued: number; files: number }>('/api/tracks/remove', { method: 'POST', body: JSON.stringify({ tracks }) }),
  /** A language being written into many files in the background: {done, total}, or {}. */
  trackLanguageProgress: () => request<{ done?: number; total?: number }>('/api/tracks/language'),
  /** Write a language into tracks (the n-th track of its kind in each file); many files go in the background. */
  setTrackLanguage: (tracks: { path: string; kind: 'audio' | 'subtitles'; position: number }[], language: string) =>
    request<{ language: string; name?: string; files: number; failed?: { path: string; error: string }[]; background?: boolean }>('/api/tracks/language', {
      method: 'POST', body: JSON.stringify({ tracks, language }),
    }),
  /** Change a library's rules; the answer says what they change now. */
  setTrackRules: (scope: TrackScopeName, body: Partial<TrackRules>) =>
    request<{ rules: TrackRules; preview: TrackPreview }>('/api/tracks/' + scope, { method: 'POST', body: JSON.stringify(body) }),
  /** Downloads' files waiting to be matched by hand, by download. */
  animeUnsorted: () => request<{ groups: UnsortedGroup[] }>('/api/anime/unsorted'),
  /** Which of these episodes of an entry the library has a file of already. */
  checkUnsorted: (anilistId: number, episodes: number[]) =>
    request<{ taken: number[] }>('/api/anime/unsorted/check', {
      method: 'POST', body: JSON.stringify({ anilist_id: anilistId, episodes }),
    }),
  /** Files become these episodes of an entry and go into the library; ``replace`` files over episodes it has. */
  matchUnsorted: (ids: string[], anilistId: number, episodes: number[], replace: boolean, label: string) =>
    runAction<{ filed: number; replaced: number; anilist_id: number; moved: number }>('/api/anime/unsorted/match', {
      ids, anilist_id: anilistId, episodes, replace, label,
    }),
  /** Kept anime films (bankai could not place them) go to Movies & Shows' film library. */
  unsortedToMovies: (ids: string[]) =>
    request<{ filed: number; paths: string[] }>('/api/anime/unsorted/movie', { method: 'POST', body: JSON.stringify({ ids }) }),
  /** Delete files waiting to be matched. */
  discardUnsorted: (ids: string[]) =>
    request<{ deleted: number }>('/api/anime/unsorted/discard', { method: 'POST', body: JSON.stringify({ ids }) }),
  animeBlacklist: () => remembering<{ items: AnimeReviewItem[] }>(pagePaths.animeBlacklist),
  reviewAnime: (infoHash: string, action: 'recheck' | 'allow_german' | 'blacklist', label = '') =>
    runAction<{ ok: boolean; requested: number; blacklisted?: number }>('/api/anime/review/' + infoHash, { action, label }),
  purgeAnimeSeries: (infoHash: string, deleteFiles: boolean, label = '') =>
    runAction<PurgeResult>('/api/anime/review/' + infoHash + '/purge', { delete_files: deleteFiles, label }),
  removeAnimeBlacklist: (key: string, label = '') =>
    runAction<{ ok: boolean; requested: number }>('/api/anime/blacklist/remove', { key, label }),
  /** Tie a blacklist card to its AniList entry, so releases match by any of its titles. */
  linkAnimeBlacklist: (key: string, anilistId: number) =>
    request<{ ok: boolean; keys: string[]; caught: number }>('/api/anime/blacklist/link', {
      method: 'POST', body: JSON.stringify({ key, anilist_id: anilistId }),
    }),
  /** Remember which AniList entry a held show name is; its releases are rechecked. */
  saveAnilistMapping: (releaseTitle: string, anilistId: number) =>
    request<{ ok: boolean; requested: number; title: string }>('/api/anime/mapping/anilist', {
      method: 'POST', body: JSON.stringify({ release_title: releaseTitle, anilist_id: anilistId }),
    }),
  /** An Unmatched card's files become that entry's episodes (by the number in each name), moved into place. */
  matchLibraryFolders: (folders: string[], anilistId: number) =>
    request<{ ok: boolean; anilist_id?: number; moved?: number; matched?: string[]; skipped?: string[] }>('/api/anime/library/match', {
      method: 'POST', body: JSON.stringify({ folders, anilist_id: anilistId }),
    }),
  /** Every file of entry ``fromId`` becomes entry ``toId`` (same episode numbers), moved into place. */
  rematchEntry: (fromId: number, toId: number) =>
    request<{ ok: boolean; moved?: number }>('/api/anime/library/rematch', {
      method: 'POST', body: JSON.stringify({ from_id: fromId, to_id: toId }),
    }),
  /** AniList entries by title; also takes an anilist.co link or a numeric id. */
  libraryDoctor: () => request<DoctorReport>('/api/library/doctor'),
  /** Every library title's artwork, what of it deserves a look, and what these rules would change. */
  artworkBoard: (params: Record<string, string>) =>
    request<{ titles: ArtworkBoardTitle[]; rules: ArtworkTuning; standard: ArtworkTuning }>('/api/artwork-lab/board?' + new URLSearchParams(params).toString()),
  /** Keep these rules and write the pictures of the titles they change. */
  saveArtworkRules: (rules: Record<string, string>) =>
    request<{ titles: number; written: number }>('/api/artwork-lab/rules', { method: 'POST', body: JSON.stringify({ rules }) }),
  /** How a title's artwork is decided with these numbers (the rest as in use); reads nothing new. */
  artworkLab: (kind: string, tmdbId: number, params: Record<string, string>) =>
    request<ArtworkLabReport>(`/api/artwork-lab/${kind}/${tmdbId}?` + new URLSearchParams(params).toString()),
  /** Read the text and brightness of every candidate not read yet. */
  artworkLabRead: (kind: string, tmdbId: number) =>
    request<{ texts: number; tones: number }>(`/api/artwork-lab/${kind}/${tmdbId}/read`, { method: 'POST' }),
  prowlarrHealth: (fresh = false) => request<ProwlarrHealth>('/api/prowlarr/health' + (fresh ? '?fresh=true' : '')),
  animeMatchEpisodes: (anilistId: number) => request<MatchEpisodes>('/api/anime/match-episodes?anilist_id=' + anilistId),
  anilistSearch: (q: string) =>
    request<{ items: AniListAnime[] }>('/api/anime/anilist/search?q=' + encodeURIComponent(q)),
  /** A collection's entries and the ones related to them. */
  collectionGraph: (collectionId: number) => request<CollectionGraph>(`/api/anime/collections/${collectionId}/graph`),
  /** An entry in no collection, and what it is related to. */
  entryGraph: (anilistId: number) => request<CollectionGraph>(`/api/anime/entries/${anilistId}/graph`),
  /** An entry in no collection into a collection it is related to. */
  entryMove: (anilistId: number, collectionId: number) =>
    request<{ ok: boolean }>(`/api/anime/entries/${anilistId}/move`, {
      method: 'POST', body: JSON.stringify({ collection_id: collectionId }),
    }),
  /** Entries of a collection into a new one of their own. */
  collectionSplit: (collectionId: number, anilistIds: number[]) =>
    request<{ ok: boolean; result: number | null }>(`/api/anime/collections/${collectionId}/split`, {
      method: 'POST', body: JSON.stringify({ anilist_ids: anilistIds }),
    }),
  /** One entry out of a collection. */
  collectionExclude: (collectionId: number, anilistId: number) =>
    request<{ ok: boolean }>(`/api/anime/collections/${collectionId}/exclude`, {
      method: 'POST', body: JSON.stringify({ anilist_id: anilistId }),
    }),
  /** A related entry into a collection. */
  collectionInclude: (collectionId: number, anilistId: number) =>
    request<{ ok: boolean }>(`/api/anime/collections/${collectionId}/include`, {
      method: 'POST', body: JSON.stringify({ anilist_id: anilistId }),
    }),
  /** Every entry of another collection into this one. */
  collectionMerge: (collectionId: number, otherId: number) =>
    request<{ ok: boolean; result: number }>(`/api/anime/collections/${collectionId}/merge`, {
      method: 'POST', body: JSON.stringify({ other_id: otherId }),
    }),
  /** Name and picture a collection after one of its entries. */
  collectionTitle: (collectionId: number, anilistId: number) =>
    request<{ ok: boolean }>(`/api/anime/collections/${collectionId}/title`, {
      method: 'POST', body: JSON.stringify({ anilist_id: anilistId }),
    }),
  /** Rename a collection by hand; null gives it back AniList's name. */
  animeSeasonName: (collectionId: number, anilistId: number, name: string | null) =>
    request<{ ok: boolean; name: string | null; moved: number }>(`/api/anime/collections/${collectionId}/season-name`, {
      method: 'POST',
      body: JSON.stringify({ anilist_id: anilistId, name }),
    }),
  collectionName: (collectionId: number, name: string | null) =>
    request<{ ok: boolean; name?: string | null }>(`/api/anime/collections/${collectionId}/name`, {
      method: 'POST', body: JSON.stringify({ name }),
    }),
  /** Name and picture a library card's collection after one of its entries, here and in Jellyfin. */
  setCollectionTitle: (key: string, anilistId: number) =>
    request<{ ok: boolean; name: string | null; anilist_id: number }>('/api/anime/collections/title', {
      method: 'POST', body: JSON.stringify({ key, anilist_id: anilistId }),
    }),
  /** Delete a show's folders and torrents and stop following it; blacklist it too unless ``blacklist`` is false. */
  removeAnimeLibraryShow: (key: string, label = '', blacklist = true) =>
    runAction<PurgeResult & { anilist_id: number | null }>('/api/anime/library/remove', { key, label, blacklist }),
  /** Files of a card become episodes of an AniList entry (``episodes[i]`` for ``paths[i]``, else the
   *  number in each name), moved into place; ``anilistId`` null un-matches them. */
  assignFiles: (key: string, paths: string[], anilistId: number | null, episodes?: number[]) =>
    request<{ ok: boolean; assigned?: number; moved?: number; unmatched?: number; anilist_id?: number | null }>(
      '/api/anime/library/assign',
      {
        method: 'POST',
        body: JSON.stringify(
          episodes ? { key, paths, anilist_id: anilistId, episodes } : { key, paths, anilist_id: anilistId },
        ),
      },
    ),
  /** The user's word: these files are the episodes they are filed as (``right``), or that taken back. */
  confirmAnimeEpisodes: (paths: string[], right = true) =>
    request<{ ok: boolean; changed: number }>('/api/anime/library/verify/confirm', { method: 'POST', body: JSON.stringify({ paths, right }) }),
  /** A collection's whole season arrangement, or back to the automatic one; files are renamed into place. */
  arrangeCollection: (collectionId: number, body: { seasons: number[][]; specials: number[] } | { reset: true }) =>
    request<{ ok: boolean; moved: number; result: CollectionArrangement }>(
      `/api/anime/collections/${collectionId}/arrange`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Delete episode files of one show, subtitles with them; only files the library lists under it. */
  deleteAnimeEpisodes: (key: string, paths: string[]) =>
    request<Pick<PurgeResult, 'deleted_files' | 'deleted_folders' | 'freed_bytes'>>('/api/anime/library/episodes/delete', {
      method: 'POST', body: JSON.stringify({ key, paths }),
    }),
  /** What an HEVC upgrade of a card's AniList entries would download and replace; nothing is queued. */
  previewHevcUpgrade: (anilistIds: number[]) =>
    request<HevcUpgradeResult & { plans: HevcUpgradePlan[] }>(
      '/api/anime/library/upgrade-hevc/preview',
      { method: 'POST', body: JSON.stringify({ anilist_ids: anilistIds }) },
    ),
  /** Queue the approved HEVC replacements: each release with the paths the approval showed it replacing. */
  upgradeShowToHevc: (anilistIds: number[], approved: Record<string, string[]>) =>
    request<HevcUpgradeResult>(
      '/api/anime/library/upgrade-hevc',
      { method: 'POST', body: JSON.stringify({ anilist_ids: anilistIds, approved }) },
    ),
  /** What the background search found for a show's missing episodes. */
  missingReleases: (key: string) =>
    request<{ key: string; items: MissingRelease[] }>('/api/anime/library/missing?' + new URLSearchParams({ key })),
  /** Queue the picked ones of those releases, straight into the library. */
  downloadMissingReleases: (key: string, infoHashes: string[]) =>
    request<{ ok: boolean; queued: number; duplicates: number; episodes: number }>('/api/anime/library/missing/download', {
      method: 'POST', body: JSON.stringify({ key, info_hashes: infoHashes }),
    }),
  /** What "Upgrade all" or "Download all available" would take, show by show; nothing is queued. */
  animeBulkPlan: (kind: AnimeBulkKind) =>
    request<{ kind: AnimeBulkKind; shows: AnimeBulkShow[] }>('/api/anime/library/bulk?' + new URLSearchParams({ kind })),
  /** Queue it for the confirmed shows, in the background. */
  runAnimeBulk: (kind: AnimeBulkKind, keys: string[], approved?: Record<string, string[]>) =>
    runAction<AnimeBulkResult>('/api/anime/library/bulk', { kind, keys, approved }),
  /** A collection's artwork slots and what each can show; TMDB's is fetched when not kept yet. */
  collectionArtwork: (collectionId: number, refresh = false) =>
    request<{ collection_id: number; tmdb: boolean; tmdb_error: { error?: string } | null; slots: ArtworkSlot[] }>(
      `/api/anime/collections/${collectionId}/artwork` + (refresh ? '?refresh=true' : ''),
    ),
  /** Choose a slot's picture by URL; null gives it back to the automatic choice. */
  chooseArtwork: (collectionId: number, slot: string, url: string | null) =>
    request<{ ok: boolean; pictures: number }>(`/api/anime/collections/${collectionId}/artwork`, {
      method: 'POST', body: JSON.stringify({ slot, url }),
    }),
  /** A Movies & Shows title's artwork slots; a slot not chosen here is Jellyfin's own picture. */
  masArtwork: (kind: 'show' | 'movie', key: string, refresh = false) =>
    request<{ tmdb: boolean; tmdb_error: { error?: string } | null; slots: ArtworkSlot[] }>(
      `/api/mas/artwork?kind=${kind}&key=${encodeURIComponent(key)}` + (refresh ? '&refresh=true' : ''),
    ),
  /** Choose a Movies & Shows slot's picture by URL, written beside the files at once; null gives it back to Jellyfin. */
  chooseMasArtwork: (kind: 'show' | 'movie', key: string, slot: string, url: string | null) =>
    request<{ ok: boolean; pictures: number }>('/api/mas/artwork', {
      method: 'POST', body: JSON.stringify({ kind, key, slot, url }),
    }),
  /** The release groups Discover's publisher filter offers (anime settings). */
  animePublishers: () => request<{ publishers: string[]; nekobt_languages: string[]; animez?: boolean }>('/api/anime/publishers'),
  /** An AniList entry's episodes in the library, which a download of it leaves out. */
  animeOwned: (anilistId: number) =>
    request<{ owned: number[]; episodes: number | null }>(`/api/anime/owned?anilist_id=${anilistId}`),
  /** Replace ticked anime library files with a magnet link's torrent (one AniList entry). */
  /** What a magnet link is before it replaces anything: name, size, files (from the swarm), which ticked file each replaces. */
  /** `missing`: ticked anime episodes with no file, filled from the torrent. */
  magnetPreview: (magnet: string, paths: string[], scope: 'anime' | 'show' | 'movie', missing: MagnetMissingEpisode[] = [], targets = true) =>
    request<MagnetPreview>('/api/magnet/preview', { method: 'POST', body: JSON.stringify({ magnet, paths, scope, missing, targets }) }),
  /** ``germanDub``: the torrent is a German dub -- only files with German audio need ``loseGerman``. */
  animeReplaceMagnet: (paths: string[], magnet: string, loseGerman = false, missing: MagnetMissingEpisode[] = [], assignments?: MagnetAssignment[], germanDub = false) =>
    request<{ ok: boolean; queued: string; anilist_title: string; episodes: number[]; files_to_replace: number; episodes_to_fill: number }>('/api/anime/replace-magnet', {
      method: 'POST', body: JSON.stringify({ paths, magnet, lose_german: loseGerman, missing, assignments, german_dub: germanDub }),
    }),
  /** Replace ticked Movies & Shows files (episodes, or a film's file) with a magnet link's torrent. */
  /** Uploaders followed for German audio their release names do not say (web/uploaders.py). */
  masUploaders: () => request<MasUploaders>('/api/mas/uploaders'),
  masFollowUploader: (site: string, name: string) =>
    request<MasUploaders>('/api/mas/uploaders', { method: 'POST', body: JSON.stringify({ site, name }) }),
  masUnfollowUploader: (site: string, name: string) =>
    request<MasUploaders>(`/api/mas/uploaders/${encodeURIComponent(site)}/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  /** ``missing``: a show's ticked aired episodes with no file, added from the same torrent. */
  masReplaceMagnet: (kind: 'show' | 'movie', key: string, paths: string[], magnet: string, missing: MagnetMissingEpisode[] = []) =>
    request<{ status: string; id?: string }>('/api/mas/replace-magnet', {
      method: 'POST', body: JSON.stringify({ kind, key, paths, magnet, missing }),
    }),
  /** Take every episode picture again at the saved setting. */
  regenerateThumbs: () => request<{ ok: boolean }>('/api/anime/thumbs/regenerate', { method: 'POST' }),
  /** A frame of a library episode as these (unsaved) settings would take it. */
  thumbPreview: async (params: { mode: string; percent: number; time_seconds: number; width: number; sample: number }) => {
    const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
    const res = await fetch('/api/anime/thumbs/preview?' + query);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (typeof body.detail === 'string') detail = body.detail;
      } catch {
        /* ignore */
      }
      throw new Error(detail);
    }
    return {
      url: URL.createObjectURL(await res.blob()),
      episode: decodeURIComponent(res.headers.get('X-Episode') ?? ''),
      position: Number(res.headers.get('X-Position') ?? 0),
    };
  },
  /** Every sidebar badge in one call; see /api/sidebar/counts. */
  dashboard: () => remembering<Dashboard>(pagePaths.dashboard),
  systemUsage: () => request<SystemUsage>('/api/system/usage'),
  /** How often a scheduled pass runs; null goes back to its default. */
  setPassInterval: (name: string, seconds: number | null) =>
    request<{ name: string; every_seconds: number; default_seconds: number }>(`/api/scheduler/passes/${name}/interval`, {
      method: 'POST', body: JSON.stringify({ seconds }),
    }),
  storage: () => request<StorageUsage>('/api/storage'),
  refreshStorage: () => request<{ started: boolean }>('/api/storage/refresh', { method: 'POST' }),
  eraiReleases: (page = 0, q = '', german: 'all' | 'yes' | 'no' = 'all', res: EraiResolution = '1080p', codec: EraiCodec = 'all', kind: EraiKind = 'all') =>
    remembering<EraiPage>(eraiPath(page, q, german, res, codec, kind)),
  refreshErai: () => request<{ refreshing: boolean }>('/api/anime/erai/refresh', { method: 'POST' }),
  /** Erai-raws' show names starting with or holding the query (another name of a show finds it: ``via``). */
  eraiSuggest: (q: string) =>
    request<{ items: Array<{ name: string; releases: number; newest: number; via?: string }> }>(`/api/anime/erai/suggest?q=${encodeURIComponent(q)}`),
  genres: (language?: GenreLanguage, fresh = false) =>
    request<GenrePlan>('/api/genres?' + new URLSearchParams({ ...(language ? { language } : {}), ...(fresh ? { fresh: 'true' } : {}) })),
  animeArcs: (cid: number) => request<{ collection_id: number; seasons: AnimeArcSeason[] }>(`/api/anime/collections/${cid}/arcs`),
  saveAnimeArcs: (cid: number, anilistId: number, arcs: AnimeArc[]) =>
    request<{ ok: boolean; moved: number; seasons: AnimeArcSeason[] }>(`/api/anime/collections/${cid}/arcs`, {
      method: 'POST', body: JSON.stringify({ anilist_id: anilistId, arcs }),
    }),
  ageRatings: () => request<AgeRatingPlan>('/api/age-ratings'),
  applyAgeRatings: (keys: string[] | 'all') =>
    request<{ written: number; anime: number; shows: number; failed: string[] }>('/api/age-ratings/apply', {
      method: 'POST', body: JSON.stringify(keys === 'all' ? { all: true } : { keys }),
    }),
  setAgeRating: (key: string, age: number | null) =>
    request<{ ok?: boolean; written?: number }>('/api/age-ratings/hand', { method: 'POST', body: JSON.stringify({ key, age }) }),
  setAgeRatingTmdb: (key: string, tmdbId: number | null) =>
    request<{ ok: boolean }>('/api/age-ratings/tmdb', { method: 'POST', body: JSON.stringify({ key, tmdb_id: tmdbId }) }),
  undoAgeRatings: (keys: string[]) =>
    request<{ undone: number }>('/api/age-ratings/undo', { method: 'POST', body: JSON.stringify({ keys }) }),
  saveGenreRules: (rules: GenreRules) => request<GenreRules>('/api/genres/rules', { method: 'PUT', body: JSON.stringify(rules) }),
  saveGenreOverride: (key: string, choices: GenreOverride) =>
    request<GenreOverride>('/api/genres/titles/' + encodeURIComponent(key), { method: 'PUT', body: JSON.stringify(choices) }),
  /** `anilistId`: without a card, the entry picked in the dialog instead of the one the name says. */
  replacementPlan: (key: string, infoHash: string, anilistId?: number) =>
    request<ReplacementPlan>('/api/anime/review/replace-plan?' + new URLSearchParams({
      key, info_hash: infoHash, ...(anilistId ? { anilist_id: String(anilistId) } : {}),
    })),
  replaceFromErai: (key: string, infoHash: string, label = '', loseGerman = false, anilistId?: number) =>
    runAction<{ ok: boolean; queued: string; held_replaced: number; files_to_replace: number; german_dubs_kept: number[] }>(
      '/api/anime/review/replace', { key, info_hash: infoHash, label, lose_german: loseGerman, ...(anilistId ? { anilist_id: anilistId } : {}) },
    ),
  titleArt: () => remembering<{ titles: TitleArt[] }>(pagePaths.titleArt),
  titleFacts: (id: string) => request<TitleFacts>(`/api/title-art/${encodeURIComponent(id)}`),
  sidebarCounts: () => remembering<{ counts: Record<string, number | null> }>(pagePaths.sidebarCounts),
  /** `rescan` checks the library against the disk first instead of the held tree. */
  animeLibrary: async (rescan = false) => {
    type Library = { root: string; entries: AnimeLibraryEntry[]; shows: AnimeLibraryShow[] };
    if (!rescan) return remembering<Library>(pagePaths.animeLibrary);
    const fresh = await request<Library>('/api/anime/library?rescan=true');
    remember(pagePaths.animeLibrary, fresh);
    return fresh;
  },
  animeLibraryShow: (key: string) =>
    request<{ root: string; entries: AnimeLibraryEntry[]; shows: AnimeLibraryShow[] }>(
      `/api/anime/library?show=${encodeURIComponent(key)}`,
    ),
  animeAutomation: () => remembering<AnimeAutomationStatus>(pagePaths.animeAutomation),
  runAnimeAutomation: () => request<AnimeAutomationStatus>('/api/anime/automation/run', { method: 'POST' }),
  retryHeldAnime: () => request<AnimeAutomationStatus & { requested: number }>('/api/anime/automation/retry-held', { method: 'POST' }),
  queueMovie: (body: { title: string; german?: string; url?: string; site?: string; year?: number }) =>
    request('/api/queue/movie', { method: 'POST', body: JSON.stringify(body) }),
  queueShow: (body: {
    show: string;
    season: number;
    episodes?: number[];
    site?: string;
    custom_episodes?: { episode: number; title?: string; url: string }[];
  }) =>
    request('/api/queue/show', { method: 'POST', body: JSON.stringify(body) }),
  cancelJob: (id: string) => request(`/api/queue/${id}/cancel`, { method: 'POST' }),
  stopJob: (id: string) => request(`/api/queue/${id}/stop`, { method: 'POST' }),
  continueJob: (id: string) => request(`/api/queue/${id}/continue`, { method: 'POST' }),
  forceJob: (id: string) => request(`/api/queue/${id}/force`, { method: 'POST' }),
  setJobPriority: (id: string, position: number) =>
    request<{ id: string; position: number }>(`/api/queue/${id}/priority`, {
      method: 'POST',
      body: JSON.stringify({ position }),
    }),
  retryJob: (id: string) => request(`/api/queue/${id}/retry`, { method: 'POST' }),
  retryJobWithSource: (id: string, url: string) =>
    request(`/api/queue/${id}/retry-with-source`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  deleteJob: (id: string) =>
    request<{ deleted: boolean; pending: boolean }>(`/api/queue/${id}`, { method: 'DELETE' }),
  jobLog: (id: string) => request<{ id: string; status: string; log: string }>(`/api/jobs/${id}/log`),

  library: () => request<{ entries: LibraryEntry[]; library: string }>('/api/library'),
  titles: () => remembering<{ rows: TitleRow[]; library: string }>(pagePaths.titles),
  redoTitle: (path: string) =>
    request<{ redo: any; title: string; fresh: boolean; stages: string[] }>('/api/titles/redo', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  mediaInfo: (path: string) => request<MediaInfo>(`/api/media/info?path=${encodeURIComponent(path)}`),
  deleteFile: (path: string) => request('/api/library/file', { method: 'DELETE', body: JSON.stringify({ path }) }),
  streamUrl: (path: string) => `/api/media/stream?path=${encodeURIComponent(path)}`,
  transcodeUrl: (path: string, audio = 0, t = 0) => `/api/media/transcode?path=${encodeURIComponent(path)}&audio=${audio}&t=${t}`,
  /** Throws an error with ``preparing`` set while a large file's audio is still being read once. */
  waveform: async (path: string, stream: number, start: number, dur: number, bins: number) => {
    const answer = await request<{ start: number; dur: number; bins: number; peaks: string } & Partial<AudioCacheStatus>>(
      `/api/media/waveform?path=${encodeURIComponent(path)}&stream=${stream}&start=${start}&dur=${dur}&bins=${bins}`,
    );
    if (answer.preparing) throw Object.assign(new Error('The audio is being prepared for review'), { preparing: true });
    return answer;
  },
  audioClipUrl: (path: string, stream: number, start: number, dur: number, lead = 0, rate = 1) =>
    `/api/media/audioclip?path=${encodeURIComponent(path)}&stream=${stream}&start=${start}&dur=${dur}&lead=${lead}&rate=${rate}`,
  audioClipCache: (path: string, stream: number, segment: number, delayMs = 0, rate = 1) =>
    request<{ ranges: Array<{ start: number; end: number }> }>(
      `/api/media/audioclip/cache?path=${encodeURIComponent(path)}&stream=${stream}&segment=${segment}&delay_ms=${delayMs}&rate=${rate}`,
    ),
  videoClipUrl: (path: string, start: number, dur: number, height = 480, audio?: number | null) =>
    `/api/media/videoclip?path=${encodeURIComponent(path)}&start=${start}&dur=${dur}&height=${height}${audio == null ? '' : `&audio=${audio}`}`,
  videoClipCache: (path: string, segment: number, height = 480, audio?: number | null) =>
    request<{ ranges: Array<{ start: number; end: number }> }>(
      `/api/media/videoclip/cache?path=${encodeURIComponent(path)}&segment=${segment}&height=${height}${audio == null ? '' : `&audio=${audio}`}`,
    ),

  repack: (path: string, delay_ms: number, opts?: { atempo?: number; track_index?: number | null }) =>
    request<{ ok: boolean; message: string; delay_ms: number }>('/api/review/repack', {
      method: 'POST',
      body: JSON.stringify({ path, delay_ms, atempo: opts?.atempo ?? null, track_index: opts?.track_index ?? null }),
    }),
  approve: (path: string, opts?: { delay_ms?: number; atempo?: number; track_index?: number | null }) =>
    request<{ background: boolean }>('/api/review/approve', {
      method: 'POST',
      body: JSON.stringify({ path, ...opts }),
    }),
  replaceTorrent: (body: {
    path: string;
    query: string;
    target_runtime_seconds?: number | null;
    candidate?: TorrentCandidate;
    magnet_uri?: string;
    kind?: 'movie' | 'episode';
    series_title?: string | null;
    season?: number | null;
    episode?: number | null;
  }) =>
    request<{ background: boolean }>('/api/review/replace-torrent', { method: 'POST', body: JSON.stringify(body) }),
  transfer: (path: string) => request('/api/review/transfer', { method: 'POST', body: JSON.stringify({ path }) }),

  masLibrary: async (includeEpisodes = false, rescan = false) => {
    type Library = { movies: MasMovie[]; shows: MasShow[] };
    const fresh = await request<Library>(`/api/mas/library?include_episodes=${includeEpisodes}&rescan=${rescan}`);
    if (includeEpisodes) remember(pagePaths.masLibrary, fresh);
    return fresh;
  },
  /** Match a library folder to a TMDB title by hand; ``tmdb_id: null`` goes back to the automatic match. */
  /** Movies & Shows review: German-dubbed releases the pass found (web/mas_releases.py). */
  animeGerman: () => request<AnimeGermanReview>('/api/anime/german'),
  animeGermanRefresh: () =>
    request<{ found: number; added: number; matched: number; descriptions: number }>('/api/anime/german/refresh', { method: 'POST' }),
  animeGermanDownload: (id: string, filmHome: FilmHome | null = null) =>
    request<{ id?: string; status?: string; replaces?: number; fills?: number; library?: 'anime' | 'movies' | 'review' }>(
      `/api/anime/german/${encodeURIComponent(id)}/download`,
      { method: 'POST', body: JSON.stringify({ film_home: filmHome }) },
    ),
  animeGermanPlan: (id: string) =>
    request<{ magnet: string; paths: string[]; missing: MagnetMissingEpisode[] }>(`/api/anime/german/${encodeURIComponent(id)}/plan`, { method: 'POST' }),
  animeGermanQueued: (id: string) => request<{ ok: boolean }>(`/api/anime/german/${encodeURIComponent(id)}/queued`, { method: 'POST' }),
  animeGermanDiscard: (ids: string[]) =>
    request<{ discarded: number }>('/api/anime/german/discard', { method: 'POST', body: JSON.stringify({ ids }) }),
  animeGermanReject: (ids: string[]) =>
    request<{ rejected: number }>('/api/anime/german/reject', { method: 'POST', body: JSON.stringify({ ids }) }),
  animeGermanLink: (ids: string[], anilistId: number) =>
    request<{ linked: number }>('/api/anime/german/link', { method: 'POST', body: JSON.stringify({ ids, anilist_id: anilistId }) }),
  masReview: () => request<MasReview>('/api/mas/review'),
  /** Ask the swarms of these review releases now: up to a few minutes. */
  swarmCheck: (review: 'mas' | 'anime' | 'qbittorrent', ids: string[]) =>
    request<{ checked: number; alive: number; silent: number }>('/api/swarm/check', { method: 'POST', body: JSON.stringify({ review, ids }) }),
  masReviewRefresh: () => request<{ found: number; added: number; matched: number }>('/api/mas/review/refresh', { method: 'POST' }),
  masReviewDownload: (id: string, how: { replace?: boolean; instead?: boolean } = {}) =>
    request<{ id?: string; status?: string }>(
      `/api/mas/review/${encodeURIComponent(id)}/download?replace=${how.replace ?? false}&instead=${how.instead ?? false}`, { method: 'POST' }),
  archive: () => request<ArchiveView>('/api/archive'),
  archiveDownload: (id: number, confirmed = false) => request<{ id?: string; status?: string }>(`/api/archive/${id}/download?confirmed=${confirmed}`, { method: 'POST' }),
  archiveAlternatives: (id: number) => request<{ releases: ArchiveAlternative[] }>(`/api/archive/${id}/alternatives`),
  archiveAlternativeDownload: (hash: string, confirmed = false) =>
    request<{ id?: string }>(`/api/archive/alternative/${encodeURIComponent(hash)}/download?confirmed=${confirmed}`, { method: 'POST' }),
  archiveCheck: (ids: number[]) => request<{ checked: number; alive: number }>('/api/archive/check', { method: 'POST', body: JSON.stringify({ ids }) }),
  archiveLost: () => request<{ entries: Array<Pick<ArchiveEntry, 'id' | 'release' | 'size' | 'seeds_state'> & { key: string; kind: ArchiveKind }> }>('/api/archive/lost'),
  archiveBackup: () => request<{ saved: number; places: string[]; bytes: number; problem: string | null }>('/api/archive/backup', { method: 'POST' }),
  archiveRestore: (file: File) =>
    request<{ added: number; torrents: number }>('/api/archive/restore', { method: 'POST', body: file, headers: { 'Content-Type': 'application/zip' } }),
  masUpgrades: () => request<Record<string, { releases: number; title: string }>>('/api/mas/upgrades'),
  masKept: () => request<{ files: MasKeptFile[] }>('/api/mas/kept'),
  masKeptRestore: (id: string) => request<{ restored: string[] }>(`/api/mas/kept/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  masKeptDelete: (id: string) => request<{ deleted: boolean }>(`/api/mas/kept/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  masReviewDiscard: (ids: string[]) =>
    request<{ discarded: number }>('/api/mas/review/discard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) }),
  masReviewLink: (ids: string[], kind: 'movie' | 'show', item: DiscoverItem) =>
    request<{ linked: number }>('/api/mas/review/link', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, kind, tmdb_id: item.tmdb_id, name: item.name, year: item.year, poster_url: item.poster_url }),
    }),
  /** Delete a Movies & Shows title from disk: the folders its files are in. */
  masLibraryDelete: (kind: 'movie' | 'show', key: string) =>
    request<{ deleted: string[]; size: number }>('/api/mas/library/delete', { method: 'POST', body: JSON.stringify({ kind, key }) }),
  masLibraryMatch: (body: { kind: 'movie' | 'show'; key: string; tmdb_id: number | null; name?: string; year?: number | null; poster_url?: string | null }) =>
    request<{ ok: boolean; renamed?: MasRenameResult }>('/api/mas/library/match', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  /** Put back the last rename a match made. */
  masLibraryRenameUndo: () => request<{ undone: number; skipped: string[] }>('/api/mas/library/rename/undo', { method: 'POST', body: '{}' }),
  serverContents: (rescan = false) =>
    request<{ movies: ServerTitle[]; shows: ServerTitle[]; anime: ServerTitle[]; manga?: ServerTitle[] }>(`/api/server/contents${rescan ? '?rescan=true' : ''}`),
  libraryMoves: () => request<{ moves: LibraryMove[] }>('/api/library/moves'),
  planLibraryMove: (source: string, targetRoot: string) =>
    request<LibraryMovePlan>('/api/library/moves/plan', { method: 'POST', body: JSON.stringify({ source, target_root: targetRoot }) }),
  startLibraryMove: (source: string, targetRoot: string) =>
    request<LibraryMove>('/api/library/moves', { method: 'POST', body: JSON.stringify({ source, target_root: targetRoot }) }),

  serverShow: (path: string) => request<{ path: string; seasons: ServerSeason[] }>(`/api/server/show?path=${encodeURIComponent(path)}`),
  renameServerItem: (kind: 'movie' | 'episode', path: string, title: string) =>
    request<{ renamed: boolean; kind: string; path: string; name: string; folder_renamed: boolean }>(
      '/api/server/rename',
      { method: 'POST', body: JSON.stringify({ kind, path, title }) },
    ),

  serverDirs: () => request<{ movie_dirs: string[]; show_dirs: string[]; anime_dirs: string[]; manga_dirs?: string[] }>('/api/server/dirs'),
  addServerDir: (kind: ServerDirKind, path: string) =>
    request<{ kind: string; dirs: string[] }>('/api/server/dirs', {
      method: 'POST',
      body: JSON.stringify({ kind, path }),
    }),
  removeServerDir: (kind: ServerDirKind, path: string) =>
    request<{ kind: string; dirs: string[] }>('/api/server/dirs', {
      method: 'DELETE',
      body: JSON.stringify({ kind, path }),
    }),

  updateStatus: () => request<UpdateStatus>('/api/update/status'),
  checkUpdate: () => request<UpdateStatus>('/api/update/check', { method: 'POST' }),
  applyUpdate: () => request<UpdateStatus>('/api/update/apply', { method: 'POST' }),

  settings: () => request<{ settings: SettingRow[] }>('/api/settings'),
  setSetting: (key: string, value: any) => request('/api/settings', { method: 'POST', body: JSON.stringify({ key, value }) }),
};

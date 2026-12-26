import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useKept, useOnChange } from '@/lib/kept';
import { ArrowUpToLine, ChevronDown, ChevronUp, CirclePause, CirclePlay, Download, Link2, Play, RefreshCw, ScrollText, Trash2, UploadCloud, X } from '@/icons';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, Spinner, cn } from '@zonsh/ui';
import { inBackground, toast } from '@/lib/toast';
import { api, pagePaths, recall, type QBittorrentItem, type TitleRow, type TorrentCandidate } from '@/lib/api';
import { jobParts, plainName } from '@/lib/job-title';
import { useEvery } from '@/lib/polling';
import { StatusTag } from '@/components/status-tag';
import { QueueBody, QueueDeleteDialog, QueueFilters, QueueHeader, QueueList, QueueOrder, QueuePager, QueueSelectionBar, RowAction, queueGroupRank, retryJobs, useQueueChips, useQueuePicks, useSettled, type QueueEntry, type QueueGroupKey } from '@/components/queue/queue-page';
import { formatBytes } from '@/lib/utils';
import { WaveformReview } from '@/components/review/waveform-review';
import { EMPTY_TORRENT_FILTERS, TorrentPicker, nullableNumber, titleWithYear, torrentContext, type TorrentFilters } from '@/components/review/torrent-picker';

// After a reload, the last answer this browser saw -- stale, so refreshed at once.
let queueRowsCache: TitleRow[] | null = recall<{ rows: TitleRow[] }>(pagePaths.titles)?.rows ?? null;
let queueRowsCachedAt = 0;

// --- ANSI colour rendering for job logs -----------------------------------
// The theme's inks, not the console's: its pastels are drawn for black. Blue, magenta and cyan mean nothing here but "a name".
const ANSI_INK = ['var(--muted-foreground)', 'var(--destructive)', 'var(--success)', 'var(--warning)', 'var(--info)', 'var(--info)', 'var(--info)', 'var(--foreground-soft)'];
const ANSI_FG: Record<number, string> = Object.fromEntries(ANSI_INK.flatMap((ink, n) => [[30 + n, ink], [90 + n, n === 7 ? 'var(--foreground)' : ink]]));

function ansi256(n: number): string {
  if (n < 16) return ANSI_FG[n < 8 ? 30 + n : 82 + n] ?? 'var(--foreground-soft)';
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const conv = (x: number) => (x ? 55 + x * 40 : 0);
  return `rgb(${conv(Math.floor(i / 36))},${conv(Math.floor((i % 36) / 6))},${conv(i % 6)})`;
}

/** A colour a program mixed itself, for a black console: in light the log's own ink. */
const onDark = (color: string) => `light-dark(var(--foreground-soft), ${color})`;

function AnsiLog({ text }: { text: string }) {
  const nodes: React.JSX.Element[] = [];
  let color: string | undefined;
  let bold = false;
  let key = 0;
  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  const push = (t: string) => {
    if (!t) return;
    nodes.push(
      <span key={key++} style={{ color, fontWeight: bold ? 600 : undefined }}>
        {t}
      </span>,
    );
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    push(text.slice(last, m.index));
    last = re.lastIndex;
    const codes = m[1].split(';').filter(Boolean).map(Number);
    if (codes.length === 0) {
      color = undefined;
      bold = false;
    }
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) {
        color = undefined;
        bold = false;
      } else if (c === 1) bold = true;
      else if (c === 22) bold = false;
      else if (c === 39) color = undefined;
      else if (ANSI_FG[c]) color = ANSI_FG[c];
      else if (c === 38 && codes[i + 1] === 5) {
        color = codes[i + 2] < 16 ? ansi256(codes[i + 2]) : onDark(ansi256(codes[i + 2]));
        i += 2;
      } else if (c === 38 && codes[i + 1] === 2) {
        color = onDark(`rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`);
        i += 4;
      }
    }
  }
  push(text.slice(last));
  return <>{nodes}</>;
}

// Strip machine-only protocol markers and Rich's wide level/timestamp padding
// so the log reads like a concise human activity feed instead of a firehose of
// identical progress lines.
const LOG_NOISE_RE = /BANKAI_(?:STAGE|PROGRESS)\b/;
// Wrapped continuations of a progress line (rich word-wraps them, so the
// leading BANKAI_PROGRESS token is on the previous line only).
const LOG_FRAGMENT_RE = /^(?:eta|speed|pct|status|downloaded)=/i;
function cleanLog(raw: string): string {
  const out: string[] = [];
  let lastKey = '';
  for (let line of raw.split('\n')) {
    if (LOG_NOISE_RE.test(line)) continue;
    // Collapse Rich's padded "[HH:MM:SS] INFO     msg" / "           INFO   msg"
    // gutter into a compact "HH:MM:SS  msg".
    line = line.replace(/^(\x1b\[[0-9;]*m)*\[(\d\d:\d\d:\d\d)\]\s+\w+\s+/, '$2  ');
    line = line.replace(/^(\x1b\[[0-9;]*m)*\s{6,}\w+\s{2,}/, '          ');
    const bare = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    // Drop wrapped progress fragments (eta=/speed=...) that would otherwise
    // spam the log, and collapse consecutive identical lines.
    if (bare && LOG_FRAGMENT_RE.test(bare)) continue;
    if (bare && bare === lastKey) continue;
    if (bare) lastKey = bare;
    out.push(line);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '');
}

/** The German stream and the HQ torrent a row came from, as two small links after its line. */
function SourceLinks({ r }: { r: TitleRow }) {
  const sources = [
    { label: 'DE', name: 'German stream', url: r.german_source_url, title: null as string | null },
    { label: 'HQ', name: 'HQ torrent', url: r.torrent_source_url, title: r.torrent_source_title },
  ].filter((source) => source.url);
  if (sources.length === 0) return null;
  return (
    <>
      {sources.map((source) => (
        <a
          key={source.label}
          href={source.url!}
          target='_blank'
          rel='noreferrer'
          onClick={(event) => event.stopPropagation()}
          title={`Open the ${source.name}${source.title ? `: ${source.title}` : ''}`}
          className='hit-touch text-foreground-soft underline decoration-field-edge underline-offset-2 hover:text-brand focus-ring'
        >
          {source.label}
        </a>
      ))}
    </>
  );
}

// A job's log (memoised, so the queue's refresh does not disturb the
// user's scroll position). Only auto-scrolls to the bottom when the user is
// already near it, so reading earlier lines isn't interrupted.
const LogPanel = memo(function LogPanel({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true); // default: stuck to the bottom (newest)
  const lastTopRef = useRef(0);
  const cleaned = useMemo(() => cleanLog(text), [text]);
  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    lastTopRef.current = el.scrollTop;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Default to the bottom and follow new output; if the user scrolled up to
    // read, keep their exact position instead of jumping.
    if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    else el.scrollTop = lastTopRef.current;
  }, [cleaned]);
  return (
    <pre
      ref={ref}
      onScroll={onScroll}
      className={cn('ansi-log max-h-72 overflow-auto bg-field-surface p-3 text-12 leading-relaxed text-foreground-soft', className)}
    >
      <AnsiLog text={cleaned || '(no output yet)'} />
    </pre>
  );
});

// Fixed set of statuses a row can be in.
type Status =
  | 'queued'
  | 'starting'
  | 'extracting'
  | 'downloading'
  | 'syncing'
  | 'remuxing'
  | 'waiting_action'
  | 'failed'
  | 'stopped'
  | 'cancelled'
  | 'review'
  | 'repacking'
  | 'approved'
  | 'transferring'
  | 'done'
  | 'deleted';

const STATUS_TONE: Record<Status, string> = {
  queued: 'text-foreground-soft',
  starting: 'text-starting',
  extracting: 'text-extract',
  downloading: 'text-torrent',
  syncing: 'text-info',
  remuxing: 'text-repack',
  waiting_action: 'text-warning',
  failed: 'text-destructive',
  stopped: 'text-warning',
  cancelled: 'text-muted-foreground',
  review: 'text-foreground',
  repacking: 'text-repack',
  approved: 'text-success',
  transferring: 'text-transfer',
  done: 'text-success',
  deleted: 'text-muted-foreground',
};

/** Where each status stands in the list. */
const STATUS_GROUP: Record<Status, QueueGroupKey> = {
  queued: 'waiting', starting: 'running', extracting: 'running', downloading: 'running', syncing: 'running', remuxing: 'running',
  waiting_action: 'asks', review: 'asks', approved: 'asks', repacking: 'running', transferring: 'running',
  failed: 'failed', stopped: 'failed', cancelled: 'failed', done: 'done', deleted: 'done',
};

function runningStatus(r: TitleRow): Status {
  const step = (r.step_label || '').toLocaleLowerCase();
  if (step.includes('extract')) return 'extracting';
  if (step.includes('torrent') || step.startsWith('download')) return 'downloading';
  if (step.includes('sync')) return 'syncing';
  if (step.includes('remux') || step.includes('write final')) return 'remuxing';
  return 'starting';
}

function rowStatus(r: TitleRow): Status {
  if (r.row_kind === 'job') {
    if (r.action_required) return 'waiting_action';
    if (r.pending) return 'queued';
    if (r.job_status === 'running') return runningStatus(r);
    if (r.job_status === 'failed' || r.job_status === 'error') return 'failed';
    if (r.job_status === 'stopped') return 'stopped';
    if (r.job_status === 'cancelled') return 'cancelled';
    if (r.job_status === 'deleted' || r.stage === 'deleted') return 'deleted';
    return 'done';
  }
  if (r.action_required) return 'waiting_action';
  if (r.pending) return 'queued';
  if (r.job_status === 'running') return runningStatus(r);
  if (r.job_status === 'failed' || r.job_status === 'error') return 'failed';
  if (r.job_status === 'stopped') return 'stopped';
  if (r.job_status === 'cancelled') return 'cancelled';
  if (r.stage === 'deleted') return 'deleted';
  if (r.stage === 'repacking' || r.repack_status === 'repacking') return 'repacking';
  if (r.transfer_status === 'transferring') return 'transferring';
  if (r.transfer_status === 'failed') return 'failed';
  if (r.stage === 'transferred' || r.transfer_status === 'done') return 'done';
  if (r.stage === 'approved') return 'approved';
  return 'review';
}

type SortCol = 'title' | 'type' | 'status' | 'progress' | 'created_at' | 'updated_at';
type SortDir = 'asc' | 'desc';

const QUEUE_PREFERENCES_KEY = 'bankai:queue-table-preferences';
const SORT_COLUMNS: Array<[SortCol, string]> = [['title', 'Title'], ['type', 'Film or show'], ['status', 'Status'], ['progress', 'Progress'], ['created_at', 'Added'], ['updated_at', 'Changed']];
const QUEUE_PAGE_SIZE = 100;

interface QueuePreferences {
  status: string;
  showCompleted: boolean;
  /** null: as the work goes. */
  order: SortCol | null;
  orderDir: SortDir;
}

function readQueuePreferences(): QueuePreferences {
  const fallback: QueuePreferences = { status: 'all', showCompleted: false, order: null, orderDir: 'asc' };
  try {
    const raw = localStorage.getItem(QUEUE_PREFERENCES_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as Partial<QueuePreferences>;
    return {
      status: typeof saved.status === 'string' && (saved.status === 'all' || saved.status in STATUS_TONE) ? saved.status : fallback.status,
      showCompleted: typeof saved.showCompleted === 'boolean' ? saved.showCompleted : fallback.showCompleted,
      order: SORT_COLUMNS.find(([key]) => key === saved.order)?.[0] ?? null,
      orderDir: saved.orderDir === 'desc' ? 'desc' : 'asc',
    };
  } catch {
    return fallback;
  }
}

// The statuses in the order work flows through them, for the chips; done and deleted are "completed".
const STATUS_ORDER: Status[] = [
  'queued', 'starting', 'extracting', 'downloading', 'syncing', 'remuxing', 'waiting_action', 'review',
  'repacking', 'approved', 'transferring', 'done', 'failed', 'stopped', 'cancelled', 'deleted',
];
const COMPLETED: ReadonlySet<Status> = new Set(['done', 'deleted']);
const CHIP_LABEL: Record<Status, string> = {
  queued: 'Queued', starting: 'Starting', extracting: 'Extracting', downloading: 'Downloading', syncing: 'Syncing',
  remuxing: 'Remuxing', waiting_action: 'Needs action', review: 'Review', repacking: 'Repacking', approved: 'Approved',
  transferring: 'Transferring', done: 'Done', failed: 'Failed', stopped: 'Stopped', cancelled: 'Cancelled', deleted: 'Deleted',
};
const chipLabel = (value: string) => CHIP_LABEL[value as Status] ?? value;

function progressOf(r: TitleRow): number {
  const s = rowStatus(r);
  if (s === 'transferring') return r.transfer_percent || 0;
  if (s === 'repacking') return r.repack_percent || 0;
  return ['starting', 'extracting', 'downloading', 'syncing', 'remuxing'].includes(s) ? r.overall_percent ?? 0 : -1;
}

/** How well the dub fits: only where it was laid under by hand or by ear, so on files, not jobs. */
function SyncTag({ r }: { r: TitleRow }) {
  if (r.row_kind !== 'library') return null;
  if (r.sync_user_approved || ['approved', 'transferred'].includes(r.stage || '')) {
    return <StatusTag variant='success' title='Approved, with this delay'>{r.delay_ms > 0 ? '+' : ''}{r.delay_ms} ms</StatusTag>;
  }
  if (r.duration_compatible === false) {
    return (
      <StatusTag variant='destructive' title='The German and the HQ length do not fit'>
        {r.duration_delta_seconds == null ? 'Lengths differ' : `${(Math.abs(r.duration_delta_seconds) / 60).toFixed(1)} min apart`}
      </StatusTag>
    );
  }
  const c = r.sync_confidence;
  if (c == null) return r.needs_sync_review ? <StatusTag variant='review' title='The automatic alignment did not decide'>Align by hand</StatusTag> : <StatusTag variant='muted'>Not aligned</StatusTag>;
  const [label, variant] = c >= 0.9 ? ['In sync', 'success'] as const : c >= 0.75 ? ['Nearly in sync', 'info'] as const : c >= 0.5 ? ['Needs tuning', 'warning'] as const : ['Out of sync', 'destructive'] as const;
  return <StatusTag variant={variant} title={`Sure to ${Math.round(c * 100)}%`}>{label}</StatusTag>;
}

/** A row of the list from a title's row, with its torrent's own progress and speed while that downloads. */
function entryOf(r: TitleRow, torrents: Array<{ id: string; item: QBittorrentItem }>): QueueEntry {
  const status = rowStatus(r);
  const parts = jobParts(r.title);
  const release = parts.release || r.torrent_source_title || null;
  const id = plainName(r.torrent_source_title || parts.release || '').slice(0, 40);
  const torrent = STATUS_GROUP[status] === 'running' && r.row_kind === 'job' && id ? torrents.find((other) => other.id.startsWith(id) || (other.id.length > 12 && id.startsWith(other.id)))?.item : undefined;
  const isJob = r.row_kind === 'job';
  return {
    id: r.id,
    group: STATUS_GROUP[status],
    name: parts.name,
    year: r.year ?? parts.year,
    part: parts.middle || null,
    release,
    poster: r.poster,
    state: chipLabel(status),
    tone: STATUS_TONE[status],
    step: r.step_label,
    percent: torrent ? torrent.progress * 100 : progressOf(r),
    kind: /show|episode|season/.test(r.kind) ? 'show' : 'film',
    fill: status === 'transferring' ? 'transfer' : status === 'repacking' ? 'repack' : 'job',
    speed: torrent?.dlspeed,
    secondsLeft: torrent?.eta,
    swarm: r.swarm ?? torrent?.swarm,
    position: r.queue_position,
    reason: r.reason ?? (status === 'waiting_action' ? 'No release fits the rules' : null),
    reasonDetail: r.reason_detail,
    updated: r.updated_at,
    added: r.created_at,
    tickable: isJob && Boolean(r.job_id),
    extra: (
      <>
        <SourceLinks r={r} />
        {!isJob && r.size ? <span>{formatBytes(r.size)}</span> : null}
        <SyncTag r={r} />
      </>
    ),
  };
}

export default function Library() {
  const [initialPreferences] = useState(readQueuePreferences);
  const [rows, setRows] = useState<TitleRow[]>(queueRowsCache ?? []);
  const [loading, setLoading] = useState(queueRowsCache == null);
  const [query, setQuery] = useKept('mas.queue.query', '');
  const filter = useSettled(query, 150);
  const [status, setStatus] = useState(initialPreferences.status);
  const [showCompleted, setShowCompleted] = useState(initialPreferences.showCompleted);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [order, setOrder] = useState<SortCol | null>(initialPreferences.order);
  const [orderDir, setOrderDir] = useState<SortDir>(initialPreferences.orderDir);
  const [page, setPage] = useKept('mas.queue.page', 0);
  const pageSize = QUEUE_PAGE_SIZE;
  const [logEntry, setLogEntry] = useState<TitleRow | null>(null);
  const [logs, setLogs] = useState<Record<string, string>>({});
  const [redoing, setRedoing] = useState<Set<string>>(new Set());
  const [queueBusy, setQueueBusy] = useState<Set<string>>(new Set());

  const [review, setReview] = useState<TitleRow | null>(null);
  const [del, setDel] = useState<TitleRow | null>(null);
  const [sourceRetry, setSourceRetry] = useState<TitleRow | null>(null);
  const [sourceUrl, setSourceUrl] = useState('');
  const [sourceRetryBusy, setSourceRetryBusy] = useState(false);
  const [torrentAction, setTorrentAction] = useState<TitleRow | null>(null);
  const [torrentCandidates, setTorrentCandidates] = useState<TorrentCandidate[]>([]);
  const [torrentLoading, setTorrentLoading] = useState(false);
  const [torrentFilters, setTorrentFilters] = useState<TorrentFilters>(EMPTY_TORRENT_FILTERS);
  const [torrentActionRuntime, setTorrentActionRuntime] = useState<number | null>(null);
  const [torrentReplacement, setTorrentReplacement] = useState<TitleRow | null>(null);
  const [replacementCandidates, setReplacementCandidates] = useState<TorrentCandidate[]>([]);
  const [replacementRuntime, setReplacementRuntime] = useState<number | null>(null);
  const [replacementLoading, setReplacementLoading] = useState(false);
  const [replacementBusy, setReplacementBusy] = useState(false);
  const [replacementFilters, setReplacementFilters] = useState<TorrentFilters>(EMPTY_TORRENT_FILTERS);
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  useEffect(() => {
    try {
      const preferences: QueuePreferences = { status, showCompleted, order, orderDir };
      localStorage.setItem(QUEUE_PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      /* localStorage may be unavailable in a locked-down browser. */
    }
  }, [status, showCompleted, order, orderDir]);

  async function load(silent = false) {
    if (loadInFlightRef.current) return loadInFlightRef.current;
    const task = (async () => {
      if (!silent) setLoading(true);
      try {
        const r = await api.titles();
        queueRowsCache = r.rows;
        queueRowsCachedAt = Date.now();
        setRows(r.rows);
      } catch (e: any) {
        if (!silent) toast.error(e.message);
      } finally {
        if (!silent) setLoading(false);
      }
    })();
    loadInFlightRef.current = task;
    try {
      await task;
    } finally {
      if (loadInFlightRef.current === task) loadInFlightRef.current = null;
    }
  }
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const refresh = async (initial: boolean) => {
      await load(initial ? queueRowsCache != null : true);
      if (!stopped) timer = window.setTimeout(() => void refresh(false), 5000);
    };
    // Cached rows paint immediately. Give navigation/rendering a moment before
    // the lazy refresh unless the cache is already old.
    const age = Date.now() - queueRowsCachedAt;
    timer = window.setTimeout(() => void refresh(true), queueRowsCache && age < 5000 ? 750 : 0);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  // Live-refresh the log in the modal so running jobs show
  // progress. LogPanel preserves scroll unless the user is at the bottom.
  useEffect(() => {
    const jobId = logEntry?.job_id;
    if (!jobId) return;
    let cancelled = false;
    const fetchLog = async () => {
      try {
        const res = await api.jobLog(jobId);
        if (!cancelled) setLogs((l) => ({ ...l, [jobId]: res.log || '(no log output)' }));
      } catch {
        /* keep the last log we have */
      }
    };
    let timer: number | undefined;
    const poll = async () => {
      await fetchLog();
      if (!cancelled) timer = window.setTimeout(() => void poll(), 3000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [logEntry?.job_id]);

  // The jobs' torrents, for their speed and time left; asked for only while something downloads.
  const [torrents, setTorrents] = useState<Array<{ id: string; item: QBittorrentItem }>>([]);
  const anyRunning = rows.some((r) => r.row_kind === 'job' && r.job_status === 'running');
  const askTorrents = useCallback(() => {
    void api.qbittorrentTorrents().then((answer) => setTorrents(answer.items.map((item) => ({ id: plainName(item.name), item }))), () => undefined);
  }, []);
  useEvery(askTorrents, 5_000, [], anyRunning);

  // Rows the title search and the completed switch let through: what the chips count.
  const matched = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return rows.filter((r) => (showCompleted || !COMPLETED.has(rowStatus(r))) && (!needle || `${titleWithYear(r)} ${r.torrent_source_title ?? ''}`.toLowerCase().includes(needle)));
  }, [rows, filter, showCompleted]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of matched) {
      const k = rowStatus(r);
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  }, [matched]);
  const groupCounts = useMemo(() => {
    const c: Partial<Record<QueueGroupKey, number>> = {};
    for (const [name, count] of Object.entries(counts)) {
      const group = STATUS_GROUP[name as Status];
      if (status === 'all' || status === name) c[group] = (c[group] ?? 0) + count;
    }
    return c;
  }, [counts, status]);
  const chips = useQueueChips(STATUS_ORDER, counts, status, chipLabel);

  const filtered = useMemo(() => {
    const list = matched.filter((e) => status === 'all' || rowStatus(e) === status);
    const dir = orderDir === 'asc' ? 1 : -1;
    const isShow = (r: TitleRow) => Number(r.kind === 'episode' || r.kind === 'show');
    list.sort((a, b) => {
      const groups = queueGroupRank(STATUS_GROUP[rowStatus(a)]) - queueGroupRank(STATUS_GROUP[rowStatus(b)]);
      if (groups) return groups;
      let d = 0;
      if (order === 'title') d = a.title.localeCompare(b.title);
      else if (order === 'type') d = isShow(a) - isShow(b);
      else if (order === 'status') d = STATUS_ORDER.indexOf(rowStatus(a)) - STATUS_ORDER.indexOf(rowStatus(b));
      else if (order === 'progress') d = progressOf(a) - progressOf(b);
      else if (order === 'created_at') d = (a.created_at ?? 0) - (b.created_at ?? 0);
      else if (order === 'updated_at') d = (a.updated_at ?? 0) - (b.updated_at ?? 0);
      if (d) return d * dir;
      // As the work goes: the line as it stands, the furthest first, otherwise the newest.
      if (a.queue_position != null && b.queue_position != null) return a.queue_position - b.queue_position;
      return progressOf(b) - progressOf(a) || (b.updated_at ?? 0) - (a.updated_at ?? 0);
    });
    return list;
  }, [matched, status, order, orderDir]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = useMemo(() => filtered.slice(safePage * pageSize, safePage * pageSize + pageSize), [filtered, safePage, pageSize]);
  useOnChange(() => {
    setPage(0);
  }, [filter, status, showCompleted, order, orderDir]);

  // Hiding completed rows while filtered to them would leave an empty table with no visible reason why.
  useEffect(() => {
    if (!showCompleted && COMPLETED.has(status as Status)) setStatus('all');
  }, [showCompleted, status]);

  // Only jobs tick: a library row is a file, and deleting files is its own button.
  const tickable = useMemo(() => pageRows.filter((r) => r.row_kind === 'job' && r.job_id), [pageRows]);
  const { picked, setPicked } = useQueuePicks(tickable.map((r) => r.id), [filter, status, showCompleted, safePage, order, orderDir]);
  const pickedRows = tickable.filter((r) => picked.has(r.id));
  const entries = useMemo(() => pageRows.map((r) => entryOf(r, torrents)), [pageRows, torrents]);

  function deletePicked() {
    const targets = pickedRows;
    setPicked(new Set());
    setConfirmDelete(false);
    const work = (async () => {
      const failed: string[] = [];
      // A few at a time: each delete may stop a process or remove a torrent.
      for (let start = 0; start < targets.length; start += 4) {
        const results = await Promise.allSettled(targets.slice(start, start + 4).map((r) => api.deleteJob(r.job_id!)));
        results.forEach((result, index) => {
          if (result.status === 'rejected') failed.push(targets[start + index].title);
        });
      }
      if (failed.length === targets.length) throw new Error(`none could be deleted: ${failed.slice(0, 3).join(', ')}`);
      return failed;
    })();
    void inBackground(work, {
      loading: `Deleting ${targets.length} job${targets.length === 1 ? '' : 's'}…`,
      success: (failed) => {
        const removed = targets.length - failed.length;
        return `${removed} job${removed === 1 ? '' : 's'} deleted`
          + (failed.length ? `, ${failed.length} could not be: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : '');
      },
    }).finally(() => void load(true)).catch(() => undefined);
  }

  async function openLogs(r: TitleRow) {
    setLogEntry(r);
    if (r.job_id && logs[r.job_id] === undefined) {
      setLogs((l) => ({ ...l, [r.job_id!]: 'Loading logs…' }));
      try {
        const res = await api.jobLog(r.job_id);
        setLogs((l) => ({ ...l, [r.job_id!]: res.log || '(no log output)' }));
      } catch (e: any) {
        setLogs((l) => ({ ...l, [r.job_id!]: `Failed to load log: ${e.message}` }));
      }
    }
  }

  async function transferOne(path: string) {
    try {
      await api.transfer(path);
      toast.success('Sending to server');
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  async function cancelJob(id: string) {
    try {
      await api.cancelJob(id);
      toast.success('Cancelled');
      load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  async function deleteJob(id: string) {
    try {
      const result = await api.deleteJob(id);
      if (!result.deleted) throw new Error('The job could not be removed');
      setRows((current) => {
        const next = current.filter((row) => row.job_id !== id && row.id !== id);
        queueRowsCache = next;
        return next;
      });
      toast.success('Removed');
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  async function redo(r: TitleRow) {
    // A queue row runs its own job again (a torrent download is no pipeline run to look up by title).
    const key = r.row_kind === 'job' && r.job_id ? r.job_id : r.path || r.title;
    setRedoing((s) => new Set(s).add(r.id));
    try {
      const res = await api.redoTitle(key);
      toast.success(`Re-running ${res.title}`);
      load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setRedoing((s) => {
        const n = new Set(s);
        n.delete(r.id);
        return n;
      });
    }
  }

  async function retryWithSource() {
    if (!sourceRetry?.job_id) return;
    const url = sourceUrl.trim();
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
    } catch {
      toast.error('Enter a valid HTTP or HTTPS source link.');
      return;
    }
    setSourceRetryBusy(true);
    try {
      await api.retryJobWithSource(sourceRetry.job_id, url);
      toast.success(`${sourceRetry.title} is retrying with the new German source.`);
      setSourceRetry(null);
      setSourceUrl('');
      await load(true);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSourceRetryBusy(false);
    }
  }

  async function openTorrentAction(r: TitleRow) {
    if (!r.job_id) return;
    setTorrentAction(r);
    setTorrentCandidates([]);
    setTorrentFilters(EMPTY_TORRENT_FILTERS);
    setTorrentLoading(true);
    try {
      const result = await api.torrentAction(r.job_id);
      setTorrentCandidates(result.candidates);
      setTorrentActionRuntime(result.target_runtime_seconds);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setTorrentLoading(false);
    }
  }

  async function stopJob(id: string) {
    try {
      await api.stopJob(id);
      toast.success('Stopped; it can go on later');
      load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  async function continueJob(id: string) {
    try {
      await api.continueJob(id);
      toast.success('Job continued');
      load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  async function forceJob(id: string) {
    setQueueBusy((current) => new Set(current).add(id));
    try {
      await api.forceJob(id);
      toast.success('Queued job started immediately');
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setQueueBusy((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  async function moveQueuedJob(r: TitleRow, position: number) {
    if (!r.job_id || r.queue_position == null) return;
    setQueueBusy((current) => new Set(current).add(r.id));
    try {
      await api.setJobPriority(r.job_id, position);
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setQueueBusy((current) => {
        const next = new Set(current);
        next.delete(r.id);
        return next;
      });
    }
  }

  async function chooseTorrent(candidate: TorrentCandidate) {
    if (!torrentAction?.job_id) return;
    setTorrentLoading(true);
    try {
      await api.chooseTorrent(torrentAction.job_id, candidate);
      toast.success('Going on with that release');
      setTorrentAction(null);
      load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setTorrentLoading(false);
    }
  }

  async function searchTorrentAction() {
    if (!torrentAction) return;
    setTorrentLoading(true);
    try {
      const context = torrentContext(torrentAction);
      const result = await api.torrentSearch(context.query, torrentActionRuntime, {
        kind: context.kind,
        seriesTitle: context.seriesTitle,
        season: context.season,
        episode: context.episode,
        minSeeders: nullableNumber(torrentFilters.minSeeders),
        maxSeeders: nullableNumber(torrentFilters.maxSeeders),
        minSizeGib: nullableNumber(torrentFilters.minSizeGib),
        maxSizeGib: nullableNumber(torrentFilters.maxSizeGib),
      });
      setTorrentCandidates(result.candidates);
      setTorrentFilters((current) => ({
        ...current,
        minSeeders: current.minSeeders || String(result.policy.min_seeders),
        minSizeGib: current.minSizeGib || String(result.policy.min_size_gib),
        maxSizeGib: current.maxSizeGib || String(result.policy.max_size_gib),
      }));
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setTorrentLoading(false);
    }
  }

  async function chooseTorrentMagnet(magnet: string) {
    if (!torrentAction?.job_id) return;
    setTorrentLoading(true);
    try {
      await api.chooseTorrentMagnet(torrentAction.job_id, magnet, torrentAction.title);
      toast.success('Going on with that release');
      setTorrentAction(null);
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setTorrentLoading(false);
    }
  }

  async function openTorrentReplacement(r: TitleRow) {
    if (!r.path) return;
    setTorrentReplacement(r);
    setReplacementCandidates([]);
    setReplacementFilters(EMPTY_TORRENT_FILTERS);
    setReplacementRuntime(null);
    setReplacementLoading(true);
    let runtime: number | null = null;
    try {
      const media = await api.mediaInfo(r.path);
      runtime = media.audio_tracks.find((track) => track.is_german)?.duration ?? media.duration ?? null;
      setReplacementRuntime(runtime);
    } catch {
      // Runtime ranking is an enhancement; torrent selection still works
      // without it when probing a partially written file fails.
    }
    try {
      const context = torrentContext(r);
      const result = await api.torrentSearch(context.query, runtime, {
        kind: context.kind,
        seriesTitle: context.seriesTitle,
        season: context.season,
        episode: context.episode,
      });
      setReplacementCandidates(result.candidates);
      setReplacementFilters((current) => ({
        ...current,
        minSeeders: String(result.policy.min_seeders),
        minSizeGib: String(result.policy.min_size_gib),
        maxSizeGib: String(result.policy.max_size_gib),
      }));
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplacementLoading(false);
    }
  }

  async function searchReplacementTorrents() {
    if (!torrentReplacement) return;
    setReplacementLoading(true);
    try {
      const context = torrentContext(torrentReplacement);
      const result = await api.torrentSearch(context.query, replacementRuntime, {
        kind: context.kind,
        seriesTitle: context.seriesTitle,
        season: context.season,
        episode: context.episode,
        minSeeders: nullableNumber(replacementFilters.minSeeders),
        maxSeeders: nullableNumber(replacementFilters.maxSeeders),
        minSizeGib: nullableNumber(replacementFilters.minSizeGib),
        maxSizeGib: nullableNumber(replacementFilters.maxSizeGib),
      });
      setReplacementCandidates(result.candidates);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplacementLoading(false);
    }
  }

  async function startTorrentReplacement(candidate?: TorrentCandidate, magnet?: string) {
    if (!torrentReplacement?.path) return;
    setReplacementBusy(true);
    try {
      const context = torrentContext(torrentReplacement);
      await api.replaceTorrent({
        path: torrentReplacement.path,
        query: context.query,
        target_runtime_seconds: replacementRuntime,
        candidate,
        magnet_uri: magnet || undefined,
        kind: context.kind,
        series_title: context.seriesTitle,
        season: context.season,
        episode: context.episode,
      });
      toast.success(candidate || magnet ? 'Selected torrent is downloading in the background' : 'Automatic torrent replacement started');
      setTorrentReplacement(null);
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplacementBusy(false);
    }
  }

  /** What a row is there for (always shown), and the rest of what can be done with it. */
  function actionsOf(r: TitleRow) {
    const isLib = r.row_kind === 'library';
    const isJob = r.row_kind === 'job';
    const id = r.job_id;
    const failed = ['failed', 'error', 'cancelled'].includes(r.job_status || '');
    const at = r.queue_position ?? 1;
    const last = at >= (r.queue_total ?? 0);
    const moving = queueBusy.has(r.id);
    const rerunActive = r.pending || ['queued', 'running', 'stopped'].includes(r.job_status || '');
    const locked = r.stage === 'repacking' || r.repack_status === 'repacking' || r.transfer_status === 'transferring';
    const reviewed = r.sync_user_approved || ['approved', 'transferred'].includes(r.stage || '');
    const redoing_ = redoing.has(r.id);
    return {
      main: (
        <>
          {r.action_required && <Button size='sm' variant='secondary' onClick={() => openTorrentAction(r)}><Download data-icon='inline-start' /> Pick a release</Button>}
          {isLib && !rerunActive && !reviewed && <Button size='sm' variant='secondary' disabled={locked} onClick={() => setReview(r)}><Play data-icon='inline-start' /> Review</Button>}
          {isLib && (r.stage === 'approved' || r.transfer_status === 'failed') && (
            <Button size='sm' variant='secondary' disabled={locked} onClick={() => transferOne(r.path!)}><UploadCloud data-icon='inline-start' /> {r.transfer_status === 'failed' ? 'Transfer again' : 'Transfer'}</Button>
          )}
          {id && r.job_status === 'stopped' && <Button size='sm' variant='secondary' onClick={() => continueJob(id)}><CirclePlay data-icon='inline-start' /> Go on</Button>}
          {isJob && failed && (
            <Button size='sm' variant='secondary' disabled={redoing_ || rerunActive} onClick={() => redo(r)}>{redoing_ ? <Spinner className='size-3.5' /> : <RefreshCw data-icon='inline-start' />} Retry</Button>
          )}
        </>
      ),
      actions: (
        <>
          {id && r.pending && (
            <>
              <RowAction label='To the front' icon={<ArrowUpToLine />} disabled={moving || at <= 1} onClick={() => moveQueuedJob(r, 1)} />
              <RowAction label='Earlier' icon={<ChevronUp />} disabled={moving || at <= 1} onClick={() => moveQueuedJob(r, at - 1)} />
              <RowAction label='Later' icon={<ChevronDown />} disabled={moving || last} onClick={() => moveQueuedJob(r, at + 1)} />
              <RowAction label='Start now, over the limit' icon={<CirclePlay />} busy={queueBusy.has(id)} disabled={queueBusy.has(id)} onClick={() => forceJob(id)} />
            </>
          )}
          {isLib && !rerunActive && reviewed && <RowAction label='Open the review' icon={<Play />} disabled={locked} onClick={() => setReview(r)} />}
          {isLib && <RowAction label='Another release' icon={<Download />} disabled={locked} onClick={() => openTorrentReplacement(r)} />}
          {isJob && r.kind === 'movie' && ['failed', 'cancelled'].includes(r.job_status || '') && (
            <RowAction label='Retry with another German source' icon={<Link2 />} onClick={() => { setSourceRetry(r); setSourceUrl(r.german_source_url ?? ''); }} />
          )}
          {!(isJob && failed) && !rerunActive && <RowAction label='Run again' icon={<RefreshCw />} busy={redoing_} disabled={redoing_ || locked} onClick={() => redo(r)} />}
          {id && <RowAction label='Log' icon={<ScrollText />} onClick={() => openLogs(r)} />}
          {id && r.job_status === 'running' && <RowAction label='Stop; it can go on later' icon={<CirclePause />} onClick={() => stopJob(id)} />}
          {id && r.pending && <RowAction label='Cancel' icon={<X />} onClick={() => cancelJob(id)} />}
          {id && isJob && (failed || r.job_status === 'stopped') && <RowAction label='Remove' icon={<Trash2 />} danger onClick={() => deleteJob(id)} />}
          {isLib && <RowAction label='Delete the file' icon={<Trash2 />} danger disabled={locked} onClick={() => setDel(r)} />}
        </>
      ),
    };
  }

  async function doDelete() {
    if (!del?.path) return;
    try {
      await api.deleteFile(del.path);
      toast.success('Deleted');
      setDel(null);
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  const byId = new Map(pageRows.map((r) => [r.id, r]));
  return (
    <div className='flex flex-col gap-3'>
      <QueueHeader
        filters={<QueueFilters query={query} onQuery={setQuery} chips={chips} status={status} onStatus={setStatus} what='Films & shows jobs' />}
        showCompleted={showCompleted}
        onShowCompleted={setShowCompleted}
        completedLabel='Films & shows jobs'
        loading={loading}
        onRefresh={() => void load()}
      >
        <QueueOrder value={order} dir={orderDir} options={SORT_COLUMNS} onChange={(value, dir) => { setOrder(value); setOrderDir(dir); }} />
      </QueueHeader>

      <QueueBody
        loading={loading}
        empty={filtered.length === 0}
        what='Films & shows'
        filtered={filter.trim() !== '' || status !== 'all'}
        onClearFilters={() => {
          setQuery('');
          setStatus('all');
        }}
      >
        <QueueList entries={entries} counts={groupCounts} picked={picked} onPicked={setPicked} row={(entry) => actionsOf(byId.get(entry.id)!)} />
      </QueueBody>

      <QueueSelectionBar
        count={pickedRows.length}
        onDelete={() => setConfirmDelete(true)}
        onClear={() => setPicked(new Set())}
        retryable={pickedRows.filter((r) => r.job_status === 'failed').length}
        onRetry={() => {
          const failed = pickedRows.filter((r) => r.job_status === 'failed' && r.job_id).map((r) => ({ id: r.job_id!, title: r.title }));
          setPicked(new Set());
          retryJobs(failed, (id) => api.retryJob(id), () => void load(true));
        }}
      />

      <QueueDeleteDialog
        open={confirmDelete}
        titles={pickedRows.map((r) => { const { name, middle } = jobParts(r.title); return [name, r.year, middle].filter(Boolean).join(' '); })}
        running={pickedRows.filter((r) => r.job_status === 'running').length}
        description='Their torrents leave qBittorrent too, unless another job needs one. Files in the library stay.'
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => deletePicked()}
      />

      <QueuePager page={safePage} pageSize={pageSize} total={filtered.length} loading={loading} onPage={setPage} />

      <Dialog open={!!logEntry} onOpenChange={(open) => !open && setLogEntry(null)}>
        <DialogContent size='xl' className='max-h-[86vh] max-w-5xl'>
          <DialogHeader>
            <DialogTitle>{logEntry ? jobParts(logEntry.title).name : 'Log'}</DialogTitle>
          </DialogHeader>
          <LogPanel
            text={logEntry?.job_id ? logs[logEntry.job_id] ?? 'Loading…' : 'No log.'}
            className='max-h-none min-h-64 flex-1'
          />
        </DialogContent>
      </Dialog>

      {/* Delete confirm */}
      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent size='default'>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the file for good?</AlertDialogTitle>
            <AlertDialogDescription className='font-mono [overflow-wrap:anywhere]'>{del?.name}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setDel(null)}>
              Cancel
            </Button>
            <Button variant='destructive' onClick={doDelete}>
              <Trash2 data-icon='inline-start' /> Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={!!sourceRetry}
        onOpenChange={(open) => {
          if (!open && !sourceRetryBusy) {
            setSourceRetry(null);
            setSourceUrl('');
          }
        }}
      >
        <DialogContent size='sm' data-confirm className='max-w-xl'>
          <DialogHeader>
            <DialogTitle>Another German source for {sourceRetry ? jobParts(sourceRetry.title).name : ''}</DialogTitle>
          </DialogHeader>
          <Input
            aria-label='Link to the German video'
            value={sourceUrl}
            onChange={(event) => setSourceUrl(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && void retryWithSource()}
            placeholder='https://voe.sx/e/…'
            autoFocus
          />
          <DialogFooter>
            <Button variant='secondary' onClick={() => setSourceRetry(null)} disabled={sourceRetryBusy}>Cancel</Button>
            <Button onClick={() => void retryWithSource()} disabled={sourceRetryBusy || !sourceUrl.trim()}>
              {sourceRetryBusy ? <Spinner className='size-3.5' /> : <RefreshCw data-icon='inline-start' />} Retry
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!torrentAction} onOpenChange={(open) => !open && setTorrentAction(null)}>
        <DialogContent size='xl' className='max-h-[88vh] max-w-7xl'>
          <DialogHeader>
            <DialogTitle>A release for {torrentAction ? jobParts(torrentAction.title).name : ''}</DialogTitle>
          </DialogHeader>
          <TorrentPicker
            filters={torrentFilters}
            onChange={setTorrentFilters}
            onSearch={searchTorrentAction}
            onMagnet={chooseTorrentMagnet}
            onSelect={chooseTorrent}
            candidates={torrentCandidates}
            searching={torrentLoading}
            busy={torrentLoading}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!torrentReplacement}
        onOpenChange={(open) => {
          if (!open && !replacementBusy) setTorrentReplacement(null);
        }}
      >
        <DialogContent size='xl' className='max-h-[88vh] max-w-7xl'>
          <DialogHeader>
            <DialogTitle>New video for {torrentReplacement?.title}, German audio kept</DialogTitle>
          </DialogHeader>
          <TorrentPicker
            filters={replacementFilters}
            onChange={setReplacementFilters}
            onSearch={searchReplacementTorrents}
            onMagnet={(magnet) => startTorrentReplacement(undefined, magnet)}
            onSelect={startTorrentReplacement}
            onAuto={() => void startTorrentReplacement()}
            candidates={replacementCandidates}
            searching={replacementLoading}
            busy={replacementBusy}
          />
        </DialogContent>
      </Dialog>

      {/* Review studio */}
      {review && review.path && (
        <WaveformReview
          entry={review}
          onClose={() => {
            setReview(null);
            // The current table is already mounted and usable behind Review.
            // Reconcile it invisibly instead of replacing it with a skeleton.
            void load(true);
          }}
        />
      )}
    </div>
  );
}

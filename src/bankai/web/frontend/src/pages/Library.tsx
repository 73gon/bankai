import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Library as LibraryIcon, Trash2, Play, Loader2, UploadCloud, X, RefreshCw, Film, ChevronUp, ChevronDown, ScrollText, Download, CirclePause, CirclePlay, Link2 } from 'lucide-react';
import { inBackground, toast } from '@/lib/toast';
import { api, pagePaths, recall, type TitleRow, type TorrentCandidate } from '@/lib/api';
import { Button } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@zonsh/ui';
import { POSTER_IMG, posterSources } from '@/lib/posters';
import { Tabs, TabsList, TabsTab, TabsPanel } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { StatusTag } from '@/components/status-tag';
import { SortHeader } from '@/components/sort-header';
import { QueueBody, QueueDeleteDialog, QueueFilters, QueueHeader, QueuePager, QueueProgress, QueueSelectionBar, QueueTick, retryJobs, formatQueueTime, useQueueChips, useQueuePicks, useSettled } from '@/components/queue/queue-page';
import { formatBytes } from '@/lib/utils';
import { cn } from '@zonsh/ui';
import { WaveformReview } from '@/components/review/waveform-review';
import { EMPTY_TORRENT_FILTERS, EmptyNote, nullableNumber, titleWithYear, TorrentCandidateTable, torrentContext, type TorrentFilters, TorrentPickerTools } from '@/components/review/torrent-picker';

// After a reload, the last answer this browser saw -- stale, so refreshed at once.
let queueRowsCache: TitleRow[] | null = recall<{ rows: TitleRow[] }>(pagePaths.titles)?.rows ?? null;
let queueRowsCachedAt = 0;

// --- ANSI colour rendering for job logs -----------------------------------
const ANSI_FG: Record<number, string> = {
  30: '#6b7280',
  31: '#f87171',
  32: '#4ade80',
  33: '#fbbf24',
  34: '#60a5fa',
  35: '#e879f9',
  36: '#22d3ee',
  37: '#e5e7eb',
  90: '#9ca3af',
  91: '#fca5a5',
  92: '#86efac',
  93: '#fde047',
  94: '#93c5fd',
  95: '#f0abfc',
  96: '#67e8f9',
  97: '#ffffff',
};

function ansi256(n: number): string {
  if (n < 16) return ANSI_FG[n < 8 ? 30 + n : 82 + n] ?? '#d1d5db';
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const conv = (x: number) => (x ? 55 + x * 40 : 0);
  return `rgb(${conv(Math.floor(i / 36))},${conv(Math.floor((i % 36) / 6))},${conv(i % 6)})`;
}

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
        color = ansi256(codes[i + 2]);
        i += 2;
      } else if (c === 38 && codes[i + 1] === 2) {
        color = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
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
    <span className='flex shrink-0 items-center gap-1'>
      {sources.map((source) => (
        <a
          key={source.label}
          href={source.url!}
          target='_blank'
          rel='noreferrer'
          onClick={(event) => event.stopPropagation()}
          title={`Open the ${source.name}${source.title ? `: ${source.title}` : ''}`}
          className='rounded-item px-1 font-mono text-[0.65rem] text-foreground-soft ring-1 ring-border hover:text-foreground focus-ring'
        >
          {source.label}
        </a>
      ))}
    </span>
  );
}

// the user's scroll position). Only auto-scrolls to the bottom when the user is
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
      className={cn('ansi-log max-h-72 overflow-auto rounded-md bg-black/60 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground', className)}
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

const STATUS_VARIANT: Record<Status, 'queue' | 'starting' | 'extract' | 'torrent' | 'muted' | 'info' | 'destructive' | 'warning' | 'success' | 'review' | 'transfer' | 'repack'> = {
  queued: 'queue',
  starting: 'starting',
  extracting: 'extract',
  downloading: 'torrent',
  syncing: 'info',
  remuxing: 'repack',
  waiting_action: 'warning',
  failed: 'destructive',
  stopped: 'warning',
  cancelled: 'warning',
  review: 'review',
  repacking: 'repack',
  approved: 'success',
  transferring: 'transfer',
  done: 'success',
  deleted: 'muted',
};

const STATUS_LABEL: Record<Status, string> = {
  queued: 'Queued',
  starting: 'Starting',
  extracting: 'Extracting stream audio',
  downloading: 'Downloading torrent',
  syncing: 'Syncing audio',
  remuxing: 'Writing final MKV',
  waiting_action: 'Waiting for action',
  failed: 'Failed',
  stopped: 'Stopped',
  cancelled: 'Cancelled',
  review: 'Review',
  repacking: 'Repacking',
  approved: 'Approved',
  transferring: 'Transferring',
  done: 'Done',
  deleted: 'Deleted',
};

function runningStatus(r: TitleRow): Status {
  const step = (r.step_label || '').toLocaleLowerCase();
  if (step.includes('extract')) return 'extracting';
  if (step.includes('torrent') || step.includes('download hq')) return 'downloading';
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

function statusRank(r: TitleRow): number {
  if (r.row_kind === 'job') {
    if (r.action_required) return 0;
    if (r.job_status === 'running') return 0;
    if (r.pending) return 1;
    if (r.job_status === 'failed' || r.job_status === 'error') return 2;
    return 3;
  }
  if (r.action_required || r.job_status === 'running') return 0;
  if (r.pending) return 1;
  if (r.job_status === 'failed' || r.job_status === 'error') return 2;
  if (r.stage === 'repacking' || r.repack_status === 'repacking') return 4;
  if (r.stage === 'review') return 4;
  if (r.stage === 'approved') return 5;
  return 6; // transferred
}

type SortCol = 'title' | 'type' | 'status' | 'progress' | 'created_at' | 'updated_at';
type SortDir = 'asc' | 'desc';

const QUEUE_PREFERENCES_KEY = 'bankai:queue-table-preferences';
const SORT_COLUMNS: SortCol[] = ['title', 'type', 'status', 'progress', 'created_at', 'updated_at'];
const QUEUE_PAGE_SIZE = 100;

interface QueuePreferences {
  status: string;
  showCompleted: boolean;
  sortCol: SortCol;
  sortDir: SortDir;
}

function readQueuePreferences(): QueuePreferences {
  const fallback: QueuePreferences = { status: 'all', showCompleted: false, sortCol: 'created_at', sortDir: 'desc' };
  try {
    const raw = localStorage.getItem(QUEUE_PREFERENCES_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as Partial<QueuePreferences>;
    return {
      status: typeof saved.status === 'string' && (saved.status === 'all' || saved.status in STATUS_LABEL) ? saved.status : fallback.status,
      showCompleted: typeof saved.showCompleted === 'boolean' ? saved.showCompleted : fallback.showCompleted,
      sortCol: SORT_COLUMNS.includes(saved.sortCol as SortCol) ? (saved.sortCol as SortCol) : fallback.sortCol,
      sortDir: saved.sortDir === 'asc' || saved.sortDir === 'desc' ? saved.sortDir : fallback.sortDir,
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

/** The bar for a row at work: the pipeline's own progress, a transfer's or a repack's bytes. */
function RowProgress({ r }: { r: TitleRow }) {
  const s = rowStatus(r);
  if (s === 'transferring') return <QueueProgress percent={r.transfer_percent} label='Transfer' tone='transfer' />;
  if (s === 'repacking') return <QueueProgress percent={r.repack_percent} label={r.repack_kind === 'torrent' ? 'Torrent' : 'Repack'} tone='repack' />;
  if (['starting', 'extracting', 'downloading', 'syncing', 'remuxing'].includes(s)) {
    return <QueueProgress percent={r.overall_percent} swarm={r.swarm} />;
  }
  return <span className='text-muted-foreground'>—</span>;
}

function progressOf(r: TitleRow): number {
  const s = rowStatus(r);
  if (s === 'transferring') return r.transfer_percent || 0;
  if (s === 'repacking') return r.repack_percent || 0;
  return ['starting', 'extracting', 'downloading', 'syncing', 'remuxing'].includes(s) ? r.overall_percent ?? 0 : -1;
}

function dateTimeLabel(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  // German format, 24h clock: DD.MM.YYYY HH:mm
  return d.toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function Library() {
  const [initialPreferences] = useState(readQueuePreferences);
  const [rows, setRows] = useState<TitleRow[]>(queueRowsCache ?? []);
  const [loading, setLoading] = useState(queueRowsCache == null);
  const [query, setQuery] = useState('');
  const filter = useSettled(query, 150);
  const [status, setStatus] = useState(initialPreferences.status);
  const [showCompleted, setShowCompleted] = useState(initialPreferences.showCompleted);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [sortCol, setSortCol] = useState<SortCol>(initialPreferences.sortCol);
  const [sortDir, setSortDir] = useState<SortDir>(initialPreferences.sortDir);
  const [page, setPage] = useState(0);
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
  const [replacementMode, setReplacementMode] = useState<'auto' | 'manual'>('manual');
  const [replacementCandidates, setReplacementCandidates] = useState<TorrentCandidate[]>([]);
  const [replacementRuntime, setReplacementRuntime] = useState<number | null>(null);
  const [replacementLoading, setReplacementLoading] = useState(false);
  const [replacementBusy, setReplacementBusy] = useState(false);
  const [replacementFilters, setReplacementFilters] = useState<TorrentFilters>(EMPTY_TORRENT_FILTERS);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const restoreScrollRef = useRef<number | null>(null);
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  useEffect(() => {
    try {
      const preferences: QueuePreferences = { status, showCompleted, sortCol, sortDir };
      localStorage.setItem(QUEUE_PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      /* localStorage may be unavailable in a locked-down browser. */
    }
  }, [status, showCompleted, sortCol, sortDir]);

  async function load(silent = false, preserveScroll = false) {
    if (preserveScroll) restoreScrollRef.current = tableScrollRef.current?.scrollTop ?? null;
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

  function typeLabel(r: TitleRow): string {
    if (r.kind === 'episode' || r.kind === 'show') return 'Show';
    return 'Movie';
  }

  // Rows the title search and the completed switch let through: what the chips count.
  const matched = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return rows.filter((r) => (showCompleted || !COMPLETED.has(rowStatus(r))) && (!needle || titleWithYear(r).toLowerCase().includes(needle)));
  }, [rows, filter, showCompleted]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of matched) {
      const k = rowStatus(r);
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  }, [matched]);
  const chips = useQueueChips(STATUS_ORDER, counts, status, chipLabel);

  const filtered = useMemo(() => {
    const list = matched.filter((e) => status === 'all' || rowStatus(e) === status);
    const dir = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      let d = 0;
      if (sortCol === 'title') d = a.title.localeCompare(b.title);
      else if (sortCol === 'type') d = typeLabel(a).localeCompare(typeLabel(b));
      else if (sortCol === 'status') d = statusRank(a) - statusRank(b);
      else if (sortCol === 'progress') d = progressOf(a) - progressOf(b);
      else if (sortCol === 'created_at') d = (a.created_at ?? 0) - (b.created_at ?? 0);
      else d = (a.updated_at ?? 0) - (b.updated_at ?? 0);
      if (d === 0) d = (a.created_at ?? 0) - (b.created_at ?? 0);
      return d * dir;
    });
    return list;
  }, [matched, status, sortCol, sortDir]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = useMemo(() => filtered.slice(safePage * pageSize, safePage * pageSize + pageSize), [filtered, safePage, pageSize]);
  useEffect(() => {
    setPage(0);
  }, [filter, status, showCompleted, sortCol, sortDir]);

  // Hiding completed rows while filtered to them would leave an empty table with no visible reason why.
  useEffect(() => {
    if (!showCompleted && COMPLETED.has(status as Status)) setStatus('all');
  }, [showCompleted, status]);

  // Only jobs tick: a library row is a file, and deleting files is its own button.
  const tickable = useMemo(() => pageRows.filter((r) => r.row_kind === 'job' && r.job_id), [pageRows]);
  const { picked, setPicked, pick } = useQueuePicks(tickable.map((r) => r.id), [filter, status, showCompleted, safePage, sortCol, sortDir]);
  const pickedRows = tickable.filter((r) => picked.has(r.id));
  const allPicked = tickable.length > 0 && pickedRows.length === tickable.length;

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
          + (failed.length ? ` · ${failed.length} could not be: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : '');
      },
    }).finally(() => void load(true, true)).catch(() => undefined);
  }

  function sortBy(col: SortCol) {
    if (sortCol === col) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortCol(col);
      setSortDir(col === 'title' || col === 'type' ? 'asc' : 'desc');
    }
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

  useLayoutEffect(() => {
    if (restoreScrollRef.current == null || !tableScrollRef.current) return;
    tableScrollRef.current.scrollTop = restoreScrollRef.current;
    restoreScrollRef.current = null;
  }, [rows]);

  async function transferOne(path: string) {
    try {
      await api.transfer(path);
      toast.success('Sending to server');
      await load(true, true);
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
    const savedScroll = tableScrollRef.current?.scrollTop ?? null;
    try {
      const result = await api.deleteJob(id);
      if (!result.deleted) throw new Error('The job could not be removed');
      setRows((current) => {
        const next = current.filter((row) => row.job_id !== id && row.id !== id);
        queueRowsCache = next;
        return next;
      });
      restoreScrollRef.current = savedScroll;
      toast.success('Removed');
      await load(true, true);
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
      await load(true, true);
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
      toast.success('Job stopped — it can be continued later');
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
      await load(true, true);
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

  async function moveQueuedJob(r: TitleRow, delta: number) {
    if (!r.job_id || r.queue_position == null) return;
    setQueueBusy((current) => new Set(current).add(r.id));
    try {
      await api.setJobPriority(r.job_id, r.queue_position + delta);
      await load(true, true);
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
      toast.success('Torrent selected — pipeline resumed');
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
      toast.success('Magnet added — pipeline resumed');
      setTorrentAction(null);
      await load(true, true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setTorrentLoading(false);
    }
  }

  async function openTorrentReplacement(r: TitleRow) {
    if (!r.path) return;
    setTorrentReplacement(r);
    setReplacementMode('manual');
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
      await load(true, true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplacementBusy(false);
    }
  }

  function SyncCell({ r }: { r: TitleRow }) {
    if (r.row_kind !== 'library') return <span className='text-foreground'>—</span>;
    if (r.sync_user_approved || ['approved', 'transferred'].includes(r.stage || '')) {
      const appliedDelay = `${r.delay_ms > 0 ? '+' : ''}${r.delay_ms} ms`;
      return (
        <StatusTag variant='success' title={`Approved by you with an applied delay of ${appliedDelay}.`}>
          Spot on · {appliedDelay}
        </StatusTag>
      );
    }
    if (r.duration_compatible === false) {
      const minutes = r.duration_delta_seconds == null ? null : Math.abs(r.duration_delta_seconds) / 60;
      return (
        <StatusTag
          variant='destructive'
          title={minutes == null ? 'German and HQ runtimes are incompatible.' : `German and HQ runtimes differ by ${minutes.toFixed(1)} minutes.`}
        >
          Out of sync
        </StatusTag>
      );
    }
    const c = r.sync_confidence;
    if (c == null) {
      if (r.needs_sync_review)
        return (
          <StatusTag variant='review' title='Automatic alignment was inconclusive — open Review.'>
            Manual review
          </StatusTag>
        );
      return (
        <StatusTag variant='muted' title='No automatic audio sync was applied.'>
          Not analyzed
        </StatusTag>
      );
    }
    const pct = Math.round(c * 100);
    const acc =
      c >= 0.9
        ? { label: 'Spot on', variant: 'success' as const }
        : c >= 0.75
          ? { label: 'Nearly synced', variant: 'info' as const }
          : c >= 0.5
            ? { label: 'Needs tuning', variant: 'warning' as const }
            : { label: 'Out of sync', variant: 'destructive' as const };
    return (
      <StatusTag variant={acc.variant} title={`Automatic sync confidence ${pct}%`}>
        {acc.label}
      </StatusTag>
    );
  }

  function Poster({ r }: { r: TitleRow }) {
    if (r.poster) return <img {...posterSources(r.poster)} {...POSTER_IMG} alt='' className='aspect-[2/3] w-8 shrink-0 rounded object-cover' />;
    return (
      <div className='flex aspect-[2/3] w-8 shrink-0 items-center justify-center rounded bg-secondary/60'>
        {r.kind === 'episode' ? <LibraryIcon className='h-4 w-4 text-muted-foreground' /> : <Film className='h-4 w-4 text-muted-foreground' />}
      </div>
    );
  }

  function RowView({ r }: { r: TitleRow }) {
    const isLib = r.row_kind === 'library';
    const isJob = r.row_kind === 'job';
    const canCancel = !!r.job_id && r.pending;
    const canForce = !!r.job_id && r.pending;
    const canStop = !!r.job_id && r.job_status === 'running';
    const canContinue = !!r.job_id && r.job_status === 'stopped';
    const canDelete = isJob && ['failed', 'error', 'cancelled', 'stopped'].includes(r.job_status || '');
    const canReplaceSource =
      isJob && r.kind === 'movie' && ['failed', 'cancelled'].includes(r.job_status || '');
    const rerunActive =
      r.pending || ['queued', 'running', 'stopped'].includes(r.job_status || '');
    const status = rowStatus(r);
    const isRepacking = r.stage === 'repacking' || r.repack_status === 'repacking';
    const isTransferring = r.transfer_status === 'transferring';
    const operationLocked = isRepacking || isTransferring;
    const reviewComplete = r.sync_user_approved || ['approved', 'transferred'].includes(r.stage || '');
    const stop = (e: React.MouseEvent) => e.stopPropagation();
    return (
      <>
        <TableRow className='data-row' data-selected={picked.has(r.id) ? '' : undefined}>
          <TableCell>
            {r.row_kind === 'job' && r.job_id ? <QueueTick label={'Select ' + r.title} checked={picked.has(r.id)} onChange={(on) => pick(r.id, on)} /> : null}
          </TableCell>
          <TableCell>
            <div className='flex items-center gap-2.5'>
              <Poster r={r} />
              <div className='min-w-0'>
                <p className='truncate font-medium text-foreground' title={titleWithYear(r)}>{titleWithYear(r)}</p>
                <p className='flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground'>
                  <span className='truncate' title={r.reason_detail || r.reason || r.step_label || undefined}>
                    {[typeLabel(r), isLib && r.size ? formatBytes(r.size) : null, r.reason || r.step_label].filter(Boolean).join(' · ')}
                  </span>
                  <SourceLinks r={r} />
                </p>
              </div>
            </div>
          </TableCell>
          <TableCell>
            <StatusTag variant={STATUS_VARIANT[status]}>
              {status === 'queued' && r.queue_position != null ? `Queued #${r.queue_position}` : chipLabel(status)}
            </StatusTag>
          </TableCell>
          <TableCell><RowProgress r={r} /></TableCell>
          <TableCell><SyncCell r={r} /></TableCell>
          <TableCell className='font-mono text-[0.68rem] tabular-nums text-muted-foreground' title={`Added ${dateTimeLabel(r.created_at)}`}>{formatQueueTime(r.updated_at)}</TableCell>
          <TableCell onClick={stop}>
            <div className='flex items-center justify-end gap-1'>
              {r.action_required && (
                <Button size='sm' variant='secondary' onClick={() => openTorrentAction(r)}>
                  <Download data-icon='inline-start' /> Select torrent
                </Button>
              )}
              {canForce && (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          disabled={queueBusy.has(r.id) || (r.queue_position ?? 1) <= 1}
                          onClick={() => moveQueuedJob(r, -1)}
                          aria-label='Move queued job earlier'
                        />
                      }
                    >
                      <ChevronUp data-icon='inline-start' />
                    </TooltipTrigger>
                    <TooltipContent>Move earlier in the queue</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          disabled={queueBusy.has(r.id) || (r.queue_position ?? 0) >= (r.queue_total ?? 0)}
                          onClick={() => moveQueuedJob(r, 1)}
                          aria-label='Move queued job later'
                        />
                      }
                    >
                      <ChevronDown data-icon='inline-start' />
                    </TooltipTrigger>
                    <TooltipContent>Move later in the queue</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          disabled={queueBusy.has(r.id)}
                          onClick={() => forceJob(r.job_id!)}
                          aria-label='Force queued job to start'
                        />
                      }
                    >
                      {queueBusy.has(r.id) ? <Loader2 data-icon='inline-start' className='animate-spin' /> : <CirclePlay data-icon='inline-start' />}
                    </TooltipTrigger>
                    <TooltipContent>Start now, bypassing the concurrent-job limit</TooltipContent>
                  </Tooltip>
                </>
              )}
              {isLib && !rerunActive && !reviewComplete && (
                <Button size='sm' variant='secondary' onClick={() => setReview(r)} disabled={operationLocked}>
                  <Play data-icon='inline-start' /> Review
                </Button>
              )}
              {isLib && !rerunActive && reviewComplete && (
                <Tooltip>
                  <TooltipTrigger
                    render={<Button size='icon-sm' variant='ghost' onClick={() => setReview(r)} disabled={operationLocked} aria-label='Open review' />}
                  >
                    <Play data-icon='inline-start' />
                  </TooltipTrigger>
                  <TooltipContent>Open the approved review</TooltipContent>
                </Tooltip>
              )}
              {isLib && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size='icon-sm'
                        variant='ghost'
                        onClick={() => openTorrentReplacement(r)}
                        disabled={operationLocked}
                        aria-label='Select a new torrent'
                      />
                    }
                  >
                    <Download data-icon='inline-start' />
                  </TooltipTrigger>
                  <TooltipContent>Select a new torrent</TooltipContent>
                </Tooltip>
              )}
              {canReplaceSource && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size='icon-sm'
                        variant='ghost'
                        onClick={() => {
                          setSourceRetry(r);
                          setSourceUrl(r.german_source_url ?? '');
                        }}
                        aria-label='Retry with another German source link'
                      />
                    }
                  >
                    <Link2 className='h-4 w-4' />
                  </TooltipTrigger>
                  <TooltipContent>Paste a VOE, Vinovo, or other German mirror and retry</TooltipContent>
                </Tooltip>
              )}
              <Button
                size='icon-sm'
                variant='ghost'
                onClick={() => redo(r)}
                disabled={redoing.has(r.id) || operationLocked || rerunActive}
                title='Redo — re-run the pipeline for this title'
                aria-label='Redo — re-run the pipeline for this title'
              >
                {redoing.has(r.id) ? <Loader2 className='h-4 w-4 animate-spin' /> : <RefreshCw className='h-4 w-4' />}
              </Button>
              {r.job_id && (
                <Tooltip>
                  <TooltipTrigger render={<Button size='icon-sm' variant='ghost' onClick={() => openLogs(r)} aria-label='Open logs' />}>
                    <ScrollText data-icon='inline-start' />
                  </TooltipTrigger>
                  <TooltipContent>Open logs</TooltipContent>
                </Tooltip>
              )}
              {canCancel && (
                <Button size='icon-sm' variant='ghost' onClick={() => cancelJob(r.job_id!)} title='Cancel' aria-label='Cancel'>
                  <X className='h-4 w-4' />
                </Button>
              )}
              {canStop && (
                <Button size='icon-sm' variant='ghost' onClick={() => stopJob(r.job_id!)} title='Stop and keep resumable' aria-label='Stop and keep resumable'>
                  <CirclePause className='h-4 w-4' />
                </Button>
              )}
              {canContinue && (
                <Button size='sm' variant='secondary' onClick={() => continueJob(r.job_id!)}>
                  <CirclePlay data-icon='inline-start' /> Continue
                </Button>
              )}
              {canDelete && (
                <Button
                  size='icon-sm'
                  variant='ghost'
                  onClick={() => deleteJob(r.job_id!)}
                  title='Remove — delete this failed job'
                  aria-label='Remove — delete this failed job'
                >
                  <Trash2 className='h-4 w-4 text-destructive' />
                </Button>
              )}
              {isLib && (r.stage === 'approved' || r.transfer_status === 'failed') && (
                <Button size='sm' variant='secondary' onClick={() => transferOne(r.path!)} disabled={operationLocked} title='Send to media server'>
                  <UploadCloud data-icon='inline-start' />
                  {r.transfer_status === 'failed' ? 'Retry transfer' : 'Transfer'}
                </Button>
              )}
              {isLib && (
                <Button size='icon-sm' variant='ghost' onClick={() => setDel(r)} title='Delete' aria-label='Delete' disabled={operationLocked}>
                  <Trash2 className='h-4 w-4 text-destructive' />
                </Button>
              )}
            </div>
          </TableCell>
        </TableRow>
      </>
    );
  }

  async function doDelete() {
    if (!del?.path) return;
    try {
      await api.deleteFile(del.path);
      toast.success('Deleted');
      setDel(null);
      await load(true, true);
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  return (
    <div className='flex flex-col gap-6'>
      <QueueHeader
        filters={<QueueFilters query={query} onQuery={setQuery} chips={chips} status={status} onStatus={setStatus} what='Movies & Shows jobs' />}
        showCompleted={showCompleted}
        onShowCompleted={setShowCompleted}
        completedLabel='Movies & Shows jobs'
        loading={loading}
        onRefresh={() => void load(false, true)}
      />

      <QueueBody
        loading={loading}
        empty={filtered.length === 0}
        what='Movies & Shows'
        filtered={filter.trim() !== '' || status !== 'all'}
        showCompleted={showCompleted}
        emptyHint='Queue a title from Discover or Search: it will appear here.'
        onClearFilters={() => {
          setQuery('');
          setStatus('all');
        }}
      >
        <Table variant='plain' className='min-w-[1000px] table-fixed'>
          <colgroup>
            <col className='w-10' />
            <col />
            <col className='w-32' />
            <col className='w-56' />
            <col className='w-32' />
            <col className='w-32' />
            <col className='w-52' />
          </colgroup>
          <TableHeader>
            <TableRow>
              <TableHead>
                <QueueTick
                  label='Select every job on this page'
                  checked={allPicked}
                  disabled={tickable.length === 0}
                  indeterminate={pickedRows.length > 0 && !allPicked}
                  onChange={(on) => setPicked(on ? new Set(tickable.map((r) => r.id)) : new Set())}
                />
              </TableHead>
              <SortHeader column='title' label='Title' sort={{ key: sortCol, dir: sortDir }} onSort={sortBy} />
              <SortHeader column='status' label='Status' sort={{ key: sortCol, dir: sortDir }} onSort={sortBy} />
              <SortHeader column='progress' label='Progress' sort={{ key: sortCol, dir: sortDir }} onSort={sortBy} />
              <TableHead>Sync</TableHead>
              <SortHeader column='updated_at' label='Updated' sort={{ key: sortCol, dir: sortDir }} onSort={sortBy} />
              <TableHead numeric>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageRows.map((r) => (
              <RowView key={r.id} r={r} />
            ))}
          </TableBody>
        </Table>
      </QueueBody>

      <QueueSelectionBar
        count={pickedRows.length}
        onDelete={() => setConfirmDelete(true)}
        onClear={() => setPicked(new Set())}
        retryable={pickedRows.filter((r) => r.job_status === 'failed').length}
        onRetry={() => {
          const failed = pickedRows.filter((r) => r.job_status === 'failed' && r.job_id).map((r) => ({ id: r.job_id!, title: r.title }));
          setPicked(new Set());
          retryJobs(failed, (id) => api.retryJob(id), () => void load(true, true));
        }}
      />

      <QueueDeleteDialog
        open={confirmDelete}
        titles={pickedRows.map((r) => titleWithYear(r))}
        running={pickedRows.filter((r) => r.job_status === 'running').length}
        description='They leave the queue for good, and their torrents leave qBittorrent with them (unless another job still needs one). Files already in the library are never touched.'
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => deletePicked()}
      />

      <QueuePager page={safePage} pageSize={pageSize} total={filtered.length} loading={loading} onPage={setPage} />

      <Dialog open={!!logEntry} onOpenChange={(open) => !open && setLogEntry(null)}>
        <DialogContent size='xl' className='max-h-[86vh] max-w-5xl'>
          <DialogHeader>
            <DialogTitle>{logEntry ? `${titleWithYear(logEntry)} logs` : 'Job logs'}</DialogTitle>
            <DialogDescription>
              Live pipeline output. New entries appear automatically while the job is running.
            </DialogDescription>
          </DialogHeader>
          <LogPanel
            text={logEntry?.job_id ? logs[logEntry.job_id] ?? 'Loading logs…' : 'No log available for this title.'}
            className='max-h-none min-h-64 flex-1'
          />
        </DialogContent>
      </Dialog>

      {/* Delete confirm */}
      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete file?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes <span className='font-medium text-foreground'>{del?.name}</span> from the local library. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setDel(null)}>
              Cancel
            </Button>
            <Button variant='destructive' onClick={doDelete}>
              <Trash2 className='h-4 w-4' /> Delete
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
        <DialogContent className='max-w-xl'>
          <DialogHeader>
            <DialogTitle>Retry with another German source</DialogTitle>
            <DialogDescription>
              Paste a direct VOE, Vinovo, or another supported HTTP mirror for {sourceRetry?.title}. The failed movie will restart with this link while keeping its original torrent settings.
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-1.5'>
            <label htmlFor='replacement-source-url' className='text-xs text-muted-foreground'>German video or mirror URL</label>
            <Input
              id='replacement-source-url'
              value={sourceUrl}
              onChange={(event) => setSourceUrl(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && void retryWithSource()}
              placeholder='https://voe.sx/e/...'
              autoFocus
            />
          </div>
          <DialogFooter>
            <Button variant='secondary' onClick={() => setSourceRetry(null)} disabled={sourceRetryBusy}>Cancel</Button>
            <Button onClick={() => void retryWithSource()} disabled={sourceRetryBusy || !sourceUrl.trim()}>
              {sourceRetryBusy ? <Loader2 className='h-4 w-4 animate-spin' /> : <RefreshCw className='h-4 w-4' />}
              Retry movie
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!torrentAction} onOpenChange={(open) => !open && setTorrentAction(null)}>
        <DialogContent size='xl' className='max-h-[88vh] max-w-7xl'>
          <DialogHeader>
            <DialogTitle>Select a torrent</DialogTitle>
            <DialogDescription>
              No release met your configured quality, size, and seeder rules. Pick a release explicitly to resume {torrentAction?.title}.
            </DialogDescription>
          </DialogHeader>
          <TorrentPickerTools
            filters={torrentFilters}
            onChange={setTorrentFilters}
            onSearch={searchTorrentAction}
            onMagnet={chooseTorrentMagnet}
            busy={torrentLoading}
          />
          {torrentLoading && torrentCandidates.length === 0 ? (
            <div className='flex items-center justify-center py-10'>
              <Loader2 className='h-6 w-6 animate-spin' />
            </div>
          ) : torrentCandidates.length === 0 ? (
            <EmptyNote icon={Download} title='No torrent results' description='Try the job again later when indexers have more releases.' />
          ) : (
            <TorrentCandidateTable candidates={torrentCandidates} busy={torrentLoading} onSelect={chooseTorrent} />
          )}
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
            <DialogTitle>Repack with a new torrent</DialogTitle>
            <DialogDescription>
              Replace the HQ video for {torrentReplacement?.title}. The existing German audio is retained and remuxed with the new release.
            </DialogDescription>
          </DialogHeader>
          <Tabs
            className='flex min-h-0 flex-1 flex-col'
            value={replacementMode}
            onValueChange={(value) => setReplacementMode(value as 'auto' | 'manual')}
          >
            <TabsList>
              <TabsTab value='auto'>Automatic</TabsTab>
              <TabsTab value='manual'>Manual</TabsTab>
            </TabsList>
            <TabsPanel value='auto'>
              <div className='flex flex-col gap-4 py-3'>
                <p className='text-sm text-foreground'>
                  Bankai will prefer an eligible release close to the German runtime, then fall back to the release with the most seeders.
                </p>
                <Button onClick={() => startTorrentReplacement()} disabled={replacementBusy}>
                  {replacementBusy ? <Loader2 className='h-4 w-4 animate-spin' /> : <Download data-icon='inline-start' />}
                  Pick automatically
                </Button>
              </div>
            </TabsPanel>
            <TabsPanel value='manual' className='flex min-h-0 flex-1 flex-col overflow-hidden'>
              <div className='flex min-h-0 flex-1 flex-col gap-3 py-3'>
                <TorrentPickerTools
                  filters={replacementFilters}
                  onChange={setReplacementFilters}
                  onSearch={searchReplacementTorrents}
                  onMagnet={(magnet) => startTorrentReplacement(undefined, magnet)}
                  busy={replacementLoading || replacementBusy}
                />
                {replacementLoading ? (
                  <div className='flex items-center justify-center py-10'>
                    <Loader2 className='h-6 w-6 animate-spin' />
                  </div>
                ) : replacementCandidates.length === 0 ? (
                  <EmptyNote icon={Download} title='No matching torrents' description='Change the filters or paste a magnet link.' />
                ) : (
                  <TorrentCandidateTable candidates={replacementCandidates} busy={replacementBusy} onSelect={startTorrentReplacement} />
                )}
              </div>
            </TabsPanel>
          </Tabs>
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
            void load(true, true);
          }}
        />
      )}
    </div>
  );
}

// --------------------------------------------------------------------------
// Waveform review — lightweight audio A/B aligner (no video transcode)
// --------------------------------------------------------------------------

import { type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { unescaped } from '@/lib/job-title';
import { EmptyList } from '@/components/empty-mark';
import { ArrowDown, ArrowUp, Check, Columns3, ListRestart, MoreHorizontal, Pause, Play, Radar, RefreshCw, RotateCcw, Search, Trash2 } from '@/icons';
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, InputGroup, InputGroupAddon,
  InputGroupInput, Popover, PopoverContent, PopoverTrigger, Separator, Spinner, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup,
  ToggleGroupItem, cn,
} from '@zonsh/ui';
import { SortHeader, nextSort, type SortState } from '@/components/sort-header';
import { SwarmDot } from '@/components/swarm-seeds';
import { api, pagePaths, recall, type QBittorrentItem } from '@/lib/api';
import { useEvery } from '@/lib/polling';
import { lasting } from '@/lib/time';
import { inBackground, toast } from '@/lib/toast';
import { formatSpeed, percentText } from '@/lib/utils';
import { LoadFailed } from '@/components/load-failed';

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 1 ? 2 : 0)} ${units[index]}`;
}

/** A speed, or nothing where nothing moves: a column of "0 B/s" hides the ones that do. */
const speedOf = (value: number) => (value > 0 ? formatSpeed(value) : '–');

function formatEta(value: number, progress: number) {
  if (progress >= 1) return '';
  return !Number.isFinite(value) || value <= 0 || value >= 8_640_000 ? '∞' : lasting(value);
}

const formatAdded = (value: number) => (value ? new Date(value * 1000).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '–');

/** A torrent's state in a word and its ink: the only colour of its row. */
type Status = { label: (typeof STATUSES)[number]; tone: string };
const COMPLETED: Status = { label: 'Completed', tone: 'text-foreground-soft' };

function torrentStatus(item: QBittorrentItem): Status {
  const state = item.state.toLowerCase();
  // qBittorrent suffixes its states with DL or UP; the UP variants mean the download already finished.
  const finished = state.endsWith('up') || item.progress >= 1;
  if (state.includes('error') || state.includes('missing')) return { label: 'Error', tone: 'text-destructive' };
  if (state.includes('queued')) return finished ? COMPLETED : { label: 'Queued', tone: 'text-foreground-soft' };
  if (state.includes('stalledup')) return { label: 'Seeding', tone: 'text-success' };
  if (state.includes('stalled')) return finished ? COMPLETED : { label: 'Stalled', tone: 'text-warning' };
  if (state.includes('downloading') || state.includes('forceddl') || state.includes('metadl')) return finished ? COMPLETED : { label: 'Downloading', tone: 'text-info' };
  if (state.includes('uploading') || state.includes('forcedup')) return { label: 'Seeding', tone: 'text-success' };
  if (state.includes('checking') || state.includes('moving') || state.includes('allocating')) return { label: 'Checking', tone: 'text-info' };
  if (finished) return COMPLETED;
  if (state.includes('paused') || state.includes('stopped')) return { label: 'Paused', tone: 'text-muted-foreground' };
  return { label: 'Unknown', tone: 'text-muted-foreground' };
}

/** The colour its row fills in: the state's own, as a dead torrent must not look worked on. */
const fillOf = (status: Status) => `var(--${status.tone === 'text-foreground-soft' ? 'muted-foreground' : status.tone.slice(5)})`;

/** qBittorrent's error and missing-files states: stuck until checked again and started. */
const isErrored = (torrent: QBittorrentItem) => /error|missing/.test(torrent.state.toLowerCase());
const isStopped = (torrent: QBittorrentItem) => /stopped|paused/.test(torrent.state.toLowerCase());

// Every status torrentStatus can return, in the order they matter while
// something is actually running.
const STATUSES = [
  'Downloading',
  'Seeding',
  'Completed',
  'Queued',
  'Stalled',
  'Checking',
  'Paused',
  'Error',
  'Unknown',
] as const;

type SortKey =
  | 'name' | 'status' | 'size' | 'progress' | 'seeds'
  | 'peers' | 'dlspeed' | 'upspeed' | 'eta' | 'added_on';

type Sort = SortState<SortKey>;

const SORTERS: Record<SortKey, (item: QBittorrentItem) => number | string> = {
  name: (item) => item.name.toLocaleLowerCase(),
  status: (item) => torrentStatus(item).label,
  size: (item) => item.size_bytes,
  progress: (item) => item.progress,
  seeds: (item) => item.seeds,
  peers: (item) => item.peers,
  dlspeed: (item) => item.dlspeed,
  upspeed: (item) => item.upspeed,
  // A finished torrent has no ETA at all, so it sorts past every real one
  // rather than landing among the fastest at zero seconds.
  eta: (item) => (item.progress >= 1 ? Number.POSITIVE_INFINITY : item.eta),
  added_on: (item) => item.added_on,
};

// Text reads naturally A-Z; a number is nearly always most interesting at its
// largest, so the first click on each gives you what you probably wanted.
const FIRST_DIRECTION: Record<SortKey, 'asc' | 'desc'> = {
  name: 'asc', status: 'asc', size: 'desc', progress: 'desc', seeds: 'desc',
  peers: 'desc', dlspeed: 'desc', upspeed: 'desc', eta: 'asc', added_on: 'desc',
};

/** The columns that can be switched off (Name always shows), and how wide each needs the table to be. */
const COLUMNS = [
  { key: 'status', label: 'State', width: 102 },
  { key: 'size', label: 'Size', width: 90 },
  { key: 'progress', label: 'Done', width: 58 },
  { key: 'seeds', label: 'Seeds', width: 96 },
  { key: 'peers', label: 'Peers', width: 78 },
  { key: 'dlspeed', label: 'Down', width: 88 },
  { key: 'upspeed', label: 'Up', width: 88 },
  { key: 'eta', label: 'Left', width: 92 },
  { key: 'added_on', label: 'Added', width: 96 },
] as const;
type ColumnKey = (typeof COLUMNS)[number]['key'];
const NAME_WIDTH = 280;
const ACTIONS_WIDTH = 76;
const HIDDEN_KEY = 'bankai.qbittorrent.hiddenColumns';
/** Those of ONLY_ROOMY wanted in a narrow window all the same: the table scrolls sideways then. */
const EXTRA_KEY = 'bankai.qbittorrent.extraColumns';

function storedColumns(store: string): Set<ColumnKey> {
  try {
    const raw = JSON.parse(localStorage.getItem(store) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((key) => COLUMNS.some((column) => column.key === key)) : []);
  } catch {
    // Private windows and blocked site data throw here: every column shows.
    return new Set();
  }
}

// The search, the status filter and the order, remembered in this browser like the columns.
const FILTERS_KEY = 'bankai.qbittorrent.filters';

type StoredFilters = { query: string; statuses: string[]; sort: Sort | null };

function storedFilters(): StoredFilters {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTERS_KEY) ?? '{}');
    return {
      query: typeof saved.query === 'string' ? saved.query : '',
      statuses: Array.isArray(saved.statuses) ? saved.statuses.filter((label: unknown) => (STATUSES as readonly unknown[]).includes(label)) : [],
      sort: saved.sort && typeof saved.sort.key === 'string' && saved.sort.key in SORTERS && (saved.sort.dir === 'asc' || saved.sort.dir === 'desc') ? saved.sort : null,
    };
  } catch {
    return { query: '', statuses: [], sort: null };
  }
}

// On a phone a torrent's facts stand under its name instead of in columns.
const PHONE = window.matchMedia('(max-width: 47.99rem)');
// Under this the table would be wider than its page with all of them, its buttons out of sight.
const ROOMY = window.matchMedia('(min-width: 96rem)');
const ONLY_ROOMY: ReadonlySet<ColumnKey> = new Set(['peers', 'added_on']);
const watch = (query: MediaQueryList) => (changed: () => void) => { query.addEventListener('change', changed); return () => query.removeEventListener('change', changed); };
const watchPhone = watch(PHONE);
const watchRoomy = watch(ROOMY);

export default function QBittorrent() {
  const phone = useSyncExternalStore(watchPhone, () => PHONE.matches);
  const roomy = useSyncExternalStore(watchRoomy, () => ROOMY.matches);
  // Started from the last answer this browser saw, refreshed straight after.
  const [items, setItems] = useState<QBittorrentItem[]>(() => recall<{ items: QBittorrentItem[] }>(pagePaths.qbittorrent)?.items ?? []);
  const [stored] = useState(storedFilters);
  const [query, setQuery] = useState(stored.query);
  const [statuses, setStatuses] = useState<Set<string>>(() => new Set(stored.statuses));
  const [sort, setSort] = useState<Sort | null>(stored.sort);
  useEffect(() => {
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify({ query, statuses: [...statuses], sort }));
    } catch {
      /* remembering the filters is a convenience */
    }
  }, [query, statuses, sort]);
  // The columns switched off, remembered in this browser.
  const [hidden, setHidden] = useState<Set<ColumnKey>>(() => storedColumns(HIDDEN_KEY));
  const [extra, setExtra] = useState<Set<ColumnKey>>(() => storedColumns(EXTRA_KEY));
  const asked = (key: ColumnKey) => !roomy && ONLY_ROOMY.has(key);
  const chosen = (key: ColumnKey) => (asked(key) ? extra.has(key) : !hidden.has(key));
  const columns = phone ? [] : COLUMNS.filter((column) => chosen(column.key));
  const shown = (key: ColumnKey) => columns.some((column) => column.key === key);
  const tableWidth = phone ? 0 : NAME_WIDTH + ACTIONS_WIDTH + columns.reduce((sum, column) => sum + column.width, 0);

  function toggleColumn(key: ColumnKey) {
    const [set, store] = asked(key) ? [setExtra, EXTRA_KEY] : [setHidden, HIDDEN_KEY];
    set((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(store, JSON.stringify([...next]));
      } catch {
        /* remembering the choice is a convenience, not a requirement */
      }
      return next;
    });
  }
  const [loading, setLoading] = useState(() => recall(pagePaths.qbittorrent) === undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contextTorrent, setContextTorrent] = useState<QBittorrentItem | null>(null);
  const [contextPoint, setContextPoint] = useState({ x: 0, y: 0 });
  const [actioning, setActioning] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ torrent: QBittorrentItem; deleteFiles: boolean } | null>(null);
  // The point the context menu opens at: a 1px span moved to the pointer.
  const contextAnchor = useRef<HTMLSpanElement>(null);

  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const result = await api.qbittorrentTorrents();
      setItems(result.items);
      setError(null);
    } catch (caught: any) {
      setError(caught.message);
      if (manual) toast.error(caught.message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEvery(refresh, 3_000);

  // Counted before the status filter is applied, so the dropdown keeps
  // showing what selecting each one would get you.
  const statusCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const label = torrentStatus(item).label;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const filtered = items.filter(
      (item) =>
        (!term || item.name.toLocaleLowerCase().includes(term)) &&
        (statuses.size === 0 || statuses.has(torrentStatus(item).label)),
    );
    if (!sort) return filtered;
    const pick = SORTERS[sort.key];
    const factor = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((left, right) => {
      const a = pick(left);
      const b = pick(right);
      if (typeof a === 'string' || typeof b === 'string') {
        return String(a).localeCompare(String(b)) * factor;
      }
      return (a === b ? 0 : a < b ? -1 : 1) * factor;
    });
  }, [items, query, statuses, sort]);

  function toggleSort(key: SortKey) {
    setSort((current) => nextSort(current, key, FIRST_DIRECTION));
  }

  const downloading = items.filter((item) => item.progress < 1 && item.dlspeed > 0).length;
  const totalDown = items.reduce((sum, item) => sum + item.dlspeed, 0);
  const totalUp = items.reduce((sum, item) => sum + item.upspeed, 0);
  const totalPeers = items.reduce((sum, item) => sum + item.peers, 0);
  const totalSize = items.reduce((sum, item) => sum + item.size_bytes, 0);
  const contextStopped = contextTorrent !== null && isStopped(contextTorrent);
  const contextErrored = contextTorrent !== null && isErrored(contextTorrent);
  const errored = items.filter(isErrored);

  function showContextMenu(event: MouseEvent<HTMLTableRowElement>, torrent: QBittorrentItem) {
    event.preventDefault();
    setContextPoint({ x: event.clientX, y: event.clientY });
    setContextTorrent(torrent);
  }

  function showKeyboardMenu(event: KeyboardEvent<HTMLTableRowElement>, torrent: QBittorrentItem) {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    setContextPoint({ x: rect.left + 32, y: rect.top + Math.min(rect.height, 32) });
    setContextTorrent(torrent);
  }

  async function runTorrentAction(torrent: QBittorrentItem, action: 'start' | 'stop') {
    setActioning(torrent.hash);
    setContextTorrent(null);
    try {
      if (action === 'start') await api.qbittorrentStart(torrent.hash);
      else await api.qbittorrentStop(torrent.hash);
      toast.success(`${action === 'start' ? 'Started' : 'Stopped'} ${torrent.name}`);
      await refresh();
    } catch (caught: any) {
      toast.error(caught.message);
    } finally {
      setActioning(null);
    }
  }

  /** Errored torrents run again, one after another: checked on disk, then started. */
  async function retry(torrents: QBittorrentItem[]) {
    setContextTorrent(null);
    let done = 0;
    for (const torrent of torrents) {
      setActioning(torrent.hash);
      try {
        await api.qbittorrentRetry(torrent.hash);
        done += 1;
      } catch (caught: any) {
        toast.error(torrent.name + ': ' + caught.message);
      }
    }
    setActioning(null);
    if (done) toast.success(done === 1 && torrents.length === 1 ? `Running ${torrents[0].name} again: checked on disk, then started` : `${done} errored torrents checked on disk and started again`);
    await refresh();
  }

  async function confirmRemove() {
    if (!removeTarget) return;
    const { torrent, deleteFiles } = removeTarget;
    setActioning(torrent.hash);
    try {
      await api.qbittorrentRemove(torrent.hash, deleteFiles);
      toast.success(deleteFiles ? `Removed ${torrent.name} and its files` : `Removed ${torrent.name}`);
      setRemoveTarget(null);
      await refresh();
    } catch (caught: any) {
      toast.error(caught.message);
    } finally {
      setActioning(null);
    }
  }

  const menuAt = (torrent: QBittorrentItem, element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    setContextPoint({ x: box.left, y: box.bottom });
    setContextTorrent(torrent);
  };
  const total = (value: string, label: string, icon?: ReactNode) => (
    <span className='flex items-center gap-1 whitespace-nowrap' title={label}>{icon}<span className='text-foreground'>{value}</span>{!icon && ' ' + label}</span>
  );

  return (
    // A column that fills the page: the table scrolls inside it, under its line of controls.
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <div className='control-line flex shrink-0 flex-wrap items-center gap-2'>
        <InputGroup className='w-56 max-sm:w-full'>
          <InputGroupAddon><Search aria-hidden='true' /></InputGroupAddon>
          <InputGroupInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder='Name' aria-label='Filter downloads' />
        </InputGroup>
        <ToggleGroup multiple aria-label='Filter by state' className='no-bar max-w-full overflow-x-auto' value={[...statuses]} onValueChange={(values) => setStatuses(new Set(values as string[]))}>
          {STATUSES.filter((label) => statusCounts.has(label) || statuses.has(label)).map((label) => (
            <ToggleGroupItem key={label} value={label}>
              {label}<span className='font-mono text-muted-foreground'>{statusCounts.get(label) ?? 0}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {/* One block at the right: where the line is full, figures and buttons go to the next together. */}
        <div className='ml-auto flex flex-wrap items-center justify-end gap-2'>
          <div className='flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-12 text-muted-foreground'>
            {visible.length !== items.length && total(`${visible.length} of ${items.length}`, 'shown')}
            {total(speedOf(totalDown), `Download, ${downloading} at once`, <ArrowDown className='size-3' />)}
            {total(speedOf(totalUp), 'Upload', <ArrowUp className='size-3' />)}
            {total(totalPeers.toLocaleString('en'), 'peers')}
            {total(formatBytes(totalSize), 'in all')}
          </div>
          <div className='flex items-center'>
            {errored.length > 0 && (
              <Button size='sm' variant='secondary' disabled={actioning !== null} title='Checked on disk again, then started' onClick={() => void retry(errored)}>
                <RotateCcw data-icon='inline-start' /> Retry {errored.length} errored
              </Button>
            )}
            {sort && <Button size='icon-sm' variant='ghost' aria-label='Back to qBittorrent’s order' title='Back to qBittorrent’s order' onClick={() => setSort(null)}><ListRestart /></Button>}
            <Popover>
              <PopoverTrigger render={<Button size='icon-sm' variant='ghost' aria-label='Columns' title='Columns' className='max-md:hidden' />}><Columns3 className={cn(hidden.size > 0 && 'text-brand')} /></PopoverTrigger>
              <PopoverContent align='end' className='w-44 gap-0 p-1'>
                {COLUMNS.map((column) => (
                  <button key={column.key} type='button' role='menuitemcheckbox' aria-checked={chosen(column.key)} onClick={() => toggleColumn(column.key)} className='menu-row'>
                    <Check className={cn(!chosen(column.key) && 'invisible')} aria-hidden='true' /> {column.label}
                  </button>
                ))}
              </PopoverContent>
            </Popover>
            <Button size='icon-sm' variant='ghost' aria-label='Refresh' title='Refresh' disabled={refreshing} onClick={() => void refresh(true)}><RefreshCw className={cn(refreshing && 'animate-spin')} /></Button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className='flex min-h-72 items-center justify-center'><Spinner label='Loading qBittorrent' /></div>
      ) : visible.length === 0 ? (
        error && items.length === 0
          ? <LoadFailed message={`qBittorrent does not answer: ${error}`} onRetry={() => void refresh(true)} />
          : <EmptyList>{items.length ? 'Nothing matches' : 'No torrents'}</EmptyList>
      ) : (
        <Table variant='plain' size='sm' className='table-fixed [&_:is(td,th)]:px-[10px]' style={{ minWidth: tableWidth }} containerProps={{ className: 'min-h-0 flex-1 overflow-auto border-t border-border', 'data-keep-scroll': 'rows' } as object}>
          <colgroup>
            <col />
            {columns.map((column) => <col key={column.key} style={{ width: column.width }} />)}
            <col style={{ width: ACTIONS_WIDTH }} />
          </colgroup>
          <TableHeader className='sticky top-0 z-10 bg-card'>
            <TableRow>
              <SortHeader label='Name' column='name' sort={sort} onSort={toggleSort} />
              {columns.map((column) => (
                <SortHeader key={column.key} label={column.label} column={column.key} sort={sort} onSort={toggleSort} align={column.key === 'status' ? 'left' : 'right'} />
              ))}
              <TableHead><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((item) => {
              const percent = Math.max(0, Math.min(100, item.progress * 100));
              const status = torrentStatus(item);
              const working = actioning === item.hash;
              const done = item.progress >= 1;
              return (
                <TableRow
                  key={item.hash}
                  tabIndex={0}
                  onContextMenu={(event) => showContextMenu(event, item)}
                  onKeyDown={(event) => showKeyboardMenu(event, item)}
                  className='group/row data-row font-mono focus-inset'
                  // The row fills as it downloads, behind its text, ending in the cut.
                  style={done || percent < 0.1 ? undefined : { backgroundImage: `linear-gradient(color-mix(in oklab, ${fillOf(status)} var(--progress-line), transparent) 0 0), linear-gradient(90deg, color-mix(in oklab, ${fillOf(status)} var(--progress-from), transparent), color-mix(in oklab, ${fillOf(status)} var(--progress-to), transparent)), linear-gradient(var(--border) 0 0)`, backgroundSize: `${percent}% 2px, ${percent}% 100%, 100% 1px`, backgroundPosition: '0 100%, 0 0, 0 100%', backgroundRepeat: 'no-repeat' }}
                >
                  <TableCell className='truncate font-medium text-foreground' title={item.name}>
                    {unescaped(item.name)}
                    {phone && (
                      <span className='flex gap-2.5 text-12 font-normal text-muted-foreground'>
                        <span className={status.tone}>{status.label}</span>
                        {!done && <span className={percent < 0.5 ? undefined : 'text-foreground'}>{percentText(percent, true)}</span>}
                        <span>{formatBytes(item.size_bytes)}</span>
                        {!done && item.dlspeed > 0 && <span>{speedOf(item.dlspeed)}</span>}
                        {!done && item.dlspeed > 0 && <span>{formatEta(item.eta, item.progress)}</span>}
                        {done && item.upspeed > 0 && <span>↑ {speedOf(item.upspeed)}</span>}
                      </span>
                    )}
                  </TableCell>
                  {shown('status') && <TableCell className={status.tone}>{status.label}</TableCell>}
                  {shown('size') && <TableCell numeric>{formatBytes(item.size_bytes)}</TableCell>}
                  {shown('progress') && <TableCell numeric className={done || percent < 0.5 ? 'text-muted-foreground' : 'font-semibold text-foreground'}>{percentText(percent, true)}</TableCell>}
                  {shown('seeds') && <TableCell numeric>{item.swarm && item.swarm.state !== 'unchecked' ? <SwarmDot swarm={item.swarm} /> : null}{item.seeds}<span className='text-muted-foreground'> / {item.seeds_total}</span></TableCell>}
                  {shown('peers') && <TableCell numeric>{item.peers}<span className='text-muted-foreground'> / {item.peers_total}</span></TableCell>}
                  {shown('dlspeed') && <TableCell numeric className={item.dlspeed > 0 ? 'text-foreground-soft' : 'text-muted-foreground'}>{speedOf(item.dlspeed)}</TableCell>}
                  {shown('upspeed') && <TableCell numeric className={item.upspeed > 0 ? 'text-foreground-soft' : 'text-muted-foreground'}>{speedOf(item.upspeed)}</TableCell>}
                  {shown('eta') && <TableCell numeric>{formatEta(item.eta, item.progress)}</TableCell>}
                  {shown('added_on') && <TableCell numeric className='whitespace-nowrap text-muted-foreground'>{formatAdded(item.added_on)}</TableCell>}
                  <TableCell className='py-0'>
                    <span className='flex justify-end transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-focus-within/row:opacity-100'>
                      <Button size='icon-sm' variant='ghost' disabled={working} aria-label={(isStopped(item) ? 'Start ' : 'Stop ') + item.name} title={isStopped(item) ? 'Start' : 'Stop'} onClick={() => void runTorrentAction(item, isStopped(item) ? 'start' : 'stop')}>
                        {working ? <Spinner className='size-3.5' /> : isStopped(item) ? <Play /> : <Pause />}
                      </Button>
                      <Button size='icon-sm' variant='ghost' aria-label={'More for ' + item.name} title='More' onClick={(event) => menuAt(item, event.currentTarget)}><MoreHorizontal /></Button>
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <Popover open={contextTorrent !== null} onOpenChange={(open) => !open && setContextTorrent(null)}>
        {contextTorrent && (
          <PopoverContent className='w-64 gap-0 p-1' align='start' sideOffset={4} positioner={{ anchor: contextAnchor }}>
            <p className='truncate px-2 py-1.5 font-mono text-12 text-muted-foreground' title={contextTorrent.name}>{contextTorrent.name}</p>
            {contextStopped
              ? <MenuButton icon={<Play />} disabled={actioning === contextTorrent.hash} onClick={() => void runTorrentAction(contextTorrent, 'start')}>Start</MenuButton>
              : <MenuButton icon={<Pause />} disabled={actioning === contextTorrent.hash} onClick={() => void runTorrentAction(contextTorrent, 'stop')}>Stop</MenuButton>}
            {contextErrored && (
              <MenuButton icon={<RotateCcw />} title='Checked on disk again, then started' disabled={actioning === contextTorrent.hash} onClick={() => void retry([contextTorrent])}>Retry</MenuButton>
            )}
            {contextTorrent.progress < 1 && (
              <MenuButton
                icon={<Radar />}
                title='Whether anybody has all of it'
                onClick={() => {
                  const { hash } = contextTorrent;
                  setContextTorrent(null);
                  void inBackground(api.swarmCheck('qbittorrent', [hash]), {
                    loading: 'Asking its swarm…',
                    success: (result) => (result.alive ? 'A seed answered' : result.checked ? 'No seed answered' : 'Not asked: a seed is sending to it, or is a private torrent'),
                  }).catch(() => undefined);
                }}
              >
                Check seeds
              </MenuButton>
            )}
            <Separator className='my-1' />
            {[false, true].map((deleteFiles) => (
              <MenuButton
                key={String(deleteFiles)}
                icon={<Trash2 />}
                className={deleteFiles ? 'text-destructive' : undefined}
                disabled={actioning === contextTorrent.hash}
                onClick={() => {
                  setRemoveTarget({ torrent: contextTorrent, deleteFiles });
                  setContextTorrent(null);
                }}
              >
                {deleteFiles ? 'Remove with its files' : 'Remove, keep the files'}
              </MenuButton>
            ))}
          </PopoverContent>
        )}
      </Popover>
      {/* Where the context menu opens: moved to the pointer, or to the row for the keyboard. */}
      <span
        ref={contextAnchor}
        aria-hidden='true'
        className='pointer-events-none fixed size-px'
        style={{ left: contextPoint.x, top: contextPoint.y }}
      />

      <AlertDialog open={removeTarget !== null} onOpenChange={(open) => !open && setRemoveTarget(null)}>
        <AlertDialogContent size='default'>
          <AlertDialogHeader>
            <AlertDialogTitle>{removeTarget?.deleteFiles ? 'Remove it and delete its files?' : 'Remove it and keep its files?'}</AlertDialogTitle>
            <AlertDialogDescription className='font-mono [overflow-wrap:anywhere]'>{removeTarget?.torrent.name}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' disabled={actioning !== null} onClick={() => setRemoveTarget(null)}>
              Cancel
            </Button>
            <Button variant='destructive' disabled={!removeTarget || actioning !== null} onClick={() => void confirmRemove()}>
              {actioning ? <Spinner className='size-3.5' /> : <Trash2 data-icon='inline-start' />}
              {removeTarget?.deleteFiles ? 'Remove and delete' : 'Remove'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function MenuButton({ icon, children, className, ...props }: { icon: ReactNode; children: ReactNode; className?: string; title?: string; disabled?: boolean; onClick: () => void }) {
  return <button type='button' className={cn('menu-row', className)} {...props}>{icon} {children}</button>;
}

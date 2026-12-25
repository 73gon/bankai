import { useCallback, useEffect, useState } from 'react';
import { useKept, useOnChange } from '@/lib/kept';
import { CirclePause, CirclePlay, RotateCcw, Trash2 } from '@/icons';
import { Button } from '@zonsh/ui';
import { inBackground, toast } from '@/lib/toast';
import { animeQueuePath, api, recall, type AnimeQueuePage, type Job } from '@/lib/api';
import {
  QueueBody,
  QueueDeleteDialog,
  QueueFilters,
  QueueHeader,
  QueueList,
  QueueOrder,
  QueuePager,
  QueueSelectionBar,
  RowAction,
  retryJobs,
  titleCase,
  useQueueChips,
  useQueuePicks,
  useSettled,
  type QueueEntry,
  type QueueGroupKey,
} from '@/components/queue/queue-page';

const PHASE: Record<string, { group: QueueGroupKey; tone: string }> = {
  queued: { group: 'waiting', tone: 'text-foreground-soft' },
  downloading: { group: 'running', tone: 'text-torrent' },
  running: { group: 'running', tone: 'text-info' },
  complete: { group: 'running', tone: 'text-starting' },
  transferring: { group: 'running', tone: 'text-transfer' },
  deleting: { group: 'running', tone: 'text-repack' },
  done: { group: 'done', tone: 'text-success' },
  stopped: { group: 'failed', tone: 'text-warning' },
  failed: { group: 'failed', tone: 'text-destructive' },
  cancelled: { group: 'failed', tone: 'text-muted-foreground' },
};

/** "The Ramparts of Ice Season 2 - 13": what comes after the series, "Episode 13". */
function partOf(job: Job): string | null {
  const series = job.series_title;
  if (!series || !job.title.startsWith(series)) return null;
  const rest = job.title.slice(series.length).replace(/^[\s\-–·:]+/, '');
  return /^\d+$/.test(rest) ? `Episode ${rest}` : rest || null;
}

function entryOf(job: Job): QueueEntry {
  const phase = job.phase || job.status;
  const look = PHASE[phase] ?? { group: 'running' as const, tone: 'text-info' };
  const part = partOf(job);
  // Once the copy into the library starts, the transfer's own bytes: overall progress stands still near its end.
  const transferring = phase === 'transferring' && job.transfer_percent != null;
  return {
    id: job.id,
    group: look.group,
    name: part ? job.series_title! : job.title,
    part,
    release: job.torrent_source_title,
    poster: job.poster_url,
    state: titleCase(phase),
    tone: look.tone,
    step: job.step_label || job.kind,
    percent: transferring ? job.transfer_percent : job.overall_percent,
    kind: 'anime',
    fill: transferring ? 'transfer' : 'job',
    speed: job.download_speed,
    secondsLeft: job.download_eta,
    swarm: job.swarm,
    position: job.queue_position,
    reason: look.group === 'done' ? null : job.reason,
    reasonDetail: job.reason_detail,
    updated: job.updated_at,
    added: job.started_at,
    tickable: true,
  };
}

// The release lifecycle, in the order work actually flows through it, so the
// chips never reshuffle under the pointer as counts change. These are the same
// states the reconciler tracks; the queue should not invent its own vocabulary.
type QueueSortKey = 'title' | 'status' | 'progress' | 'updated';
const SORT_COLUMNS: Array<[QueueSortKey, string]> = [['title', 'Title'], ['status', 'Status'], ['progress', 'Progress'], ['updated', 'Changed']];

const STATUS_ORDER = [
  'queued',
  'downloading',
  'complete',
  'transferring',
  'deleting',
  'done',
  // Off the happy path.
  'running',
  'stopped',
  'failed',
  'cancelled',
];

// The first view -- page one, nothing filtered -- as the page opens with it.
const firstView = () => recall<AnimeQueuePage>(animeQueuePath(0, 100, false, { q: '', status: 'all' }));

export default function AnimeQueue() {
  // Started from the last answer this browser saw, refreshed straight after.
  const [jobs, setJobs] = useState<Job[]>(() => firstView()?.jobs ?? []);
  const [total, setTotal] = useState(() => firstView()?.total ?? 0);
  const [counts, setCounts] = useState<Record<string, number>>(() => firstView()?.counts ?? {});
  const [page, setPage] = useKept('anime.queue.page', 0);
  const [showCompleted, setShowCompleted] = useKept('anime.queue.showCompleted', false);
  const [query, setQuery] = useKept('anime.queue.query', '');
  // Typing must not fire a request per keystroke; the queue snapshot is a filesystem walk on the server.
  const search = useSettled(query);
  const [status, setStatus] = useKept('anime.queue.status', 'all');
  const [sort, setSort] = useKept<{ key: QueueSortKey; dir: 'asc' | 'desc' } | null>('anime.queue.sort', null);
  const [loading, setLoading] = useState(() => firstView() === undefined);
  const [busy, setBusy] = useState<string | null>(null);
  // Ticked jobs, by id: only those on the page as it is now count; another view, other rows.
  const { picked, setPicked } = useQueuePicks(jobs.map((job) => job.id), [search, status, showCompleted, page, sort]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const pageSize = 100;

  // Any filter change invalidates the current offset.
  useOnChange(() => {
    setPage(0);
  }, [search, status, showCompleted]);

  // Hiding completed jobs while filtered to them would leave an empty table
  // with no visible reason why.
  useEffect(() => {
    if (!showCompleted && status === 'done') setStatus('all');
  }, [showCompleted, status]);

  const load = useCallback(async (silent = false) => {
    const filters = { q: search, status, sort: sort?.key, dir: sort?.dir };
    if (!silent) {
      // A view seen before shows at once; only an unseen one waits behind a spinner.
      const held = recall<AnimeQueuePage>(animeQueuePath(page, pageSize, showCompleted, filters));
      if (held) {
        setJobs(held.jobs);
        setTotal(held.total);
        setCounts(held.counts ?? {});
      } else {
        setLoading(true);
      }
    }
    try {
      const result = await api.animeQueue(page, pageSize, showCompleted, filters);
      setJobs(result.jobs);
      setTotal(result.total);
      setCounts(result.counts ?? {});
    } catch (error: any) {
      if (!silent) toast.error(error.message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [page, showCompleted, search, status, sort]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const poll = async (first = false) => {
      await load(!first);
      if (!cancelled) timer = window.setTimeout(() => void poll(), 5000);
    };
    void poll(true);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [load]);

  const chips = useQueueChips(STATUS_ORDER, counts, status);

  const filtered = search.trim() !== '' || status !== 'all';

  function clearFilters() {
    setQuery('');
    setStatus('all');
  }

  async function act(job: Job, action: 'stop' | 'continue' | 'retry' | 'delete') {
    setBusy(job.id);
    try {
      if (action === 'stop') await api.stopJob(job.id);
      if (action === 'continue') await api.continueJob(job.id);
      if (action === 'retry') await api.retryJob(job.id);
      if (action === 'delete') await api.deleteJob(job.id);
      await load(true);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(null);
    }
  }

  const pickedJobs = jobs.filter((job) => picked.has(job.id));
  const pickedRunning = pickedJobs.filter((job) => job.status === 'running').length;

  function deletePicked() {
    const targets = pickedJobs;
    // The confirmation closes at once; a toast follows the deletes.
    setPicked(new Set());
    setConfirmDelete(false);
    const work = (async () => {
      const failed: string[] = [];
      // A few at a time: each delete may stop a process or remove a torrent.
      for (let start = 0; start < targets.length; start += 4) {
        const results = await Promise.allSettled(targets.slice(start, start + 4).map((job) => api.deleteJob(job.id)));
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

  const groupCounts: Partial<Record<QueueGroupKey, number>> = {};
  for (const [phase, count] of Object.entries(counts)) {
    const group = PHASE[phase]?.group ?? 'running';
    if (status === 'all' || status === phase) groupCounts[group] = (groupCounts[group] ?? 0) + count;
  }
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return (
    <div className='flex flex-col gap-3'>
      <QueueHeader
        filters={<QueueFilters query={query} onQuery={setQuery} chips={chips} status={status} onStatus={setStatus} what='Anime downloads' />}
        showCompleted={showCompleted}
        onShowCompleted={setShowCompleted}
        completedLabel='Anime downloads'
        loading={loading}
        onRefresh={() => void load()}
      >
        <QueueOrder
          value={sort?.key ?? null}
          dir={sort?.dir ?? 'asc'}
          options={SORT_COLUMNS}
          onChange={(key, dir) => {
            setSort(key && { key, dir });
            // Another order, another first page.
            setPage(0);
          }}
        />
      </QueueHeader>

      <QueueBody
        loading={loading}
        empty={jobs.length === 0}
        what='Anime'
        filtered={filtered}
        onClearFilters={clearFilters}
      >
        <QueueList
          entries={jobs.map(entryOf)}
          counts={groupCounts}
          picked={picked}
          onPicked={setPicked}
          row={(entry) => {
            const job = byId.get(entry.id)!;
            const locked = busy === job.id;
            return {
              main: (
                <>
                  {job.status === 'failed' && <Button size='sm' variant='secondary' disabled={locked} onClick={() => void act(job, 'retry')}><RotateCcw data-icon='inline-start' /> Retry</Button>}
                  {job.status === 'stopped' && <Button size='sm' variant='secondary' disabled={locked} onClick={() => void act(job, 'continue')}><CirclePlay data-icon='inline-start' /> Go on</Button>}
                </>
              ),
              actions: (
                <>
                  {job.status === 'running' && <RowAction label='Stop; it can go on later' icon={<CirclePause />} disabled={locked} onClick={() => void act(job, 'stop')} />}
                  <RowAction label='Remove' icon={<Trash2 />} danger disabled={locked} onClick={() => void act(job, 'delete')} />
                </>
              ),
            };
          }}
        />
      </QueueBody>

      <QueueSelectionBar
        count={pickedJobs.length}
        onDelete={() => setConfirmDelete(true)}
        onClear={() => setPicked(new Set())}
        retryable={pickedJobs.filter((job) => job.status === 'failed').length}
        onRetry={() => {
          const failed = pickedJobs.filter((job) => job.status === 'failed').map((job) => ({ id: job.id, title: job.title }));
          setPicked(new Set());
          retryJobs(failed, (id) => api.retryJob(id), () => void load(true));
        }}
      />

      <QueueDeleteDialog
        open={confirmDelete}
        titles={pickedJobs.map((job) => job.title)}
        running={pickedRunning}
        description='Their torrents leave qBittorrent too, unless another job needs one. Files in the library stay.'
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => deletePicked()}
      />

      <QueuePager page={page} pageSize={pageSize} total={total} loading={loading} onPage={setPage} />
    </div>
  );
}

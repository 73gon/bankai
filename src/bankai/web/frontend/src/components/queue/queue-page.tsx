/**
 * What the anime queue and the Films & Shows queue share: the line of controls, the rows in the order work happens
 * (running, needing the user, waiting, failed, done), the bar at the bottom while rows are ticked, the delete
 * question and the pager. Each page says what its jobs are (`QueueEntry`) and what can be done with them.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { inBackground } from '@/lib/toast';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, RefreshCw, RotateCcw, Search, Trash2, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Checkbox,
  Empty,
  EmptyActions,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  NativeSelect,
  NativeSelectOption,
  Spinner,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
  cn,
} from '@zonsh/ui';
import { formatBytes } from '@/lib/utils';
import type { SwarmVerdict } from '@/lib/api';
import { AnimePoster } from '@/components/AnimePoster';
import { SwarmNote } from '@/components/swarm-seeds';
import { ago, lasting } from '@/lib/time';

export function titleCase(value: string) {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

/** A value that follows another a moment later: typing must not fire a request or a filter per key. */
export function useSettled<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** A checkbox inside a table: a real button, so the click lands. */
export function QueueTick({ checked, indeterminate, label, disabled, onChange }: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <Checkbox
      nativeButton
      render={<button type='button' />}
      className='align-middle'
      aria-label={label}
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      onCheckedChange={(on) => onChange(on)}
    />
  );
}

/** Where a job stands, in the order the groups are listed. */
export type QueueGroupKey = 'running' | 'asks' | 'waiting' | 'failed' | 'done';
export const QUEUE_GROUPS: Array<[QueueGroupKey, string]> = [
  ['running', 'Running'], ['asks', 'Needs you'], ['waiting', 'Waiting'], ['failed', 'Failed'], ['done', 'Done'],
];
export const queueGroupRank = (group: QueueGroupKey) => QUEUE_GROUPS.findIndex(([key]) => key === group);

export interface QueueEntry {
  id: string;
  group: QueueGroupKey;
  name: string;
  year?: string | number | null;
  /** Which part of it: "S01", "Episode 12". */
  part?: string | null;
  release?: string | null;
  poster?: string | null;
  /** The state in a word, and its ink. */
  state: string;
  tone?: string;
  /** What it does now, more exactly. */
  step?: string | null;
  percent?: number | null;
  /** What the fill stands for: a download, the copy into the library, a repack. */
  fill?: 'job' | 'transfer' | 'repack';
  speed?: number | null;
  secondsLeft?: number | null;
  /** Nothing coming in: whether anybody has it. */
  swarm?: SwarmVerdict | null;
  position?: number | null;
  /** Why it failed or waits, and the whole story on hover. */
  reason?: string | null;
  reasonDetail?: string | null;
  updated?: number | null;
  added?: number | null;
  /** Small links and tags after the release. */
  extra?: ReactNode;
  tickable: boolean;
}

/** An icon button of a row. */
export function RowAction({ label, icon, busy, danger, ...props }: {
  label: string;
  icon: ReactNode;
  busy?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button size='icon-sm' variant='ghost' aria-label={label} title={label} className={cn(danger && 'hover:text-destructive')} {...props}>
      {busy ? <Spinner className='size-3.5' /> : icon}
    </Button>
  );
}

const moment = (value: number | null | undefined) => (value ? new Date(value * 1000).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
const FILL = { job: 'bg-brand-deep/70', transfer: 'bg-transfer/20', repack: 'bg-repack/20' } as const;

/**
 * One job. Running, the row is its own progress: it fills from the left behind the text and ends in the cut.
 * `main` is the action the row is there for, always shown; `actions` show on the pointer or focus, always on touch.
 */
export function QueueRow({ entry, picked, onPick, main, actions }: {
  entry: QueueEntry;
  picked: boolean;
  onPick: (on: boolean) => void;
  main?: ReactNode;
  actions?: ReactNode;
}) {
  const { group } = entry;
  const running = group === 'running';
  const percent = Math.max(0, Math.min(100, entry.percent ?? 0));
  const quiet = group === 'done' || group === 'waiting';
  // A magnet without a name leaves its hash: nothing to read.
  const release = entry.release && !/^[0-9a-f]{40}$/i.test(entry.release) ? entry.release : null;
  return (
    <li
      data-selected={picked ? '' : undefined}
      className={cn(
        'group/row relative isolate grid grid-cols-[1.25rem_auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-border bg-card px-(--page-gutter) transition-colors hover:bg-raised data-selected:bg-brand-deep/35',
        running ? 'min-h-15' : quiet ? 'min-h-11' : 'min-h-13',
      )}
    >
      {running && (
        <span aria-hidden='true' className={cn('absolute inset-0 -z-10 transition-[clip-path] duration-700 ease-out', FILL[entry.fill ?? 'job'])} style={{ clipPath: `polygon(0 0, ${percent}% 0, calc(${percent}% - 14px) 100%, 0 100%)` }} />
      )}
      <span className='flex'>{entry.tickable && <QueueTick label={'Select ' + entry.name} checked={picked} onChange={onPick} />}</span>

      <span className='flex items-center gap-3 self-stretch'>
        {group === 'waiting' && <span className='wide w-6 text-right text-[17px] font-[660] tabular-nums text-brand'>{entry.position ?? ''}</span>}
        <span className={cn('relative self-stretch overflow-hidden bg-raised', running ? 'w-20 [clip-path:polygon(0_0,100%_0,calc(100%-14px)_100%,0_100%)] max-md:w-12' : [group === 'waiting' ? 'w-11' : 'w-20 max-md:w-12', '[clip-path:polygon(0_0,100%_0,calc(100%-10px)_100%,0_100%)]'])}>
          {entry.poster && <AnimePoster url={entry.poster} title={entry.name} className='absolute inset-0 aspect-auto rounded-none [&_img]:object-[50%_22%]' />}
        </span>
      </span>

      <span className='flex min-w-0 flex-col py-1.5'>
        <span className='flex min-w-0 items-baseline gap-2'>
          <span className={cn('truncate font-[640]', running ? 'text-[15px]' : 'text-[14px]')} title={entry.name}>{entry.name}</span>
          {entry.year && <span className='shrink-0 font-mono text-[12.5px] text-muted-foreground'>{entry.year}</span>}
          {entry.part && <span className='shrink-0 font-mono text-[12.5px] text-foreground-soft'>{entry.part}</span>}
        </span>
        <span className='flex min-w-0 items-baseline gap-2 font-mono text-[12px] text-muted-foreground'>
          {entry.reason && <span className={cn('max-w-[60%] shrink-0 truncate', group === 'failed' ? 'text-destructive' : 'text-warning')} title={entry.reasonDetail || entry.reason}>{entry.reason}</span>}
          {(release || entry.step) && <span className='truncate' title={release ?? undefined}>{release || entry.step}</span>}
          {entry.extra && <span className='flex shrink-0 items-baseline gap-1.5'>{entry.extra}</span>}
        </span>
      </span>

      {/* What it does and how fast; on a phone under the title, beside its buttons. */}
      {running && <Percent percent={entry.percent} className='text-[22px] md:hidden' />}

      <span className='relative flex shrink-0 items-center justify-end gap-3 self-stretch max-md:gap-0.5 max-md:col-span-full max-md:pb-1.5 max-md:pl-8'>
        {/* Beside the facts, over the end of a long release: a row's facts stand in line whatever it can do. */}
        <span className='flex items-center gap-0.5 md:pointer-fine:absolute md:pointer-fine:inset-y-0 md:pointer-fine:right-full md:pointer-fine:bg-raised md:pointer-fine:px-3 md:pointer-fine:opacity-0 md:pointer-fine:group-hover/row:opacity-100 md:pointer-fine:group-focus-within/row:opacity-100'>{actions}</span>
        <span className='max-md:order-first max-md:mr-auto'><Facts entry={entry} /></span>
        {running && <Percent percent={entry.percent} className='w-16 text-[26px] max-md:hidden' />}
        {main}
      </span>
    </li>
  );
}

function Percent({ percent, className }: { percent?: number | null; className?: string }) {
  return (
    <span className={cn('wide shrink-0 text-right font-[640] leading-none tracking-[-0.045em] tabular-nums', className)}>
      {percent == null ? '–' : Math.round(percent)}<span className='ml-0.5 text-[13px] text-muted-foreground'>%</span>
    </span>
  );
}

function Facts({ entry }: { entry: QueueEntry }) {
  const { group } = entry;
  const when = <span className='text-muted-foreground' title={`Added ${moment(entry.added)}, changed ${moment(entry.updated)}`}>{ago(entry.updated)}</span>;
  if (group !== 'running') {
    return (
      <span className='flex items-baseline gap-3 whitespace-nowrap font-mono text-[12.5px]'>
        {group !== 'waiting' && entry.state.toLowerCase() !== group && <span className={entry.tone}>{entry.state}</span>}
        {when}
      </span>
    );
  }
  return (
    <span className='flex flex-col whitespace-nowrap font-mono text-[12.5px] leading-tight md:items-end max-md:flex-row max-md:items-baseline max-md:gap-2'>
      <span className={entry.tone}>{entry.state}</span>
      {entry.speed
        ? <span><span className='text-foreground'>{formatBytes(entry.speed)}/s</span>{entry.secondsLeft && entry.secondsLeft < 8_640_000 ? <span className='ml-2 text-muted-foreground'>{lasting(entry.secondsLeft)} left</span> : null}</span>
        : entry.swarm && entry.swarm.state !== 'unchecked' ? <SwarmNote swarm={entry.swarm} /> : when}
    </span>
  );
}

/** The rows, group by group; a group's box ticks all of it. */
export function QueueList({ entries, counts, picked, onPicked, row }: {
  entries: QueueEntry[];
  /** How many each group holds over every page. */
  counts: Partial<Record<QueueGroupKey, number>>;
  picked: Set<string>;
  onPicked: (next: Set<string>) => void;
  row: (entry: QueueEntry) => { main?: ReactNode; actions?: ReactNode };
}) {
  return (
    <div className='-mx-(--page-gutter) flex flex-col gap-5'>
      {QUEUE_GROUPS.map(([key, label]) => {
        const rows = entries.filter((entry) => entry.group === key);
        if (rows.length === 0) return null;
        const tickable = rows.filter((entry) => entry.tickable);
        const ticked = tickable.filter((entry) => picked.has(entry.id)).length;
        return (
          <section key={key}>
            <div className='flex h-8 items-center gap-3 px-(--page-gutter)'>
              <QueueTick
                label={'Select all: ' + label}
                checked={ticked > 0 && ticked === tickable.length}
                indeterminate={ticked > 0 && ticked < tickable.length}
                disabled={tickable.length === 0}
                onChange={(on) => {
                  const next = new Set(picked);
                  for (const entry of tickable) { if (on) next.add(entry.id); else next.delete(entry.id); }
                  onPicked(next);
                }}
              />
              <h2 className='text-[13px]'>{label}</h2>
              <span className='font-mono text-[12.5px] text-muted-foreground'>{counts[key] ?? rows.length}</span>
            </div>
            <ul className='border-t border-border'>
              {rows.map((entry) => (
                <QueueRow
                  key={entry.id}
                  entry={entry}
                  picked={picked.has(entry.id)}
                  onPick={(on) => {
                    const next = new Set(picked);
                    if (on) next.add(entry.id);
                    else next.delete(entry.id);
                    onPicked(next);
                  }}
                  {...row(entry)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** The order inside the groups: as the work goes, or by a column, either way round. */
export function QueueOrder<K extends string>({ value, dir, options, onChange }: {
  /** null: as the work goes. */
  value: K | null;
  dir: 'asc' | 'desc';
  options: Array<[K, string]>;
  onChange: (value: K | null, dir: 'asc' | 'desc') => void;
}) {
  return (
    <span className='flex items-center'>
      <NativeSelect size='sm' aria-label='Order' value={value ?? ''} onChange={(event) => onChange((event.target.value || null) as K | null, dir)}>
        <NativeSelectOption value=''>As it runs</NativeSelectOption>
        {options.map(([key, label]) => <NativeSelectOption key={key} value={key}>{label}</NativeSelectOption>)}
      </NativeSelect>
      {value !== null && (
        <Button size='icon-sm' variant='ghost' aria-label='Turn the order round' title={dir === 'asc' ? 'Smallest first' : 'Largest first'} onClick={() => onChange(value, dir === 'asc' ? 'desc' : 'asc')}>
          {dir === 'asc' ? <ArrowUp /> : <ArrowDown />}
        </Button>
      )}
    </span>
  );
}

export function QueueHeader({ filters, showCompleted, onShowCompleted, completedLabel, loading, onRefresh, children }: {
  /** The search and status chips, on the same row. */
  filters: ReactNode;
  showCompleted: boolean;
  onShowCompleted: (on: boolean) => void;
  /** What the switch hides, for screen readers: "Anime downloads". */
  completedLabel: string;
  loading: boolean;
  onRefresh: () => void;
  children?: ReactNode;
}) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-2'>
      {filters}
      <div className='flex items-center gap-2'>
        {children}
        <label className='flex cursor-pointer items-center gap-2 whitespace-nowrap text-[13px] text-foreground-soft'>
          <Switch checked={showCompleted} onCheckedChange={onShowCompleted} aria-label={`Show completed ${completedLabel}`} />
          Done too
        </label>
        <Button size='icon-sm' variant='ghost' onClick={onRefresh} disabled={loading} aria-label='Refresh' title='Refresh'>
          <RefreshCw className={loading ? 'animate-spin' : ''} />
        </Button>
      </div>
    </div>
  );
}

export interface QueueChip {
  value: string;
  label: string;
  count: number;
}

/**
 * The status chips: All, then every status with rows in the order work flows through them, so the
 * chips never reshuffle under the pointer as counts change. The active chip stays even at zero.
 */
export function useQueueChips(order: readonly string[], counts: Record<string, number>, status: string, label: (value: string) => string = titleCase) {
  return useMemo<QueueChip[]>(() => {
    const matched = Object.values(counts).reduce((sum, value) => sum + value, 0);
    const visible = order.filter((name) => counts[name]).map((name) => ({ value: name, label: label(name), count: counts[name] }));
    if (status !== 'all' && !visible.some((chip) => chip.value === status)) {
      visible.push({ value: status, label: label(status), count: 0 });
    }
    return [{ value: 'all', label: 'All', count: matched }, ...visible];
  }, [order, counts, status, label]);
}

export function QueueFilters({ query, onQuery, chips, status, onStatus, what }: {
  query: string;
  onQuery: (value: string) => void;
  chips: QueueChip[];
  status: string;
  onStatus: (value: string) => void;
  /** "Anime downloads", for the search field's label. */
  what: string;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  return (
    <div className='flex min-w-0 flex-1 flex-wrap items-center gap-2 max-md:basis-full'>
      <InputGroup className='w-56 max-sm:w-full'>
        <InputGroupAddon>
          <Search aria-hidden='true' />
        </InputGroupAddon>
        <InputGroupInput
          ref={searchRef}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              onQuery('');
            }
          }}
          placeholder='Title or release'
          aria-label={`Filter ${what} by title`}
        />
        {query && (
          <InputGroupAddon align='inline-end'>
            <InputGroupButton
              variant='ghost'
              size='icon-sm'
              aria-label='Clear title filter'
              onClick={() => {
                onQuery('');
                searchRef.current?.focus();
              }}
            >
              <X className='size-3.5' />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      <ToggleGroup aria-label='Filter by status' className='no-bar max-w-full overflow-x-auto' value={[status]} onValueChange={(values) => values[0] && onStatus(values[0])}>
        {chips.map((chip) => (
          <ToggleGroupItem key={chip.value} value={chip.value} aria-label={chip.label}>
            <span>{chip.label}</span>
            <span className='font-mono text-[11.5px] text-muted-foreground'>{chip.count}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}

/** The spinner while nothing is there yet, the empty state, or the table. */
export function QueueBody({ loading, empty, what, filtered, onClearFilters, children }: {
  loading: boolean;
  empty: boolean;
  what: string;
  filtered: boolean;
  onClearFilters: () => void;
  children: ReactNode;
}) {
  if (loading && empty) {
    return <div className='flex min-h-40 items-center justify-center'><Spinner label={`Loading the ${what} queue`} /></div>;
  }
  if (empty) {
    return (
      <Empty>
        <span className='font-kanji text-[64px] text-lifted' aria-hidden='true'>空</span>
        <EmptyTitle>{filtered ? 'Nothing matches' : 'Nothing queued'}</EmptyTitle>
        {filtered && (
          <EmptyActions>
            <Button variant='secondary' onClick={onClearFilters}>Clear filters</Button>
          </EmptyActions>
        )}
      </Empty>
    );
  }
  return (
    <div className='min-h-0 flex-1'>
      <div className='min-w-full'>{children}</div>
    </div>
  );
}

/** Sticks to the bottom of the view while rows are ticked; it sits below the table, so ticking never moves a row. */
export function QueueSelectionBar({ count, noun = 'job', onDelete, onClear, retryable = 0, onRetry, children }: {
  count: number;
  noun?: string;
  onDelete: () => void;
  onClear: () => void;
  /** Of the ticked, those that failed: Retry runs them again, all at once. */
  retryable?: number;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className='sticky bottom-6 z-10 mx-auto flex flex-wrap items-center gap-2 rounded-[4px] bg-lifted py-1.5 pl-4 pr-1.5 shadow-[0_10px_40px_rgb(0_0_0/0.55)] transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0'>
      <span className='mr-2 text-[13px] text-foreground-soft'>
        <span className='wide mr-1 text-[17px] font-[680] text-brand'>{count}</span> {noun}{count === 1 ? '' : 's'}
      </span>
      {children}
      {onRetry && retryable > 0 && (
        <Button size='sm' variant='secondary' onClick={onRetry} title='Run every ticked failed job again'>
          <RotateCcw data-icon='inline-start' /> Retry {retryable === count ? '' : `${retryable} failed`}
        </Button>
      )}
      <Button size='sm' variant='destructive' onClick={onDelete}>
        <Trash2 data-icon='inline-start' /> Delete
      </Button>
      <Button size='sm' variant='ghost' onClick={onClear}>
        <X data-icon='inline-start' /> Clear
      </Button>
    </div>
  );
}

export function QueueDeleteDialog({ open, titles, running, description, onCancel, onConfirm }: {
  open: boolean;
  titles: string[];
  running: number;
  description: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <AlertDialogContent size='default'>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {titles.length} job{titles.length === 1 ? '' : 's'}?</AlertDialogTitle>
          <AlertDialogDescription>
            {description}
            {running > 0 && ` ${running} running ${running === 1 ? 'one stops' : 'ones stop'}.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className='max-h-60 overflow-y-auto border-y border-border py-1.5 text-[13px] text-foreground'>
          {titles.map((title, index) => (
            <li key={index} className='truncate' title={title}>{title}</li>
          ))}
        </ul>
        <AlertDialogFooter>
          <Button variant='secondary' onClick={onCancel}>Cancel</Button>
          <Button variant='destructive' disabled={titles.length === 0} onClick={onConfirm}>
            <Trash2 data-icon='inline-start' />
            Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Paging only: the status chips above already count the jobs. */
export function QueuePager({ page, pageSize, total, loading, onPage }: {
  page: number;
  pageSize: number;
  total: number;
  loading?: boolean;
  onPage: (page: number) => void;
}) {
  if (total <= pageSize) return null;
  return (
    <footer className='flex shrink-0 items-center justify-end gap-1 font-mono text-[12.5px] text-muted-foreground'>
      <span className='mr-1'>{page + 1} of {Math.ceil(total / pageSize)}</span>
      <Button size='icon-sm' variant='ghost' aria-label='Previous page' title='Previous page' disabled={page === 0 || loading} onClick={() => onPage(Math.max(0, page - 1))}><ChevronLeft /></Button>
      <Button size='icon-sm' variant='ghost' aria-label='Next page' title='Next page' disabled={(page + 1) * pageSize >= total || loading} onClick={() => onPage(page + 1)}><ChevronRight /></Button>
    </footer>
  );
}

/** Ticked rows by id; only those still shown count, and a new view starts with none. */
export function useQueuePicks(shownIds: string[], resetOn: unknown[]) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setPicked(new Set()), resetOn);
  const key = shownIds.join('\n');
  useEffect(() => {
    setPicked((current) => {
      const shown = new Set(shownIds);
      const kept = [...current].filter((id) => shown.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  function pick(id: string, on: boolean) {
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  return { picked, setPicked, pick };
}


/** Run jobs again, a few at a time, with one toast for all of them. */
export function retryJobs(jobs: { id: string; title: string }[], retry: (id: string) => Promise<unknown>, done: () => void) {
  const work = (async () => {
    const failed: string[] = [];
    for (let start = 0; start < jobs.length; start += 4) {
      const results = await Promise.allSettled(jobs.slice(start, start + 4).map((job) => retry(job.id)));
      results.forEach((result, index) => {
        if (result.status === 'rejected') failed.push(jobs[start + index].title);
      });
    }
    if (failed.length === jobs.length) throw new Error(`none could be run again: ${failed.slice(0, 3).join(', ')}`);
    return failed;
  })();
  void inBackground(work, {
    loading: `Running ${jobs.length} job${jobs.length === 1 ? '' : 's'} again…`,
    success: (failed) => {
      const ran = jobs.length - failed.length;
      return `${ran} job${ran === 1 ? '' : 's'} running again`
        + (failed.length ? `, ${failed.length} could not be: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : '');
    },
  }).finally(done).catch(() => undefined);
}


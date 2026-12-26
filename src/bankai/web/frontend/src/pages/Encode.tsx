import { useEffect, useMemo, useState } from 'react';
import { Fill } from '@/components/fill';
import { useKept } from '@/lib/kept';
import { ArrowUpToLine, ChevronRight, Shrink, X } from '@/icons';
import { Button, Checkbox, Skeleton, Spinner, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { SelectionBar } from '@/components/selection-bar';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { StatusTag } from '@/components/status-tag';
import { api, type EncodeCandidate, type EncodeOverview, type EncodeScope, type TrackScopeName } from '@/lib/api';
import { usePolled } from '@/lib/polling';
import { lasting } from '@/lib/time';
import { toast } from '@/lib/toast';
import { episodeName, sizeText } from '@/lib/utils';
import { EmptyList } from '@/components/empty-mark';

const SCOPES: Array<{ key: TrackScopeName; label: string }> = [
  { key: 'anime', label: 'Anime' },
  { key: 'shows', label: 'Shows' },
  { key: 'movies', label: 'Films' },
];

const STEPS: Record<string, string> = {
  encode: 'Picture',
  dolby_vision: 'Dolby Vision',
  frame_times: 'Frame times',
  mux: 'Tracks',
  check: 'Checking',
};

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

const CODECS: Record<string, string> = { hevc: 'HEVC', h264: 'H.264', vc1: 'VC-1', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4' };

function codecName(codec: string | null | undefined) {
  return CODECS[codec ?? ''] ?? (codec ? codec.toUpperCase() : 'HEVC');
}

type SortKey = 'name' | 'size' | 'mbps' | 'source' | 'codec' | 'estimate' | 'status';
// Names read A-Z; sizes, bitrates and savings are most telling at their largest.
const FIRST: Record<SortKey, SortDir> = { name: 'asc', size: 'desc', mbps: 'desc', source: 'asc', codec: 'asc', estimate: 'desc', status: 'asc' };

function sortValue(item: EncodeCandidate, key: SortKey, current: string | null): string | number {
  switch (key) {
    case 'name':
      return fileName(item.path).toLowerCase();
    case 'size':
      return item.size;
    case 'mbps':
      return item.mbps;
    case 'source':
      return codecName(item.source);
    case 'codec':
      return codecName(item.codec);
    case 'estimate':
      return item.estimate;
    case 'status':
      // Encoding, then the queue in its order, then failed, then the rest.
      return item.path === current ? 0 : item.queued ? item.queued : item.failed ? 1e6 : 2e6;
  }
}

function compare(a: string | number, b: string | number, dir: SortDir) {
  const order = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return dir === 'asc' ? order : -order;
}

/** A checkbox inside a table: a real button, so the click lands. */
function Tick({ checked, indeterminate, disabled, label, onChange }: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  label: string;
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

/** What is being encoded, what waits in the queue, what was done. */
function Running({ data, onChanged }: { data: EncodeOverview; onChanged: () => void }) {
  const [failures, setFailures] = useState(false);
  const [busy, setBusy] = useState(false);
  const { current } = data;
  const waiting = data.queue.filter((row) => row.path !== current?.path);

  async function toFront(path: string) {
    setBusy(true);
    try {
      await api.encodeToFront([path]);
      toast.success(fileName(path) + ' is next');
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(paths: string[] | null) {
    setBusy(true);
    try {
      const result = await api.dequeueEncode(paths);
      toast.success(result.removed + ' file' + (result.removed === 1 ? '' : 's') + ' taken out of the queue');
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  const percent = current?.step === 'encode' && current.fraction != null ? Math.round(current.fraction * 100) : null;
  const [all, setAll] = useState(false);
  const shown = all ? waiting : waiting.slice(0, 6);
  return (
    <div className='-mx-(--page-gutter) -mt-(--page-top) flex flex-col'>
      {current && (
        <div className='relative isolate flex h-[4.25rem] items-center gap-4 overflow-hidden bg-card px-(--page-gutter) shadow-line'>
          <Fill percent={percent} tone='text-foreground-soft' />
          <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
            <span className='truncate row-name' title={current.path}>{fileName(current.path)}</span>
            <span className='font-mono text-12 text-muted-foreground'>{sizeText(current.size)} to {codecName(current.codec)}</span>
          </span>
          <span className='flex shrink-0 flex-col items-end font-mono text-13 max-sm:hidden'>
            <span>{STEPS[current.step] ?? 'Encoding'}</span>
            <span className='text-muted-foreground'>{current.eta != null ? lasting(current.eta) + ' left' : lasting(Date.now() / 1000 - current.started)}</span>
          </span>
          {/* As wide as the buttons of the rows below, so the words before it end where theirs do. */}
          <span className='font-display -ml-1 min-w-[calc(2*var(--control-h-sm))] shrink-0 text-right text-28 leading-none tabular-nums'>
            {percent == null ? <Spinner className='ml-auto size-5' /> : <>{percent}<span className='ml-0.5 text-14 text-muted-foreground'>%</span></>}
          </span>
        </div>
      )}
      {waiting.length > 0 && (
        <ol className='max-h-[24rem] overflow-y-auto bg-card text-13'>
          {shown.map((row, index) => (
            <li key={row.path} className='flex h-(--row-h) items-center gap-3 px-(--page-gutter) shadow-line'>
              <span className='w-5 shrink-0 font-mono text-brand'>{index + 1}</span>
              <span className='mr-auto min-w-0 truncate font-mono' title={row.path}>{fileName(row.path)}</span>
              {row.waiting && <span className='shrink-0 truncate text-13 text-warning'>{row.waiting}</span>}
              <span className='shrink-0 font-mono text-muted-foreground max-sm:hidden'>{sizeText(row.size)}</span>
              <span className='w-20 shrink-0 text-right font-mono' title='Frees about'>−{sizeText(row.estimate)}</span>
              <span className='flex w-[calc(2*var(--control-h-sm))] shrink-0 justify-end'>
                {index > 0 && (
                  <Button size='icon-sm' variant='ghost' aria-label={'Encode ' + fileName(row.path) + ' next'} title='Next' onClick={() => void toFront(row.path)} disabled={busy}><ArrowUpToLine /></Button>
                )}
                <Button size='icon-sm' variant='ghost' aria-label={'Take ' + fileName(row.path) + ' out'} title='Take out' onClick={() => void remove([row.path])} disabled={busy}><X /></Button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <div className='flex min-h-11 flex-wrap items-baseline gap-x-6 gap-y-1 bg-card px-(--page-gutter) py-2 text-13 shadow-line'>
        {!current && waiting.length === 0 && <span className='text-muted-foreground'>Nothing queued</span>}
        {waiting.length > shown.length || all ? <button type='button' className='hit-touch cursor-pointer hover:underline focus-ring' onClick={() => setAll((on) => !on)}>{all ? 'Fewer' : `${waiting.length - shown.length} more waiting`}</button> : null}
        {data.done.files > 0 && (
          <span title={data.last ? `Last: ${fileName(data.last.path)}, ${sizeText(data.last.before)} to ${sizeText(data.last.after)}, SSIM ${data.last.ssim.toFixed(3)}` : undefined}>
            <span className='font-display text-22 leading-none'>{sizeText(data.done.bytes)}</span> <span className='ml-1 text-muted-foreground'>freed from {data.done.files.toLocaleString('en-US')} files</span>
          </span>
        )}
        {data.last && <span className='min-w-0 truncate font-mono text-12 text-muted-foreground max-md:hidden'>last {fileName(data.last.path)}, {sizeText(data.last.before)} to {sizeText(data.last.after)}</span>}
        {data.failed.length > 0 && (
          <button type='button' className='hit-touch cursor-pointer text-warning hover:underline focus-ring' aria-expanded={failures} onClick={() => setFailures((on) => !on)}>{data.failed.length} failed</button>
        )}
        {waiting.length > 0 && <Button size='sm' variant='ghost' className='ml-auto' onClick={() => void remove(null)} disabled={busy}>Clear the queue</Button>}
      </div>
      {failures && (
        <ul className='bg-card px-(--page-gutter) py-2 font-mono text-13 shadow-line'>
          {data.failed.map((row) => (
            <li key={row.path} className='grid gap-x-4 py-0.5 md:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]'>
              <span className='truncate' title={row.path}>{fileName(row.path)}</span><span className='break-words text-muted-foreground'>{row.error}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Status({ row, current, place }: { row: EncodeCandidate; current: string | null; place: number | undefined }) {
  if (row.path === current) return <StatusTag variant='info'>Encoding</StatusTag>;
  if (row.queued) return <StatusTag variant='secondary'>Queued{place ? ' #' + place : ''}</StatusTag>;
  if (row.failed) return <span title={row.failed}><StatusTag variant='destructive'>Failed</StatusTag></span>;
  return null;
}

/** One library's files worth encoding, ticked to be queued; shows by show, films as a list. */
function Candidates({ library, scope, current, places, onQueued }: {
  library: TrackScopeName;
  scope: EncodeScope;
  current: string | null;
  /** Each waiting file's number in the list above. */
  places: Map<string, number>;
  onQueued: () => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useKept<SortState<SortKey>>('encode.sort', { key: 'estimate', dir: 'desc' });
  const free = useMemo(() => scope.candidates.filter((row) => !row.queued && row.path !== current), [scope.candidates, current]);
  const sorted = useMemo(
    () => [...scope.candidates].sort((a, b) => compare(sortValue(a, sort.key, current), sortValue(b, sort.key, current), sort.dir)),
    [scope.candidates, sort, current],
  );
  const groups = useMemo(() => {
    const out = new Map<string, EncodeCandidate[]>();
    for (const row of sorted) out.set(row.group, [...(out.get(row.group) ?? []), row]);
    // A show sorts by its files together: their size and saving summed, else its first file's place.
    const total = (items: EncodeCandidate[], key: 'size' | 'estimate') => items.reduce((sum, item) => sum + item[key], 0);
    return [...out.entries()].sort(([nameA, a], [nameB, b]) => {
      if (sort.key === 'size' || sort.key === 'estimate') return compare(total(a, sort.key), total(b, sort.key), sort.dir);
      if (sort.key === 'name') return compare(nameA.toLowerCase(), nameB.toLowerCase(), sort.dir);
      return compare(sortValue(a[0], sort.key, current), sortValue(b[0], sort.key, current), sort.dir);
    });
  }, [sorted, sort, current]);
  const onSort = (key: SortKey) => setSort((before) => nextSort(before, key, FIRST));
  const flat = library === 'movies' || groups.every(([group]) => !group);
  const chosen = free.filter((row) => picked.has(row.path));

  // Ticks on files queued meanwhile, or no longer listed, fall away.
  useEffect(() => {
    const ids = new Set(free.map((row) => row.path));
    setPicked((before) => new Set([...before].filter((path) => ids.has(path))));
  }, [free]);

  function tick(paths: string[], on: boolean) {
    setPicked((before) => {
      const next = new Set(before);
      for (const path of paths) {
        if (on) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }

  async function encode() {
    if (!chosen.length) return;
    setBusy(true);
    try {
      const result = await api.enqueueEncode(chosen.map((row) => row.path));
      toast.success(result.added + ' file' + (result.added === 1 ? '' : 's') + ' queued' + (result.refused.length ? `; ${result.refused.length} no longer worth it` : ''));
      setPicked(new Set());
      onQueued();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  const row = (item: EncodeCandidate, nested = false) => {
    const takeable = !item.queued && item.path !== current;
    return (
      <TableRow key={item.path} data-selected={picked.has(item.path) ? '' : undefined}>
        <TableCell className='w-7 pr-2'>
          <Tick checked={picked.has(item.path)} disabled={!takeable} label={'Encode ' + fileName(item.path)} onChange={(on) => tick([item.path], on)} />
        </TableCell>
        <TableCell className='max-w-0'>
          <p className={cn('truncate font-mono text-13', nested && 'pl-5')} title={item.path}>{nested ? episodeName(fileName(item.path), item.group) : fileName(item.path)}</p>
        </TableCell>
        <TableCell numeric className='whitespace-nowrap font-mono text-13 font-semibold text-foreground'>{sizeText(item.estimate)}</TableCell>
        <TableCell numeric className='whitespace-nowrap font-mono text-13'>{sizeText(item.size)}</TableCell>
        <TableCell numeric className='whitespace-nowrap font-mono text-13 text-muted-foreground max-md:hidden'>{item.mbps.toFixed(1)} Mbit/s</TableCell>
        <TableCell numeric className='whitespace-nowrap font-mono text-13 text-muted-foreground max-md:hidden'>{codecName(item.source)}</TableCell>
        <TableCell numeric className='max-md:hidden'><Status row={item} current={current} place={places.get(item.path)} /></TableCell>
      </TableRow>
    );
  };

  const left = Object.entries(scope.left);
  const allFree = free.map((item) => item.path);
  const allPicked = allFree.length > 0 && allFree.every((path) => picked.has(path));

  return (
    <div className='flex flex-col'>
      {scope.read < scope.files && (
        <p className='flex items-center gap-2 pb-2 text-13 text-muted-foreground'><Spinner className='size-3.5' /> {scope.read.toLocaleString('en-US')} of {scope.files.toLocaleString('en-US')} files read</p>
      )}
      {scope.candidates.length === 0 ? <EmptyList>Nothing bigger than it needs to be</EmptyList> : (
          <Table variant='plain' size='sm'>
            {/* Fixed columns: a show opened or another library must not move them. */}
            <TableHeader>
              <TableRow>
                <TableHead className='w-7 pr-2'>
                  <Tick
                    checked={allPicked}
                    indeterminate={!allPicked && allFree.some((path) => picked.has(path))}
                    disabled={!allFree.length}
                    label='Tick every file'
                    onChange={(on) => tick(allFree, on)}
                  />
                </TableHead>
                <SortHeader label={flat ? 'File' : 'Show'} column='name' sort={sort} onSort={onSort} className='w-full' />
                <SortHeader label='Frees' column='estimate' sort={sort} onSort={onSort} align='right' className='min-w-[84px] md:min-w-[90px]' />
                <SortHeader label='Size' column='size' sort={sort} onSort={onSort} align='right' className='min-w-[90px]' />
                <SortHeader label='Picture' column='mbps' sort={sort} onSort={onSort} align='right' className='min-w-[98px] max-md:hidden' />
                <SortHeader label='Now' column='source' sort={sort} onSort={onSort} align='right' className='min-w-[106px] max-md:hidden' />
                <SortHeader label='State' column='status' sort={sort} onSort={onSort} align='right' className='min-w-[116px] max-md:hidden' />
              </TableRow>
            </TableHeader>
            <TableBody>
              {flat ? sorted.map((item) => row(item)) : groups.map(([group, items]) => {
                const paths = items.filter((item) => !item.queued && item.path !== current).map((item) => item.path);
                const ticked = paths.filter((path) => picked.has(path)).length;
                const expanded = open.has(group);
                const queued = items.filter((item) => item.queued).length;
                return [
                  <TableRow key={'group:' + group}>
                    <TableCell className='w-7 pr-2'>
                      <Tick
                        checked={paths.length > 0 && ticked === paths.length}
                        indeterminate={ticked > 0 && ticked < paths.length}
                        disabled={!paths.length}
                        label={'Encode every file of ' + group}
                        onChange={(on) => tick(paths, on)}
                      />
                    </TableCell>
                    <TableCell className='max-w-0'>
                      <button
                        type='button'
                        className='hit-touch flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left focus-ring'
                        aria-expanded={expanded}
                        onClick={() => setOpen((before) => {
                          const next = new Set(before);
                          if (next.has(group)) next.delete(group);
                          else next.add(group);
                          return next;
                        })}
                      >
                        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-[rotate]', expanded && 'rotate-90')} aria-hidden='true' />
                        <span className='truncate row-name'>{group || 'Other'}</span>
                        <span className='shrink-0 font-mono text-12 text-muted-foreground'>{items.length}</span>
                      </button>
                    </TableCell>
                    <TableCell numeric className='whitespace-nowrap font-mono text-13 font-semibold text-foreground'>{sizeText(items.reduce((sum, item) => sum + item.estimate, 0))}</TableCell>
                    <TableCell numeric className='whitespace-nowrap font-mono text-13'>{sizeText(items.reduce((sum, item) => sum + item.size, 0))}</TableCell>
                    <TableCell numeric className='whitespace-nowrap font-mono text-13 text-muted-foreground max-md:hidden' title='On average'>{(items.reduce((sum, item) => sum + item.mbps, 0) / items.length).toFixed(1)} Mbit/s</TableCell>
                    <TableCell numeric className='whitespace-nowrap font-mono text-13 text-muted-foreground max-md:hidden'>{[...new Set(items.map((item) => codecName(item.source)))].join(', ')}</TableCell>
                    <TableCell numeric className='max-md:hidden'>{queued > 0 && <StatusTag variant='secondary'>{queued} queued</StatusTag>}</TableCell>
                  </TableRow>,
                  ...(expanded ? items.map((item) => row(item, true)) : []),
                ];
              })}
            </TableBody>
          </Table>
      )}
      {left.length > 0 && <p className='pt-3 font-mono text-12 text-muted-foreground'>Left out: {left.map(([reason, value]) => `${value.toLocaleString('en')} ${reason}`).join(', ')}</p>}
      <SelectionBar count={chosen.length} noun='file' onClear={() => setPicked(new Set())}>
        <span className='mr-2 font-mono text-13'>frees {sizeText(chosen.reduce((sum, item) => sum + item.estimate, 0))}</span>
        <Button size='sm' onClick={() => void encode()} disabled={busy}>{busy ? <Spinner /> : <Shrink data-icon='inline-start' />} Encode</Button>
      </SelectionBar>
    </div>
  );
}

/** Videos far bigger than anyone can see: ticked, queued, and encoded again one at a time.
 *
 *  Listed: HEVC of 30 Mbit/s and more in 4K, 15 for 1080p, 10 below; and every file that is not HEVC. Left out: Dolby
 *  Vision profile 5, interlaced pictures, AV1. A result less than a fifth smaller is thrown away. */
export default function Encode() {
  const [tab, setTab] = useKept<TrackScopeName>('encode.tab', 'shows');
  const [data, , load] = usePolled<EncodeOverview>(() => api.encode(), 10000);
  if (data === null) return <Skeleton className='h-96 w-full' />;
  const scope = data.scopes[tab];
  const waiting = data.queue.filter((row) => row.path !== data.current?.path);
  return (
    <div className='flex flex-col gap-4'>
      <Running data={data} onChanged={() => void load()} />
      <div className='flex flex-col gap-2'>
        <div className='flex flex-wrap items-baseline gap-x-5 gap-y-2'>
          <ToggleGroup aria-label='Library' value={[tab]} onValueChange={(value) => value[0] && setTab(value[0] as TrackScopeName)}>
            {SCOPES.map((item) => (
              <ToggleGroupItem key={item.key} value={item.key}>{item.label} <span className='font-mono text-muted-foreground'>{data.scopes[item.key].totals.files || ''}</span></ToggleGroupItem>
            ))}
          </ToggleGroup>
          {scope.totals.files > 0 && (
            <p className='ml-auto flex items-baseline gap-2 text-13 text-muted-foreground'>
              <span className='font-display text-22 leading-none text-foreground'>{sizeText(scope.totals.saving)}</span> to free of {sizeText(scope.totals.bytes)}
            </p>
          )}
        </div>
        {/* Keyed: ticks and opened shows belong to one library. */}
        <Candidates key={tab} library={tab} scope={scope} current={data.current?.path ?? null} places={new Map(waiting.map((row, index) => [row.path, index + 1]))} onQueued={() => void load()} />
      </div>
    </div>
  );
}

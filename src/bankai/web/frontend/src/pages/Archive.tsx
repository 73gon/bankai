import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useKept } from '@/lib/kept';
import { EmptyList } from '@/components/empty-mark';
import { ChevronRight, Download, ExternalLink, HardDriveDownload, Lock, Radar, Save, Search, Upload } from '@/icons';
import { api, type ArchiveEntry, type ArchiveKind, type ArchiveTitle, type ArchiveView } from '@/lib/api';
import { usePolled } from '@/lib/polling';
import { useProgressive } from '@/lib/progressive';
import { inBatches } from '@/lib/row-picks';
import { inBackground, toast } from '@/lib/toast';
import { cn, dateText, timeAgo } from '@/lib/utils';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { formatSize } from '@/components/library/library-page';
import { QueueTick } from '@/components/queue/queue-page';
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, 
  Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem,
} from '@zonsh/ui';
import { Gauge } from '@/components/section';
import { LoadFailed } from '@/components/load-failed';
import { PathText } from '@/components/path-text';

const KINDS: Array<{ value: ArchiveKind; label: string }> = [
  { value: 'movie', label: 'Films' },
  { value: 'show', label: 'Shows' },
  { value: 'anime', label: 'Anime' },
  { value: 'manga', label: 'Manga' },
];
// Under an opened title: what the library uses first, then what it could go back to.
const STATE_ORDER: Array<ArchiveEntry['state']> = ['in_use', 'earlier', 'gone', 'substitute'];
const day = (at: number | null | undefined) => (at ? dateText(at) : '–');
type Only = 'all' | 'earlier' | 'gone' | 'dead' | 'substitute';
const ONLY: Array<{ value: Only; label: string; title: string; has: (entry: ArchiveEntry) => boolean }> = [
  { value: 'all', label: 'Everything', title: 'Every torrent downloaded', has: () => true },
  { value: 'earlier', label: 'Earlier versions', title: 'Replaced by a newer download since', has: (entry) => entry.state === 'earlier' },
  { value: 'gone', label: 'Not in library', title: 'Downloaded once, not in the library now', has: (entry) => entry.state === 'gone' },
  { value: 'dead', label: 'No seeds', title: 'Nobody shares it any more', has: (entry) => entry.seeds_state === 'dead' },
  { value: 'substitute', label: 'Substitutes', title: 'Never downloaded: a similar release, for titles whose own torrent is not known', has: (entry) => entry.state === 'substitute' },
];
type SortKey = 'name' | 'year' | 'size' | 'at';
const FIRST: Record<SortKey, SortDir> = { name: 'asc', year: 'desc', size: 'desc', at: 'desc' };
const sizeOf = (title: ArchiveTitle) => title.entries.reduce((sum, entry) => sum + (entry.state === 'in_use' ? entry.size ?? 0 : 0), 0);
const SORTERS: Record<SortKey, (title: ArchiveTitle) => string | number> = {
  name: (title) => title.name.toLocaleLowerCase(), year: (title) => title.year ?? 0, size: sizeOf, at: (title) => title.at ?? 0,
};

/**
 * Every torrent ever downloaded (web/archive.py), a row per title with its versions under it: to fetch one again,
 * go back to an earlier one, or rebuild a library a drive took with it. Its backup is one small file.
 */
export default function Archive() {
  const [kind, setKind] = useKept<ArchiveKind | 'all'>('archive.kind', 'all');
  const [only, setOnly] = useKept<Only>('archive.only', 'all');
  const [query, setQuery] = useKept('archive.query', '');
  const [sort, setSort] = useKept<SortState<SortKey>>('archive.sort', { key: 'at', dir: 'desc' });
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [backupOpen, setBackupOpen] = useState(false);
  const [rebuildOpen, setRebuildOpen] = useState(false);
  const [asking, setAsking] = useState<{ why: string; go: () => void } | null>(null);
  const [data, , load] = usePolled<ArchiveView>(() => api.archive(), 120_000);

  const inKind = useMemo(() => (data?.titles ?? []).filter((title) => kind === 'all' || title.kind === kind), [data, kind]);
  const counts = useMemo(() => Object.fromEntries(ONLY.map((row) => [row.value, inKind.filter((title) => title.entries.some(row.has)).length])) as Record<Only, number>, [inKind]);
  const rows = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const has = ONLY.find((row) => row.value === only)!.has;
    const pick = SORTERS[sort.key];
    const factor = sort.dir === 'asc' ? 1 : -1;
    return inKind
      .filter((title) => title.entries.some(has))
      .filter((title) => {
        if (!words.length) return true;
        const text = `${title.name} ${title.year ?? ''} ${title.entries.map((entry) => entry.release).join(' ')}`.toLocaleLowerCase();
        return words.every((word) => text.includes(word));
      })
      .sort((left, right) => {
        const a = pick(left);
        const b = pick(right);
        return (typeof a === 'string' ? a.localeCompare(String(b)) : a - Number(b)) * factor;
      });
  }, [inKind, only, query, sort]);
  const shown = useProgressive(rows);
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST));

  /** Download again; asked once more when it would take German audio or subtitles away. */
  function fetchAgain(name: string, run: (confirmed: boolean) => Promise<unknown>) {
    const go = (confirmed: boolean) => run(confirmed).then(
      () => { toast.success(`Queued: ${name}`); void load(); },
      (error: Error) => {
        if (!confirmed && /confirm/i.test(error.message)) setAsking({ why: error.message, go: () => void go(true) });
        else toast.error(error.message);
      },
    );
    void go(false);
  }

  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <div className='control-line flex flex-wrap items-center gap-2'>
        <ToggleGroup aria-label='Library' value={[kind]} onValueChange={(values) => { if (values[0]) { setKind(values[0] as ArchiveKind | 'all'); setOnly('all'); } }}>
          <ToggleGroupItem value='all'>All</ToggleGroupItem>
          {KINDS.map(({ value, label }) => <ToggleGroupItem key={value} value={value}>{label}</ToggleGroupItem>)}
        </ToggleGroup>
        <InputGroup className='w-56 max-sm:w-full'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Title, year or release' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter the archive' />
        </InputGroup>
        <ToggleGroup aria-label='Which torrents' className='flex-wrap' value={[only]} onValueChange={(values) => values[0] && setOnly(values[0] as Only)}>
          {ONLY.filter((row) => row.value === 'all' || counts[row.value] > 0 || only === row.value).map((row) => (
            <ToggleGroupItem key={row.value} value={row.value} title={row.title}>
              {row.label} <span className='font-mono text-muted-foreground'>{counts[row.value]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className='ml-auto flex items-center gap-1.5'>
          <Button variant='ghost' size='sm' onClick={() => setRebuildOpen(true)} title='Download again what the library no longer has'>
            <HardDriveDownload data-icon='inline-start' /> Rebuild
          </Button>
          <Button variant='ghost' size='sm' onClick={() => setBackupOpen(true)} title={data?.backup.problem ?? undefined}>
            <Save data-icon='inline-start' /> Backup
            {data && <span className={cn('font-mono text-12', data.backup.problem ? 'text-warning' : 'text-muted-foreground')}>{data.backup.problem ? 'problem' : data.backup.at ? timeAgo(data.backup.at) : 'none yet'}</span>}
          </Button>
        </div>
      </div>

      {/* How much of each library can be fetched again: its files whose torrent is kept here. */}
      {data && (
        <div className='grid gap-x-10 sm:grid-cols-3'>
          {KINDS.filter(({ value }) => value !== 'manga' && (kind === 'all' || kind === value) && data.totals[value].held > 0).map(({ value, label }) => {
            const { held, covered } = data.totals[value];
            return (
              <Gauge
                key={value}
                label={label}
                value={covered}
                max={held}
                warn={false}
                className='grid-cols-[3rem_minmax(2rem,1fr)_minmax(8rem,auto)]'
                text={<>{covered.toLocaleString('en')} <span className='text-muted-foreground'>of {held.toLocaleString('en')}</span></>}
                title={`${value === 'movie' ? 'Films' : 'Episodes'} in the library whose torrent is kept`}
              />
            );
          })}
        </div>
      )}

      {data === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <EmptyList>{query ? 'Nothing matches' : 'Nothing kept yet'}</EmptyList>
      ) : (
        <Table variant='plain' size='sm' className='page-ground' containerProps={{ className: 'min-h-0 flex-1 overflow-auto', 'data-keep-scroll': 'rows' } as object}>
          <TableHeader className='sticky top-0 z-10 bg-card'>
            <TableRow>
              <SortHeader label='Title' column='name' sort={sort} onSort={toggleSort} className='pl-14' />
              <SortHeader label='Year' column='year' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <TableHead className='max-lg:hidden'>Episodes</TableHead>
              <TableHead className='max-md:hidden'>In use</TableHead>
              <TableHead className='max-xl:hidden'>Other versions</TableHead>
              <TableHead className='max-md:hidden'>Seeds</TableHead>
              <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Downloaded' column='at' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((title) => (
              <TitleRows
                key={title.key}
                title={title}
                only={only}
                open={opened.has(title.key)}
                onOpen={() => setOpened((current) => { const next = new Set(current); if (next.has(title.key)) next.delete(title.key); else next.add(title.key); return next; })}
                onFetch={fetchAgain}
                onChecked={() => void load()}
              />
            ))}
          </TableBody>
        </Table>
      )}

      <BackupDialog open={backupOpen} onOpenChange={setBackupOpen} backup={data?.backup ?? null} onChanged={() => void load()} />
      <RebuildDialog open={rebuildOpen} onOpenChange={setRebuildOpen} titles={data?.titles ?? []} />
      <AlertDialog open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace them anyway?</AlertDialogTitle>
            <AlertDialogDescription>{asking?.why}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setAsking(null)}>Cancel</Button>
            <Button onClick={() => { asking?.go(); setAsking(null); }}>Replace</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const STATE: Record<ArchiveEntry['state'], { label: string; variant: 'success' | 'muted' | 'warning' | 'info'; title: string }> = {
  in_use: { label: 'In use', variant: 'success', title: 'The library’s file came from this torrent' },
  earlier: { label: 'Earlier', variant: 'muted', title: 'A newer download took its place' },
  gone: { label: 'Not in library', variant: 'warning', title: 'Downloaded once; the library does not have it now' },
  substitute: { label: 'Substitute', variant: 'info', title: 'Never downloaded: a release like the one in the library, whose own torrent is not known' },
};

function Seeds({ entry }: { entry: ArchiveEntry }) {
  if (entry.private) return <span className='inline-flex items-center gap-1 text-muted-foreground' title='A private tracker’s torrent: never asked for in public'><Lock className='size-3' /> private</span>;
  const tone = { alive: 'bg-success', unsure: 'bg-warning', dead: 'bg-destructive' }[entry.seeds_state ?? 'unsure'];
  if (!entry.seeds_state) return <span className='text-muted-foreground' title='Asked about once a month, a few an hour'>not checked</span>;
  return (
    <span className='inline-flex items-baseline gap-1.5 tabular-nums' title={entry.checked_at ? `Checked ${timeAgo(entry.checked_at)}` : undefined}>
      <span aria-hidden='true' className={cn('state-dot self-center', tone)} />
      {entry.seeds_state === 'dead' ? 'dead' : entry.seeds_state === 'unsure' ? 'no answer' : `${entry.seeds} seed${entry.seeds === 1 ? '' : 's'}`}
    </span>
  );
}

function TitleRows({ title, only, open, onOpen, onFetch, onChecked }: {
  title: ArchiveTitle;
  only: Only;
  open: boolean;
  onOpen: () => void;
  onFetch: (name: string, run: (confirmed: boolean) => Promise<unknown>) => void;
  onChecked: () => void;
}) {
  const [others, setOthers] = useState<Array<{ hash: string; release: string; size: number | null; seeders: number | null }> | null>(null);
  const has = ONLY.find((row) => row.value === only)!.has;
  const entries = title.entries.filter(has);
  const current = title.entries.filter((entry) => entry.state === 'in_use');
  const alive = current.filter((entry) => entry.seeds_state === 'alive').length;
  const dead = current.filter((entry) => entry.seeds_state === 'dead').length;
  const askable = entries.filter((entry) => !entry.private);
  const ordered = [...entries].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || (b.at ?? 0) - (a.at ?? 0));
  const lost = !title.in_library && title.kind !== 'manga';
  const rest = title.entries.length - current.length;
  const more = [
    rest > 0 ? `${rest} kept` : null,
    title.alternatives ? `${title.alternatives} known` : null,
  ].filter(Boolean).join(', ');
  return (
    <>
      <TableRow className={cn('data-row cursor-pointer', open && 'bg-lifted hover:bg-lifted')} onClick={onOpen}>
        <TableCell className='w-[34%] max-w-0 py-1 max-md:w-full'>
          <button type='button' aria-expanded={open} className='hit-touch flex max-w-full items-center gap-2 text-left focus-ring' onClick={(event) => { event.stopPropagation(); onOpen(); }}>
            <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
            <AnimePoster url={title.cover} title={title.name} className='w-6 shrink-0 rounded-cover' />
            <span className='truncate row-name' title={title.name}>{title.name}</span>
            <span className='shrink-0 font-mono text-12 text-muted-foreground md:hidden'>{title.year ?? ''}</span>
            {lost && <span className='flex shrink-0 md:hidden'><StatusTag variant='warning'>Not in library</StatusTag></span>}
          </button>
        </TableCell>
        <TableCell className='font-mono text-13 text-muted-foreground max-md:hidden'>{title.year ?? '–'}</TableCell>
        <TableCell className='whitespace-nowrap font-mono text-13 max-lg:hidden'>
          {title.held > 1 ? <span className={title.covered < title.held ? 'text-foreground-soft' : 'text-success'}>{title.covered}<span className='text-muted-foreground'>/{title.held}</span></span> : <span className='text-muted-foreground'>–</span>}
        </TableCell>
        <TableCell className='w-[34%] max-w-0 max-md:hidden'>
          <span className='block truncate font-mono text-13 text-foreground-soft' title={current[0]?.release}>
            {current.length === 1 ? current[0].release : current.length ? `${current.length} torrents` : lost ? <StatusTag variant='warning'>Not in library</StatusTag> : '–'}
          </span>
        </TableCell>
        <TableCell className='whitespace-nowrap font-mono text-13 text-muted-foreground max-xl:hidden'>{more || '–'}</TableCell>
        <TableCell className='whitespace-nowrap font-mono text-13 max-md:hidden'>
          {current.length === 1 ? <Seeds entry={current[0]} /> : current.length ? (
            <span className={dead ? 'text-warning' : 'text-muted-foreground'}>{alive || dead ? `${alive} seeded${dead ? `, ${dead} dead` : ''}` : 'not checked'}</span>
          ) : '–'}
        </TableCell>
        <TableCell numeric className='whitespace-nowrap max-md:hidden'>{sizeOf(title) ? formatSize(sizeOf(title)) : '–'}</TableCell>
        <TableCell numeric className='whitespace-nowrap text-muted-foreground max-md:hidden'>{day(title.at)}</TableCell>
      </TableRow>
      {open && (
        <TableRow className='bg-card hover:bg-card'>
          <TableCell colSpan={8} className='max-w-0 whitespace-normal py-1.5 pl-9 max-md:pl-3'>
            <ul className='flex flex-col md:pl-8'>
              {ordered.map((entry, index) => (
                <Version
                  key={entry.id}
                  // The state once, over the versions it is said of.
                  state={ordered[index - 1]?.state === entry.state ? null : STATE[entry.state]}
                  release={entry.release}
                  facts={(
                    <>
                      {entry.no_german && <span className='text-warning'>no German</span>}
                      {entry.covers && <span className='truncate'>{entry.covers}</span>}
                      {/* A slot of its own: the dots stand in one line, and what comes before them ends in one. */}
                      <span className='md:w-[5.5rem] md:shrink-0'><Seeds entry={entry} /></span>
                    </>
                  )}
                  size={entry.size}
                  at={entry.state === 'substitute' ? null : entry.at}
                  url={entry.info_url}
                  action={title.kind === 'manga' ? null : entry.state === 'earlier' ? 'Go back' : 'Get again'}
                  hint={title.in_library ? 'Takes the place of what the library has' : 'Into the library'}
                  onGet={() => onFetch(entry.release, (confirmed) => api.archiveDownload(entry.id, confirmed))}
                />
              ))}
              {others?.map((other, index) => (
                <Version
                  key={other.hash}
                  state={index ? null : { label: 'Never downloaded', variant: 'muted', title: 'Found, not downloaded' }}
                  release={other.release}
                  facts={<span>{other.seeders ?? 0} seeds listed</span>}
                  size={other.size}
                  action='Get'
                  hint='Takes the place of what the library has'
                  onGet={() => onFetch(other.release, (confirmed) => api.archiveAlternativeDownload(other.hash, confirmed))}
                />
              ))}
            </ul>
            <div className='flex gap-1 pt-1 md:pl-6'>
              {title.alternatives > 0 && !others && (
                <Button size='sm' variant='ghost' onClick={() => void api.archiveAlternatives(title.entries[0].id).then((answer) => setOthers(answer.releases), (error: Error) => toast.error(error.message))}>
                  <Search data-icon='inline-start' /> {title.alternatives} other release{title.alternatives === 1 ? '' : 's'}
                </Button>
              )}
              {askable.length > 0 && (
                <Button size='sm' variant='ghost' onClick={() => void inBackground(api.archiveCheck(askable.slice(0, 60).map((entry) => entry.id)), {
                  loading: 'Asking who still has them…', success: (result) => `${result.alive} of ${result.checked} are still seeded`,
                }).then(onChecked, () => undefined)}>
                  <Radar data-icon='inline-start' /> Check seeds
                </Button>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/** One torrent of an opened title, a line each: what it is to the library, its name and facts, and fetching it. */
function Version({ state, release, facts, size, at, url, action, hint, onGet }: {
  state: { label: string; variant: 'success' | 'muted' | 'warning' | 'info'; title: string } | null;
  release: string;
  facts: ReactNode;
  size: number | null | undefined;
  at?: number | null;
  url?: string | null;
  action: string | null;
  hint: string;
  onGet: () => void;
}) {
  return (
    <li className='grid min-h-8 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 border-t border-border py-0.5 first:border-t-0 md:grid-cols-[7.5rem_minmax(0,1fr)_minmax(0,14rem)_5rem_5.5rem_7.5rem]'>
      <span className='max-md:col-span-2'>{state && <StatusTag variant={state.variant} title={state.title}>{state.label}</StatusTag>}</span>
      <span className='flex min-w-0 items-center gap-1.5 max-md:col-span-2'>
        <span className='truncate font-mono text-13 text-foreground' title={release}>{release}</span>
        {url && <a href={url} target='_blank' rel='noreferrer' aria-label={'Page of ' + release} title='Its page' className='hit-touch shrink-0 text-muted-foreground hover:text-foreground focus-ring'><ExternalLink className='size-3.5' /></a>}
      </span>
      <span className='flex min-w-0 items-center justify-end gap-3 whitespace-nowrap font-mono text-13 text-muted-foreground max-md:justify-start'>{facts}</span>
      <span className='text-right font-mono text-13 max-md:hidden'>{size ? formatSize(size) : '–'}</span>
      <span className='text-right font-mono text-13 text-muted-foreground max-md:hidden'>{day(at)}</span>
      <span className='text-right'>{action && <Button size='sm' variant='ghost' onClick={onGet} title={hint}><Download data-icon='inline-start' /> {action}</Button>}</span>
    </li>
  );
}

function BackupDialog({ open, onOpenChange, backup, onChanged }: {
  open: boolean; onOpenChange: (open: boolean) => void; backup: ArchiveView['backup'] | null; onChanged: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size='sm'>
        <DialogHeader>
          <DialogTitle>Backup</DialogTitle>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-3'>
          {backup?.at ? (
            <div>
              <p className='text-foreground'>Saved {dateText(backup.at, true)}</p>
              <ul className='mt-1 font-mono text-12 text-muted-foreground'>{backup.places.map((place) => <li key={place}><PathText path={place} /></li>)}</ul>
            </div>
          ) : <p className='text-muted-foreground'>Not saved yet.</p>}
          {backup?.problem && <p className='text-warning'>{backup.problem}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant='ghost' className='sm:mr-auto sm:-ml-4.5' onClick={() => file.current?.click()}><Upload data-icon='inline-start' /> Restore</Button>
            <Button variant='secondary' onClick={() => void inBackground(api.archiveBackup(), {
              loading: 'Saving…', success: (result) => (result.saved ? `Saved in ${result.saved} place${result.saved === 1 ? '' : 's'}` : result.problem ?? 'No drive to save it on'),
            }).then(onChanged, () => undefined)}>
              <Save data-icon='inline-start' /> Save now
            </Button>
            <Button nativeButton={false} render={<a href='/api/archive/backup' download />}><Download data-icon='inline-start' /> Download</Button>
            <input ref={file} type='file' accept='.zip,application/zip' className='hidden' aria-label='Backup file' onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = '';
              if (!chosen) return;
              void inBackground(api.archiveRestore(chosen), { loading: 'Reading the backup…', success: (result) => `${result.added.toLocaleString('en')} torrents added` }).then(onChanged, () => undefined);
            }} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What was downloaded once and is not in the library: ticked and fetched again, a few at a time by the queue. */
function RebuildDialog({ open, onOpenChange, titles }: { open: boolean; onOpenChange: (open: boolean) => void; titles: ArchiveTitle[] }) {
  const [lost, , again, failed] = usePolled(() => api.archiveLost(), 600_000, [], open, true);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const names = useMemo(() => new Map(titles.map((title) => [title.key, title])), [titles]);
  const groups = useMemo(() => {
    const out = new Map<string, NonNullable<typeof lost>['entries']>();
    for (const entry of lost?.entries ?? []) out.set(entry.key, [...(out.get(entry.key) ?? []), entry]);
    return [...out.entries()].map(([key, entries]) => ({
      key, entries, name: names.get(key)?.name ?? entries[0].release, whole: !names.get(key)?.in_library, size: entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0),
      dead: entries.filter((entry) => entry.seeds_state === 'dead').length,
    })).sort((a, b) => a.name.localeCompare(b.name));
  }, [lost, names]);
  const chosen = groups.filter((group) => ticked.has(group.key)).flatMap((group) => group.entries);
  function go() {
    onOpenChange(false);
    setTicked(new Set());
    void inBackground(inBatches(chosen, (entry) => api.archiveDownload(entry.id)), {
      loading: `Queuing ${chosen.length} torrents…`,
      success: (failed) => {
        failed.slice(0, 3).forEach((one) => toast.warning(`${one.item.release}: ${one.error}`));
        return `${chosen.length - failed.length} queued${failed.length ? `, ${failed.length} could not be` : ''}`;
      },
    }).catch(() => undefined);
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size='lg' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>Not in the library any more</DialogTitle>
        </DialogHeader>
        <DialogBody className='flex min-h-0 flex-col gap-3'>
          {lost === null ? (failed ? <LoadFailed message={failed} onRetry={() => void again()} /> : <div className='flex min-h-60 items-center justify-center'><Spinner /></div>) : groups.length === 0 ? <EmptyList>The library has everything</EmptyList> : (
            <>
              <div className='flex items-center gap-3'>
                <QueueTick label='Select all' checked={ticked.size === groups.length} indeterminate={ticked.size > 0 && ticked.size < groups.length}
                  onChange={(on) => setTicked(on ? new Set(groups.map((group) => group.key)) : new Set())} />
                <span className='text-muted-foreground'>{groups.length} titles</span>
                <Button size='sm' className='ml-auto' disabled={chosen.length === 0} onClick={go}><Download data-icon='inline-start' /> Download {chosen.length}</Button>
              </div>
              <ul className='min-h-0 flex-1 divide-y divide-border overflow-auto border-t border-border'>
                {groups.map((group) => (
                  <li key={group.key} className='flex min-h-8 items-center gap-3 py-0.5 text-13'>
                    <QueueTick label={'Select ' + group.name} checked={ticked.has(group.key)} onChange={(on) => setTicked((current) => { const next = new Set(current); if (on) next.add(group.key); else next.delete(group.key); return next; })} />
                    <span className='min-w-0 flex-1 truncate' title={group.entries.map((entry) => entry.release).join('\n')}>{group.name}</span>
                    <span className='shrink-0 font-mono text-12 text-muted-foreground'>
                      {[group.whole ? null : 'some episodes', `${group.entries.length} torrent${group.entries.length === 1 ? '' : 's'}`, group.size ? formatSize(group.size) : null, group.dead ? `${group.dead} dead` : null].filter(Boolean).join(', ')}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

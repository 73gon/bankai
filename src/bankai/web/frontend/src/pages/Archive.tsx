import { useMemo, useRef, useState } from 'react';
import { Archive as ArchiveIcon, BookOpen, ChevronRight, Download, ExternalLink, Film, HardDriveDownload, Lock, Radar, Save, Search, Sparkles, Tv, Upload } from 'lucide-react';
import { api, type ArchiveEntry, type ArchiveKind, type ArchiveTitle, type ArchiveView } from '@/lib/api';
import { usePolled } from '@/lib/polling';
import { useProgressive } from '@/lib/progressive';
import { inBatches } from '@/lib/row-picks';
import { inBackground, toast } from '@/lib/toast';
import { cn, timeAgo } from '@/lib/utils';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { formatSize } from '@/components/library/library-page';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle,
  Empty, EmptyDescription, EmptyMedia, EmptyTitle, InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsList, TabsTab, ToggleGroup, ToggleGroupItem,
} from '@zonsh/ui';

const KINDS: Array<{ value: ArchiveKind; label: string; icon: typeof Film }> = [
  { value: 'movie', label: 'Films', icon: Film },
  { value: 'show', label: 'Shows', icon: Tv },
  { value: 'anime', label: 'Anime', icon: Sparkles },
  { value: 'manga', label: 'Manga', icon: BookOpen },
];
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
  const [kind, setKind] = useState<ArchiveKind | 'all'>('all');
  const [only, setOnly] = useState<Only>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'at', dir: 'desc' });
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
      <div className='flex flex-wrap items-center gap-2'>
        <Tabs value={kind} onValueChange={(value) => { setKind(value as ArchiveKind | 'all'); setOnly('all'); }} className='w-auto'>
          <TabsList>
            <TabsTab value='all'>All</TabsTab>
            {KINDS.map(({ value, label, icon: Icon }) => <TabsTab key={value} value={value}><Icon data-icon='inline-start' /> {label}</TabsTab>)}
          </TabsList>
        </Tabs>
        <ToggleGroup aria-label='Which torrents' value={[only]} onValueChange={(values) => values[0] && setOnly(values[0] as Only)}>
          {ONLY.filter((row) => row.value === 'all' || counts[row.value] > 0 || only === row.value).map((row) => (
            <ToggleGroupItem key={row.value} value={row.value} title={row.title}>
              {row.label} <span className='ml-1 font-mono text-[0.68rem] tabular-nums text-muted-foreground'>{counts[row.value]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <InputGroup className='w-56'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Title, year or release' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter the archive' />
        </InputGroup>
        <div className='ml-auto flex items-center gap-2'>
          <Button variant='secondary' onClick={() => setRebuildOpen(true)} title='Download again what the library no longer has'>
            <HardDriveDownload data-icon='inline-start' /> Rebuild
          </Button>
          <Button variant='secondary' onClick={() => setBackupOpen(true)}>
            <Save data-icon='inline-start' /> Backup
          </Button>
        </div>
      </div>

      {data && (
        <div className='flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground'>
          {KINDS.filter(({ value }) => value !== 'manga' && (kind === 'all' || kind === value) && data.totals[value].held > 0).map(({ value, label }) => {
            const { held, covered } = data.totals[value];
            return (
              <span key={value} title={`${covered.toLocaleString()} of ${held.toLocaleString()} ${value === 'movie' ? 'films' : 'episodes'} in the library came from a torrent kept here`} className='inline-flex items-center gap-2'>
                {label}
                <span className='h-1.5 w-24 overflow-hidden rounded-full bg-muted'><span className='block h-full rounded-full bg-success' style={{ width: `${(covered / held) * 100}%` }} /></span>
                <span className='font-mono tabular-nums text-foreground'>{covered.toLocaleString()} / {held.toLocaleString()}</span>
              </span>
            );
          })}
          <span className='ml-auto'>{data.backup.problem ? <span className='text-warning'>Backup problem: {data.backup.problem}</span> : data.backup.at ? `Backup saved ${timeAgo(data.backup.at)}` : 'No backup saved yet'}</span>
        </div>
      )}

      {data === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyMedia><ArchiveIcon /></EmptyMedia>
          <EmptyTitle>{query ? 'Nothing matches' : 'Nothing here'}</EmptyTitle>
          <EmptyDescription>Every torrent that finishes downloading is kept here.</EmptyDescription>
        </Empty>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 flex-1 overflow-auto' }}>
          <TableHeader className='sticky top-0 z-10 bg-(--secondary)'>
            <TableRow>
              <TableHead className='w-10'><span className='sr-only'>Cover</span></TableHead>
              <SortHeader label='Title' column='name' sort={sort} onSort={toggleSort} />
              <SortHeader label='Year' column='year' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <TableHead className='max-md:hidden'>In use</TableHead>
              <TableHead className='max-md:hidden'>Seeds</TableHead>
              <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Downloaded' column='at' sort={sort} onSort={toggleSort} className='max-md:hidden' />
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
      <Dialog open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null); }}>
        <DialogContent size='sm'>
          <DialogHeader>
            <DialogTitle>Replace them anyway?</DialogTitle>
            <DialogDescription>{asking?.why}</DialogDescription>
          </DialogHeader>
          <DialogBody className='flex justify-end gap-2'>
            <Button variant='ghost' onClick={() => setAsking(null)}>Cancel</Button>
            <Button onClick={() => { asking?.go(); setAsking(null); }}>Replace</Button>
          </DialogBody>
        </DialogContent>
      </Dialog>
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
    <span className='inline-flex items-center gap-1.5 tabular-nums' title={entry.checked_at ? `Checked ${timeAgo(entry.checked_at)}` : undefined}>
      <span aria-hidden='true' className={cn('size-1.5 rounded-full', tone)} />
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
  const Icon = KINDS.find((row) => row.value === title.kind)!.icon;
  const askable = entries.filter((entry) => !entry.private);
  return (
    <>
      <TableRow className='data-row cursor-pointer' onClick={onOpen}>
        <TableCell className='w-10 py-1'><AnimePoster url={title.cover} title={title.name} className='w-8 rounded-sm' /></TableCell>
        <TableCell className='max-w-80 py-1.5 max-md:max-w-0 max-md:w-full'>
          <button type='button' aria-expanded={open} className='flex max-w-full items-center gap-1.5 rounded-sm text-left focus-ring' onClick={(event) => { event.stopPropagation(); onOpen(); }}>
            <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
            <Icon className='size-3.5 shrink-0 text-muted-foreground max-md:hidden' />
            <span className='truncate font-medium text-foreground' title={title.name}>{title.name}</span>
            <span className='shrink-0 font-mono text-xs text-muted-foreground md:hidden'>{title.year ?? ''}</span>
          </button>
          <div className='truncate pl-5 text-[0.68rem] text-muted-foreground'>
            {[
              `${title.entries.length} torrent${title.entries.length === 1 ? '' : 's'}`,
              title.held > 1 ? `${title.covered} of ${title.held} episodes` : null,
              !title.in_library && title.kind !== 'manga' ? 'not in library' : null,
              title.alternatives ? `${title.alternatives} other release${title.alternatives === 1 ? '' : 's'} known` : null,
            ].filter(Boolean).join(' · ')}
          </div>
        </TableCell>
        <TableCell className='py-1.5 font-mono text-xs tabular-nums text-muted-foreground max-md:hidden'>{title.year ?? '–'}</TableCell>
        <TableCell className='max-w-[18rem] py-1.5 max-md:hidden'>
          <span className='block truncate font-mono text-xs text-foreground' title={current[0]?.release}>
            {current.length === 1 ? current[0].release : current.length ? `${current.length} torrents` : '–'}
          </span>
        </TableCell>
        <TableCell className='whitespace-nowrap py-1.5 text-xs max-md:hidden'>
          {current.length === 1 ? <Seeds entry={current[0]} /> : current.length ? (
            <span className={cn('tabular-nums', dead ? 'text-warning' : 'text-muted-foreground')}>{alive || dead ? `${alive} seeded${dead ? ` · ${dead} dead` : ''}` : 'not checked'}</span>
          ) : '–'}
        </TableCell>
        <TableCell numeric className='py-1.5 text-xs max-md:hidden'>{sizeOf(title) ? formatSize(sizeOf(title)) : '–'}</TableCell>
        <TableCell className='whitespace-nowrap py-1.5 font-mono text-[0.68rem] tabular-nums text-muted-foreground max-md:hidden'>{title.at ? new Date(title.at * 1000).toLocaleDateString() : '–'}</TableCell>
      </TableRow>
      {open && (
        <TableRow className='bg-muted/25 hover:bg-muted/25'>
          <TableCell colSpan={7} className='max-w-0 py-2 pl-12 max-md:pl-3'>
            <ul className='flex flex-col divide-y divide-border/50'>
              {entries.map((entry) => (
                <li key={entry.id} className='flex items-center gap-3 py-1.5 max-md:flex-wrap'>
                  <StatusTag variant={STATE[entry.state].variant} title={STATE[entry.state].title} className='shrink-0'>{STATE[entry.state].label}</StatusTag>
                  <div className='min-w-0 flex-1 max-md:order-first max-md:basis-full'>
                    <div className='truncate font-mono text-xs text-foreground' title={entry.release}>{entry.release}</div>
                    <div className='flex flex-wrap gap-x-3 text-[0.68rem] text-muted-foreground'>
                      {entry.no_german && <span className='text-warning'>without German</span>}
                      {entry.covers && <span>{entry.covers}</span>}
                      {entry.size ? <span>{formatSize(entry.size)}</span> : null}
                      {entry.state !== 'substitute' && entry.at ? <span>downloaded {new Date(entry.at * 1000).toLocaleDateString()}</span> : null}
                      <Seeds entry={entry} />
                    </div>
                  </div>
                  {entry.info_url && (
                    <Button size='icon-sm' variant='ghost' nativeButton={false} render={<a href={entry.info_url} target='_blank' rel='noreferrer' />} aria-label={'Page of ' + entry.release} title='Its page'><ExternalLink /></Button>
                  )}
                  {title.kind !== 'manga' && (
                    <Button size='sm' variant='secondary' onClick={() => onFetch(entry.release, (confirmed) => api.archiveDownload(entry.id, confirmed))}
                      title={title.in_library ? 'Download it again: it takes the place of what the library has' : 'Download it into the library'}>
                      <Download data-icon='inline-start' /> {entry.state === 'earlier' ? 'Go back to it' : 'Get again'}
                    </Button>
                  )}
                </li>
              ))}
              {others?.map((other) => (
                <li key={other.hash} className='flex items-center gap-3 py-1.5 max-md:flex-wrap'>
                  <StatusTag variant='muted' className='shrink-0' title='Found, not downloaded'>Other</StatusTag>
                  <div className='min-w-0 flex-1 max-md:order-first max-md:basis-full'>
                    <div className='truncate font-mono text-xs text-foreground' title={other.release}>{other.release}</div>
                    <div className='text-[0.68rem] text-muted-foreground'>{[other.size ? formatSize(other.size) : null, `${other.seeders ?? 0} seeds listed`].filter(Boolean).join(' · ')}</div>
                  </div>
                  <Button size='sm' variant='secondary' onClick={() => onFetch(other.release, (confirmed) => api.archiveAlternativeDownload(other.hash, confirmed))}>
                    <Download data-icon='inline-start' /> Get this one
                  </Button>
                </li>
              ))}
            </ul>
            <div className='mt-2 flex gap-2'>
              {title.alternatives > 0 && !others && (
                <Button size='sm' variant='ghost' onClick={() => void api.archiveAlternatives(title.entries[0].id).then((answer) => setOthers(answer.releases), (error: Error) => toast.error(error.message))}>
                  Show {title.alternatives} other release{title.alternatives === 1 ? '' : 's'}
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

function BackupDialog({ open, onOpenChange, backup, onChanged }: {
  open: boolean; onOpenChange: (open: boolean) => void; backup: ArchiveView['backup'] | null; onChanged: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size='sm'>
        <DialogHeader>
          <DialogTitle>Backup of the archive</DialogTitle>
          <DialogDescription>
            One small file with every torrent. It is saved to the library drives every week. Keep a copy outside this computer too.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-4 text-sm'>
          {backup?.at ? (
            <div>
              <p className='text-foreground'>Last saved {new Date(backup.at * 1000).toLocaleString()}</p>
              <ul className='mt-1 font-mono text-xs text-muted-foreground'>{backup.places.map((place) => <li key={place} className='break-all'>{place}</li>)}</ul>
            </div>
          ) : <p className='text-muted-foreground'>Not saved yet.</p>}
          {backup?.problem && <p className='text-warning'>{backup.problem}</p>}
          <div className='flex flex-wrap gap-2'>
            <Button nativeButton={false} render={<a href='/api/archive/backup' download />}><Download data-icon='inline-start' /> Download it</Button>
            <Button variant='secondary' onClick={() => void inBackground(api.archiveBackup(), {
              loading: 'Saving…', success: (result) => (result.saved ? `Saved in ${result.saved} place${result.saved === 1 ? '' : 's'}` : result.problem ?? 'No drive to save it on'),
            }).then(onChanged, () => undefined)}>
              <Save data-icon='inline-start' /> Save to the drives now
            </Button>
            <Button variant='ghost' onClick={() => file.current?.click()}><Upload data-icon='inline-start' /> Restore from a backup</Button>
            <input ref={file} type='file' accept='.zip,application/zip' className='hidden' aria-label='Backup file' onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = '';
              if (!chosen) return;
              void inBackground(api.archiveRestore(chosen), { loading: 'Reading the backup…', success: (result) => `${result.added.toLocaleString()} torrents added` }).then(onChanged, () => undefined);
            }} />
          </div>
          <p className='text-xs text-muted-foreground'>Restoring only adds what is missing here; nothing is downloaded by it. Rebuild does that.</p>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** What was downloaded once and is not in the library: ticked and fetched again, a few at a time by the queue. */
function RebuildDialog({ open, onOpenChange, titles }: { open: boolean; onOpenChange: (open: boolean) => void; titles: ArchiveTitle[] }) {
  const [lost] = usePolled(() => api.archiveLost(), 600_000, [], open);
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
          <DialogTitle>Rebuild the library</DialogTitle>
          <DialogDescription>
            What was downloaded once and is not in the library now: lost, or deleted by you. Tick what you want back; the queue takes a few at a time.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='flex min-h-0 flex-col gap-3'>
          {lost === null ? <Spinner /> : groups.length === 0 ? <p className='text-sm text-muted-foreground'>The library has everything the archive knows.</p> : (
            <>
              <div className='flex items-center gap-3 text-sm'>
                <QueueTick label='Select all' checked={ticked.size === groups.length} indeterminate={ticked.size > 0 && ticked.size < groups.length}
                  onChange={(on) => setTicked(on ? new Set(groups.map((group) => group.key)) : new Set())} />
                <span className='text-muted-foreground'>{groups.length} titles</span>
                <Button size='sm' className='ml-auto' disabled={chosen.length === 0} onClick={go}><Download data-icon='inline-start' /> Download {chosen.length}</Button>
              </div>
              <ul className='min-h-0 flex-1 divide-y divide-border/50 overflow-auto'>
                {groups.map((group) => (
                  <li key={group.key} className='flex items-center gap-3 py-1.5 text-sm'>
                    <QueueTick label={'Select ' + group.name} checked={ticked.has(group.key)} onChange={(on) => setTicked((current) => { const next = new Set(current); if (on) next.add(group.key); else next.delete(group.key); return next; })} />
                    <span className='min-w-0 flex-1 truncate' title={group.entries.map((entry) => entry.release).join('\n')}>{group.name}</span>
                    <span className='shrink-0 text-xs text-muted-foreground'>
                      {[group.whole ? null : 'some episodes', `${group.entries.length} torrent${group.entries.length === 1 ? '' : 's'}`, group.size ? formatSize(group.size) : null, group.dead ? `${group.dead} dead` : null].filter(Boolean).join(' · ')}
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

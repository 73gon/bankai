import { usePolled } from '@/lib/polling';
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { Download, Film, Link2, RefreshCw, Search, ShieldCheck, Tv, UserPlus, Users, X, Radar } from 'lucide-react';
import { api, type DiscoverItem, type MasReview as Review, type MasReviewRelease, type MasReviewTitle, type MasUploaders } from '@/lib/api';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { ReleaseLine } from '@/components/release-line';
import { SwarmSeeds, seedFact } from '@/components/swarm-seeds';
import { formatSize } from '@/components/library/library-page';
import { useProgressive } from '@/lib/progressive';
import { timeAgo } from '@/lib/utils';
import { inBatches, useRowPicks } from '@/lib/row-picks';
import { SelectionBar } from '@/components/selection-bar';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle,
  Empty, EmptyMedia, EmptyTitle, InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsList, TabsTab, ToggleGroup, ToggleGroupItem,
} from '@zonsh/ui';

type Kind = 'all' | 'movie' | 'show';

/**
 * German-dubbed films and shows found on the indexers (web/mas_releases.py), waiting for a word:
 * Download takes one into the library's German folder, Remove offers it no more. Releases no TMDB
 * title answered for wait under Unmatched, to be linked by hand, downloaded or removed.
 */
/**
 * Uploaders followed for German audio their names do not say: QxR's dual-audio encodes name only
 * "English", the German track is in the description's MediaInfo. Read a slice at a time.
 */
function UploadersButton() {
  const [open, setOpen] = useState(false);
  const [data, setData] = usePolled<MasUploaders>(() => api.masUploaders(), 15000, [], open);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function act(run: () => Promise<MasUploaders>) {
    setBusy(true);
    try {
      const next = await run();
      setData((old) => ({ ...old, ...next }));
      setName('');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }
  const [site, setSite] = useState('kickass');
  const sites = data?.sites ?? [{ id: 'kickass', label: 'kickasstorrents' }];
  return (
    <>
      <Button variant='secondary' onClick={() => setOpen(true)} title='Uploaders whose releases are read for German audio their names do not say'>
        <Users data-icon='inline-start' /> Uploaders
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size='lg'>
          <DialogHeader>
            <DialogTitle>Uploaders followed</DialogTitle>
            <DialogDescription>Their uploads with a German audio track in the MediaInfo come into the review.</DialogDescription>
          </DialogHeader>
          <DialogBody className='flex flex-col gap-3'>
            {data === null ? <Spinner /> : data.uploaders.length === 0 ? (
              <p className='text-sm text-muted-foreground'>Nobody followed yet.</p>
            ) : (
              <ul className='flex flex-col divide-y divide-border/60'>
                {data.uploaders.map((row) => (
                  <li key={row.site + row.name} className='flex items-center gap-3 py-2 text-sm'>
                    <span className='font-medium text-foreground'>{row.name}</span>
                    <span className='text-xs text-muted-foreground'>{row.label}</span>
                    <span className='ml-auto text-xs text-muted-foreground'>
                      {row.read.toLocaleString()} read · <span className='text-success'>{row.german} German</span> ·{' '}
                      {row.site === 'tpb'
                        ? row.blocked_until
                          ? <span className='text-warning' title='The Pirate Bay answered "too many requests": bankai waits before asking again'>{row.unread} waiting, The Pirate Bay asked to wait until {new Date(row.blocked_until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                          : row.unread ? `${row.unread} descriptions to read` : 'newest 50 read'
                        : row.done ? 'every upload read' : `reading back, page ${row.back_to_page ?? 1}`}
                    </span>
                    <Button size='icon-sm' variant='ghost' aria-label={`Stop following ${row.name}`} disabled={busy}
                      onClick={() => void act(() => api.masUnfollowUploader(row.site, row.name))}>
                      <X />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <form className='flex gap-2' onSubmit={(event) => { event.preventDefault(); if (name.trim()) void act(() => api.masFollowUploader(site, name.trim())); }}>
              <ToggleGroup aria-label='Site' value={[site]} onValueChange={(values) => values[0] && setSite(values[0] as string)}>
                {sites.map((item) => <ToggleGroupItem key={item.id} value={item.id}>{item.label}</ToggleGroupItem>)}
              </ToggleGroup>
              <InputGroup className='flex-1'>
                <InputGroupInput value={name} onChange={(event) => setName(event.target.value)} placeholder={`Uploader name on ${sites.find((item) => item.id === site)?.label ?? site}`} aria-label='Uploader name' />
              </InputGroup>
              <Button type='submit' disabled={busy || !name.trim()}><UserPlus data-icon='inline-start' /> Follow</Button>
            </form>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}

type Row = MasReviewRelease & {
  kind: 'movie' | 'show';
  /** The TMDB title it is matched to; none for an unmatched release. */
  match: MasReviewTitle | null;
  /** What the table calls it: the matched title, else what its name reads as. */
  name: string;
  year: number | null;
};
type SortKey = 'name' | 'release' | 'resolution' | 'size' | 'seeders' | 'leechers' | 'indexer' | 'found';
const FIRST_DIRECTION: Record<SortKey, SortDir> = {
  name: 'asc', release: 'asc', resolution: 'desc', size: 'desc', seeders: 'desc', leechers: 'desc', indexer: 'asc', found: 'desc',
};
const SORTERS: Record<SortKey, (row: Row) => string | number> = {
  name: (row) => row.name.toLocaleLowerCase(),
  release: (row) => row.title.toLocaleLowerCase(),
  resolution: (row) => parseInt(row.resolution ?? '', 10) || 0,
  size: (row) => row.size_bytes,
  seeders: (row) => row.seeders,
  leechers: (row) => row.leechers,
  indexer: (row) => (row.indexer ?? '').toLocaleLowerCase(),
  found: (row) => row.found_at,
};

export default function MasReview() {
  const [kind, setKind] = useState<Kind>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'found', dir: 'desc' });
  const [looking, setLooking] = useState(false);
  // Releases whose swarm has no seed left (torrent/swarm.py): out of the list unless asked for.
  const [showDead, setShowDead] = useState(false);
  // Releases being linked by hand, and of which kind.
  const [linking, setLinking] = useState<{ ids: string[]; kind: 'movie' | 'show'; query: string } | null>(null);
  // Hidden at once on Download or Remove, before the server has answered.
  const [gone, setGone] = useState<Set<string>>(new Set());

  const [review, , load] = usePolled<Review>(() => api.masReview(), 60_000);

  function hide(ids: string[]) {
    setGone((current) => new Set([...current, ...ids]));
  }

  function download(release: MasReviewRelease) {
    hide([release.id]);
    void inBackground(api.masReviewDownload(release.id), {
      loading: 'Queuing ' + release.title + '…',
      success: 'Queued: it goes into the German folder once downloaded',
    }).then(() => load(), () => setGone((current) => { const next = new Set(current); next.delete(release.id); return next; }));
  }

  function remove(ids: string[]) {
    hide(ids);
    void inBackground(api.masReviewDiscard(ids), {
      loading: 'Removing…',
      success: (result) => `${result.discarded} release${result.discarded === 1 ? '' : 's'} removed from the review`,
    }).then(() => load(), () => undefined);
  }

  // The ticked releases downloaded at once, a few at a time; what fails stays in the table, its reason said.
  function downloadMany(chosen: Row[]) {
    const go = chosen.filter((row) => row.status !== 'queued');
    if (go.length === 0) return;
    hide(go.map((row) => row.id));
    const work = inBatches(go, (row) => api.masReviewDownload(row.id)).then((failed) => {
      if (failed.length === go.length) throw new Error(failed[0].error);
      return failed;
    });
    const back = (ids: string[]) => setGone((current) => { const next = new Set(current); ids.forEach((id) => next.delete(id)); return next; });
    void inBackground(work, {
      loading: `Queuing ${go.length} release${go.length === 1 ? '' : 's'}…`,
      success: (failed) => {
        const queued = go.length - failed.length;
        return `${queued} release${queued === 1 ? '' : 's'} queued for the German folder${failed.length ? ` · ${failed.length} could not be, still in the table` : ''}`;
      },
      error: `None of the ${go.length} could be queued`,
    }).then(
      (failed) => {
        back(failed.map((one) => one.item.id));
        failed.slice(0, 4).forEach((one) => toast.warning(`${one.item.title}: ${one.error}`));
        void load();
      },
      () => { back(go.map((row) => row.id)); void load(); },
    );
  }

  async function lookNow() {
    setLooking(true);
    try {
      const result = await api.masReviewRefresh();
      toast.success(`${result.added} new release${result.added === 1 ? '' : 's'} for review (${result.found} German releases looked at)`);
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLooking(false);
    }
  }

  // Every release one row, matched or not: sorted and filtered as a whole.
  const rows = useMemo(() => {
    const all: Row[] = [
      ...(review?.titles ?? []).flatMap((title) => title.releases.map((release) => ({
        ...release, kind: title.kind, match: title, name: title.name, year: title.year,
      }))),
      ...(review?.unmatched ?? []).map((release) => ({
        ...release, match: null, name: release.guess.title, year: release.guess.year,
      })),
    ];
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const shown = all.filter((row) =>
      !gone.has(row.id)
      && (showDead || row.status === 'queued' || row.swarm?.state !== 'dead')
      && (kind === 'all' || row.kind === kind)
      && words.every((word) => `${row.name} ${row.match?.german_title ?? ''} ${row.title}`.toLocaleLowerCase().includes(word)));
    const pick = SORTERS[sort.key];
    const factor = sort.dir === 'asc' ? 1 : -1;
    return shown.sort((left, right) => {
      const a = pick(left);
      const b = pick(right);
      return (typeof a === 'string' || typeof b === 'string' ? String(a).localeCompare(String(b)) : a === b ? 0 : a < b ? -1 : 1) * factor;
    });
  }, [review, kind, gone, query, sort, showDead]);
  const deadCount = useMemo(() => [...(review?.titles ?? []).flatMap((title) => title.releases), ...(review?.unmatched ?? [])]
    .filter((release) => release.status !== 'queued' && release.swarm?.state === 'dead' && !gone.has(release.id)).length, [review, gone]);

  function checkSeeds(ids: string[]) {
    void inBackground(api.swarmCheck('mas', ids), {
      loading: `Asking the swarm${ids.length === 1 ? '' : 's'} of ${ids.length} release${ids.length === 1 ? '' : 's'}…`,
      success: (result) => `${result.alive} of ${result.checked} have a seed that answered`,
    }).then(() => load(), () => undefined);
  }
  // Hundreds of rows rendered at once took half a second before anything showed: the first at once, the rest just after.
  const shownRows = useProgressive(rows);
  const picks = useRowPicks(useMemo(() => rows.map((row) => row.id), [rows]), [kind, query]);
  const pickedRows = useMemo(() => rows.filter((row) => picks.picked.has(row.id)), [rows, picks.picked]);
  const downloadable = pickedRows.filter((row) => row.status !== 'queued').length;
  // One Link for all of them only when they are of one kind: films and shows are searched apart.
  const oneKind = pickedRows.length > 0 && pickedRows.every((row) => row.kind === pickedRows[0].kind);
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST_DIRECTION));

  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <Tabs value={kind} onValueChange={(value) => setKind(value as Kind)} className='w-auto'>
          <TabsList>
            <TabsTab value='all'>All</TabsTab>
            <TabsTab value='movie'><Film data-icon='inline-start' /> Films</TabsTab>
            <TabsTab value='show'><Tv data-icon='inline-start' /> Shows</TabsTab>
          </TabsList>
        </Tabs>
        <InputGroup className='w-64'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Filter' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter releases' />
        </InputGroup>
        <div className='ml-auto flex items-center gap-2'>
          {deadCount > 0 && (
          <Button variant={showDead ? 'secondary' : 'ghost'} aria-pressed={showDead} onClick={() => setShowDead((on) => !on)}
            title='Releases no seed answered for in several checks. They come back by themselves when a seed does.'>
            {showDead ? 'Hide dead' : 'Show dead'} <span className='font-mono text-xs tabular-nums text-muted-foreground'>{deadCount}</span>
          </Button>
        )}
          <UploadersButton />
          <Button variant='secondary' onClick={() => void lookNow()} disabled={looking}>
            <RefreshCw data-icon='inline-start' className={looking ? 'animate-spin' : ''} /> {looking ? 'Looking…' : 'Look now'}
          </Button>
        </div>
      </div>

      {review === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyMedia><ShieldCheck /></EmptyMedia>
          <EmptyTitle>{query ? 'Nothing matches' : 'Nothing to review'}</EmptyTitle>
        </Empty>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 flex-1 overflow-auto' }}>
          <TableHeader className='sticky top-0 z-10 bg-(--secondary)'>
            <TableRow>
              <TableHead className='w-8 pr-0'>
                <QueueTick
                  label='Select every release shown'
                  checked={pickedRows.length > 0 && pickedRows.length === rows.length}
                  indeterminate={pickedRows.length > 0 && pickedRows.length < rows.length}
                  onChange={picks.all}
                />
              </TableHead>
              <TableHead className='w-10'><span className='sr-only'>Cover</span></TableHead>
              <SortHeader label='Title' column='name' sort={sort} onSort={toggleSort} />
              <SortHeader label='Release' column='release' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Res' column='resolution' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Peers' column='leechers' sort={sort} onSort={toggleSort} className='hidden min-[1800px]:table-cell' align='right' />
              <SortHeader label='Indexer' column='indexer' sort={sort} onSort={toggleSort} className='hidden min-[1800px]:table-cell' />
              <SortHeader label='Found' column='found' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <TableHead className='sticky right-0 bg-(--secondary)'><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownRows.map((row) => (
              <ReviewRow
                key={row.id}
                row={row}
                picked={picks.picked.has(row.id)}
                onTick={(on) => picks.tick(row.id, on)}
                onRowClick={(event) => picks.rowClick(row.id, event)}
                onRowMouseDown={picks.rowMouseDown}
                onDownload={download}
                onRemove={(r) => remove([r.id])}
                onLink={(r) => setLinking({ ids: [r.id], kind: r.kind, query: r.match ? r.name : r.guess?.title || r.name })}
              />
            ))}
          </TableBody>
        </Table>
      )}

      <SelectionBar count={pickedRows.length} noun='release' onClear={picks.clear}>
        <Button size='sm' disabled={downloadable === 0} onClick={() => { downloadMany(pickedRows); picks.clear(); }}>
          <Download data-icon='inline-start' /> Download {downloadable}
        </Button>
        <Button size='sm' variant='secondary' disabled={!oneKind} title={oneKind ? undefined : 'Tick films or shows alone to link them'}
          onClick={() => {
            const first = pickedRows[0];
            setLinking({ ids: pickedRows.map((row) => row.id), kind: first.kind, query: first.match ? first.name : first.guess?.title || first.name });
          }}>
          <Link2 data-icon='inline-start' /> Link
        </Button>
        <Button size='sm' variant='secondary' onClick={() => checkSeeds(pickedRows.map((row) => row.id))} title='Connect to their peers now and see whether a seed is there'>
          <Radar data-icon='inline-start' /> Check seeds
        </Button>
        <Button size='sm' variant='secondary' onClick={() => { remove(pickedRows.map((row) => row.id)); picks.clear(); }}>
          <X data-icon='inline-start' /> Remove
        </Button>
      </SelectionBar>

      <LinkDialog
        target={linking}
        onClose={() => setLinking(null)}
        onPick={(item, kindPicked) => {
          const target = linking;
          if (!target) return;
          setLinking(null);
          void inBackground(api.masReviewLink(target.ids, kindPicked, item), {
            loading: 'Linking to ' + item.name + '…',
            success: 'Linked to ' + item.name + (item.year ? ` (${item.year})` : ''),
          }).then(() => load(), () => undefined);
        }}
      />
    </div>
  );
}

/** One release: the title it is (or reads as), its name linked to the indexer, its facts, and what can be done. */
function ReviewRow({
  row,
  picked,
  onTick,
  onRowClick,
  onRowMouseDown,
  onDownload,
  onRemove,
  onLink,
}: {
  row: Row;
  picked: boolean;
  onTick: (on: boolean) => void;
  onRowClick: (event: MouseEvent) => void;
  onRowMouseDown: (event: MouseEvent) => void;
  onDownload: (release: Row) => void;
  onRemove: (release: Row) => void;
  onLink: (release: Row) => void;
}) {
  const german = row.match?.german_title && row.match.german_title.toLowerCase() !== row.name.toLowerCase() ? row.match.german_title : null;
  const held = row.kind === 'show' && row.held?.german_episodes ? `${row.held.german_episodes} German episodes in the library` : null;
  const titleText = `${row.name}${row.year ? ` (${row.year})` : ''}`;
  return (
    <TableRow className='data-row' data-selected={picked ? '' : undefined} onClick={onRowClick} onMouseDown={onRowMouseDown}>
      <TableCell className='w-8 py-1 pr-0'>
        <QueueTick label={'Select ' + row.title} checked={picked} onChange={onTick} />
      </TableCell>
      <TableCell className='w-10 py-1'>
        <AnimePoster url={row.match?.poster_url ?? null} title={row.name} className='w-8 rounded-sm' />
      </TableCell>
      <TableCell className='max-w-52 py-1.5 max-md:max-w-0 max-md:w-full 2xl:max-w-64'>
        <div className='flex items-center gap-2'>
          {row.kind === 'movie' ? <Film className='size-3.5 shrink-0 text-muted-foreground max-md:hidden' /> : <Tv className='size-3.5 shrink-0 text-muted-foreground max-md:hidden' />}
          <div className='min-w-0'>
            {row.match ? (
              <a
                href={`https://www.themoviedb.org/${row.kind === 'movie' ? 'movie' : 'tv'}/${row.match.tmdb_id}`}
                target='_blank' rel='noreferrer' className='block truncate font-medium text-foreground hover:underline' title={german ? `${titleText} · ${german}` : titleText}
              >
                {titleText}
              </a>
            ) : (
              <div className='flex items-center gap-1.5'>
                <span className='truncate text-muted-foreground' title='No TMDB title answered: what its name reads as'>{titleText}</span>
                <StatusTag variant='warning'>Unmatched</StatusTag>
              </div>
            )}
            {(german || held || row.season != null) && (
              <div className='truncate text-[0.68rem] text-muted-foreground'>
                {[german, row.season != null ? `Season ${row.season}` : null, held].filter(Boolean).join(' · ')}
              </div>
            )}
            <ReleaseLine title={row.title} url={row.info_url} facts={[row.resolution, formatSize(row.size_bytes), seedFact(row.swarm, row.seeders ?? 0), timeAgo(row.found_at)]} />
          </div>
        </div>
      </TableCell>
      <TableCell className='max-w-[13rem] py-1.5 max-md:hidden 2xl:max-w-[22rem]'>
        {row.info_url ? (
          <a href={row.info_url} target='_blank' rel='noreferrer' className='block truncate font-mono text-xs text-foreground hover:underline' title={row.title}>{row.title}</a>
        ) : (
          <span className='block truncate font-mono text-xs' title={row.title}>{row.title}</span>
        )}
      </TableCell>
      <TableCell className='py-1.5 font-mono text-xs max-md:hidden'>{row.resolution ?? '–'}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden'>{formatSize(row.size_bytes)}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden'><SwarmSeeds swarm={row.swarm} seeders={row.seeders} /></TableCell>
      <TableCell numeric className='hidden py-1.5 text-xs min-[1800px]:table-cell'>{row.leechers}</TableCell>
      <TableCell className='hidden whitespace-nowrap py-1.5 text-xs text-muted-foreground min-[1800px]:table-cell'>{row.indexer ?? '–'}</TableCell>
      <TableCell className='whitespace-nowrap py-1.5 font-mono text-[0.68rem] tabular-nums text-muted-foreground max-md:hidden' title={new Date(row.found_at * 1000).toLocaleString()}>
        {timeAgo(row.found_at)}
      </TableCell>
      <TableCell className='sticky right-0 bg-background py-1.5'>
        <div className='flex items-center justify-end gap-1'>
          {row.status === 'queued' ? (
            <StatusTag variant='transfer'>Queued</StatusTag>
          ) : (
            <>
              <Button size='icon-sm' variant='secondary' onClick={() => onDownload(row)} aria-label={'Download ' + row.title} title='Download into the German folder'>
                <Download />
              </Button>
              <Button size='icon-sm' variant='ghost' className='max-md:hidden' onClick={() => onLink(row)} aria-label={'Link ' + row.title + ' to a title'} title={row.match ? 'Wrong title? Link it to another' : 'Link it to its title'}>
                <Link2 />
              </Button>
              <Button size='icon-sm' variant='ghost' onClick={() => onRemove(row)} aria-label={'Remove ' + row.title} title='Remove from the review'>
                <X />
              </Button>
            </>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

/** Pick the TMDB title an unmatched release is: searched by name, as a film or a show. */
function LinkDialog({
  target,
  onClose,
  onPick,
}: {
  target: { ids: string[]; kind: 'movie' | 'show'; query: string } | null;
  onClose: () => void;
  onPick: (item: DiscoverItem, kind: 'movie' | 'show') => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'movie' | 'show'>('movie');
  const [results, setResults] = useState<DiscoverItem[] | null>(null);

  async function search(text: string, which: 'movie' | 'show') {
    if (!text.trim()) return;
    setResults(null);
    try {
      setResults((await api.discoverSearch(text.trim(), which, 'title', 0, 20)).items.filter((item) => item.tmdb_id));
    } catch (error: any) {
      toast.error(error.message);
      setResults([]);
    }
  }

  useEffect(() => {
    if (!target) return;
    setQuery(target.query);
    setKind(target.kind);
    void search(target.query, target.kind);
  }, [target]);

  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='lg' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>Which title is this release?</DialogTitle>
          <DialogDescription>Releases of this name are matched to the title you pick from now on.</DialogDescription>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-3'>
          <form className='flex w-full items-center gap-2' onSubmit={(event) => { event.preventDefault(); void search(query, kind); }}>
            <InputGroup className='min-w-0 flex-1'>
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput aria-label='Search TMDB' value={query} onChange={(event) => setQuery(event.target.value)} />
            </InputGroup>
            <ToggleGroup
              aria-label='Film or show'
              value={[kind]}
              onValueChange={(values) => {
                const next = values[0] as 'movie' | 'show' | undefined;
                if (!next) return;
                setKind(next);
                void search(query, next);
              }}
            >
              <ToggleGroupItem value='movie'>Film</ToggleGroupItem>
              <ToggleGroupItem value='show'>Show</ToggleGroupItem>
            </ToggleGroup>
          </form>
          {results === null ? (
            <div className='flex min-h-24 items-center justify-center'><Spinner /></div>
          ) : results.length === 0 ? (
            <p className='text-sm text-muted-foreground'>TMDB knows no title of that name.</p>
          ) : (
            <ul className='flex flex-col gap-1'>
              {results.map((item) => (
                <li key={item.tmdb_id}>
                  <button type='button' onClick={() => onPick(item, kind)} className='flex w-full items-center gap-3 rounded-item p-1.5 text-left hover:bg-control-hover focus-ring'>
                    <AnimePoster url={item.poster_url} title={item.name} className='w-10 shrink-0' />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate text-sm text-foreground'>{item.name}</span>
                      <span className='font-mono text-xs text-muted-foreground'>{item.year ?? '—'}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

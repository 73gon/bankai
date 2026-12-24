import { usePolled } from '@/lib/polling';
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeftRight, ChevronRight, Download, Film, History, Link2, Radar, RefreshCw, Search, ShieldCheck, Tv, Undo2, UserPlus, Users, X } from 'lucide-react';
import { api, type DiscoverItem, type MasCompare, type MasOwned, type MasReview as Review, type MasReviewRelease, type MasReviewTitle, type MasUploaders } from '@/lib/api';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { ReleaseLine } from '@/components/release-line';
import { SwarmSeeds, seedFact } from '@/components/swarm-seeds';
import { formatSize } from '@/components/library/library-page';
import { useProgressive } from '@/lib/progressive';
import { cn, timeAgo } from '@/lib/utils';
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
 * German-dubbed films and shows found on the indexers (web/mas_releases.py), waiting for a word: a row per
 * title with its best release, the others opened under it. Download takes one into the library's German
 * folder; what the library has already says how the release compares, and Replace puts it in the old file's
 * place (kept a week). Remove offers it no more. Releases no TMDB title answered for are Unmatched.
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

/** Files a better release took the place of: kept a week, put back or deleted here. */
function KeptButton() {
  const [open, setOpen] = useState(false);
  const [kept, , load] = usePolled(() => api.masKept(), 60_000);
  const files = kept?.files ?? [];
  if (files.length === 0) return null;
  return (
    <>
      <Button variant='secondary' onClick={() => setOpen(true)} title='Files a better release took the place of, kept for a week'>
        <History data-icon='inline-start' /> Replaced <span className='font-mono text-xs tabular-nums text-muted-foreground'>{files.length}</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size='lg' className='max-h-[85dvh]'>
          <DialogHeader>
            <DialogTitle>Replaced files</DialogTitle>
            <DialogDescription>Kept for a week, then deleted. Putting one back keeps the newer file here instead.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <ul className='flex flex-col divide-y divide-border/60'>
              {files.map((file) => (
                <li key={file.id} className='flex items-center gap-3 py-2 text-sm'>
                  <div className='min-w-0 flex-1'>
                    <div className='truncate text-foreground' title={file.file}>{file.file}</div>
                    <div className='truncate text-xs text-muted-foreground' title={file.release}>
                      {formatSize(file.bytes)} · deleted on {new Date(file.until * 1000).toLocaleDateString()} · replaced by {file.release}
                    </div>
                  </div>
                  <Button size='sm' variant='secondary' onClick={() => void inBackground(api.masKeptRestore(file.id), { loading: 'Putting it back…', success: `${file.title} is back` }).then(() => load(), () => undefined)}>
                    <Undo2 data-icon='inline-start' /> Put back
                  </Button>
                  <Button size='sm' variant='ghost' onClick={() => void inBackground(api.masKeptDelete(file.id), { loading: 'Deleting…', success: 'Deleted' }).then(() => load(), () => undefined)}>
                    Delete now
                  </Button>
                </li>
              ))}
            </ul>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A title and its releases, the best one first: a table row, the others opened under it. */
type Group = {
  key: string;
  kind: 'movie' | 'show';
  name: string;
  year: number | null;
  /** The TMDB title; none for a release nothing answered for. */
  match: MasReviewTitle | null;
  releases: MasReviewRelease[];
  found_at: number;
};
type Place = 'new' | 'upgrade' | 'alternative' | 'owned' | 'all';
type How = { replace?: boolean; instead?: boolean };
type SortKey = 'name' | 'year' | 'release' | 'resolution' | 'size' | 'seeders' | 'found';
const FIRST_DIRECTION: Record<SortKey, SortDir> = {
  name: 'asc', year: 'desc', release: 'asc', resolution: 'desc', size: 'desc', seeders: 'desc', found: 'desc',
};
const SORTERS: Record<SortKey, (group: Group) => string | number> = {
  name: (group) => group.name.toLocaleLowerCase(),
  year: (group) => group.year ?? 0,
  release: (group) => group.releases[0].title.toLocaleLowerCase(),
  resolution: (group) => parseInt(group.releases[0].resolution ?? '', 10) || 0,
  size: (group) => group.releases[0].size_bytes,
  seeders: (group) => group.releases[0].seeders,
  found: (group) => group.found_at,
};
const placeOf = (release: MasReviewRelease): Exclude<Place, 'all'> => release.compare?.place ?? 'new';
/** What stands in the way of a plain download: another release of the film, or of the season, on its way. */
const blocking = (group: Group, release: MasReviewRelease) =>
  (group.match?.downloading ?? []).filter((row) => group.kind === 'movie' || row.season === (release.season ?? null));

export default function MasReview() {
  const [params] = useSearchParams();
  const [kind, setKind] = useState<Kind>('all');
  const [query, setQuery] = useState(() => params.get('q') ?? '');
  // What the library lacks first; a title looked for from the library's page is shown wherever it is.
  const [place, setPlace] = useState<Place>(() => (params.get('q') ? 'all' : 'new'));
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'found', dir: 'desc' });
  const [looking, setLooking] = useState(false);
  // Releases whose swarm has no seed left (torrent/swarm.py): out of the list unless asked for.
  const [showDead, setShowDead] = useState(false);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  // Releases being linked by hand, and of which kind.
  const [linking, setLinking] = useState<{ ids: string[]; kind: 'movie' | 'show'; query: string } | null>(null);
  // Asked about before it takes the place of what the library has.
  const [replacing, setReplacing] = useState<{ group: Group; release: MasReviewRelease } | null>(null);
  // Hidden at once on Download or Remove, before the server has answered.
  const [gone, setGone] = useState<Set<string>>(new Set());

  const [review, , load] = usePolled<Review>(() => api.masReview(), 60_000);

  const hide = (ids: string[]) => setGone((current) => new Set([...current, ...ids]));
  const back = (ids: string[]) => setGone((current) => { const next = new Set(current); ids.forEach((id) => next.delete(id)); return next; });

  function download(release: MasReviewRelease, how: How = {}) {
    hide([release.id]);
    void inBackground(api.masReviewDownload(release.id, how), {
      loading: 'Queuing ' + release.title + '…',
      success: how.replace ? 'Queued: it takes the old file’s place once downloaded and checked' : 'Queued: it goes into the German folder once downloaded',
    }).then(() => load(), () => back([release.id]));
  }

  function remove(ids: string[]) {
    hide(ids);
    void inBackground(api.masReviewDiscard(ids), {
      loading: 'Removing…',
      success: (result) => `${result.discarded} release${result.discarded === 1 ? '' : 's'} removed from the review`,
    }).then(() => load(), () => back(ids));
  }

  // The ticked releases downloaded at once, a few at a time; what fails stays in the table, its reason said.
  function downloadMany(go: MasReviewRelease[]) {
    if (go.length === 0) return;
    hide(go.map((row) => row.id));
    const work = inBatches(go, (row) => api.masReviewDownload(row.id)).then((failed) => {
      if (failed.length === go.length) throw new Error(failed[0].error);
      return failed;
    });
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

  // Every title with the releases of it still to decide on, before the place filter: its counts are of these.
  const groups = useMemo(() => {
    const all: Group[] = [
      ...(review?.titles ?? []).map((title) => ({
        key: title.key, kind: title.kind, name: title.name, year: title.year, match: title, releases: title.releases, found_at: title.found_at,
      })),
      ...(review?.unmatched ?? []).map((release) => ({
        key: release.id, kind: release.kind, name: release.guess.title, year: release.guess.year, match: null, releases: [release], found_at: release.found_at,
      })),
    ];
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return all.flatMap((group) => {
      if (kind !== 'all' && group.kind !== kind) return [];
      const text = `${group.name} ${group.year ?? ''} ${group.match?.german_title ?? ''} ${group.releases.map((release) => release.title).join(' ')}`.toLocaleLowerCase();
      if (!words.every((word) => text.includes(word))) return [];
      const releases = group.releases.filter((release) => !gone.has(release.id) && (showDead || release.swarm?.state !== 'dead'));
      return releases.length ? [{ ...group, releases }] : [];
    });
  }, [review, kind, gone, query, showDead]);
  const counts = useMemo(() => {
    const out: Record<Place, number> = { new: 0, upgrade: 0, alternative: 0, owned: 0, all: groups.length };
    for (const group of groups) for (const where of new Set(group.releases.map(placeOf))) out[where] += 1;
    return out;
  }, [groups]);
  const rows = useMemo(() => {
    // A title is listed under each place one of its releases has, with those releases of it.
    const shown = place === 'all' ? groups : groups.flatMap((group) => {
      const releases = group.releases.filter((release) => placeOf(release) === place);
      return releases.length ? [{ ...group, releases }] : [];
    });
    const pick = SORTERS[sort.key];
    const factor = sort.dir === 'asc' ? 1 : -1;
    return [...shown].sort((left, right) => {
      const a = pick(left);
      const b = pick(right);
      return (typeof a === 'string' || typeof b === 'string' ? String(a).localeCompare(String(b)) : a === b ? 0 : a < b ? -1 : 1) * factor;
    });
  }, [groups, place, sort]);
  const deadCount = useMemo(() => [...(review?.titles ?? []).flatMap((title) => title.releases), ...(review?.unmatched ?? [])]
    .filter((release) => release.swarm?.state === 'dead' && !gone.has(release.id)).length, [review, gone]);

  function checkSeeds(ids: string[]) {
    void inBackground(api.swarmCheck('mas', ids), {
      loading: `Asking the swarm${ids.length === 1 ? '' : 's'} of ${ids.length} release${ids.length === 1 ? '' : 's'}…`,
      success: (result) => `${result.alive} of ${result.checked} have a seed that answered`,
    }).then(() => load(), () => undefined);
  }
  // Hundreds of rows rendered at once took half a second before anything showed: the first at once, the rest just after.
  const shownRows = useProgressive(rows);
  // Ticked are releases: a title's row ticks its best one, the others when it is open.
  const listed = useMemo(() => rows.flatMap((group) => (opened.has(group.key) ? group.releases : group.releases.slice(0, 1)).map((release) => ({ group, release }))), [rows, opened]);
  const picks = useRowPicks(useMemo(() => listed.map((row) => row.release.id), [listed]), [kind, query, place]);
  const picked = useMemo(() => listed.filter((row) => picks.picked.has(row.release.id)), [listed, picks.picked]);
  // One release a film; what would replace a file, or is on its way already, is decided one by one.
  const downloadable = useMemo(() => {
    const films = new Set<string>();
    return picked.filter(({ group, release }) => {
      if (blocking(group, release).length || (group.kind === 'movie' && release.compare?.replace)) return false;
      if (group.kind !== 'movie' || !group.match) return true;
      if (films.has(group.key)) return false;
      films.add(group.key);
      return true;
    }).map((row) => row.release);
  }, [picked]);
  // One Link for all of them only when they are of one kind: films and shows are searched apart.
  const oneKind = picked.length > 0 && picked.every((row) => row.group.kind === picked[0].group.kind);
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST_DIRECTION));
  const link = (group: Group, ids: string[]) =>
    setLinking({ ids, kind: group.kind, query: group.match ? group.name : group.releases[0].guess?.title || group.name });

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
        <ToggleGroup aria-label='What the library has' value={[place]} onValueChange={(values) => values[0] && setPlace(values[0] as Place)}>
          {([
            ['new', 'New', 'Titles the library has nothing of'],
            ['upgrade', 'Upgrades', 'Better than the file in the library, or with German or episodes it lacks'],
            ['alternative', 'Alternatives', 'The others of a group you have taken one from: to try another when it disappoints'],
            ['owned', 'In library', 'The library’s file is as good or better'],
            ['all', 'Everything', 'Every release waiting'],
          ] as const).map(([value, label, title]) => (
            <ToggleGroupItem key={value} value={value} title={title}>
              {label} <span className='ml-1 font-mono text-[0.68rem] tabular-nums text-muted-foreground'>{counts[value]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <InputGroup className='w-56'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Title, year or release' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter releases' />
        </InputGroup>
        <div className='ml-auto flex flex-wrap items-center gap-2'>
          {deadCount > 0 && (
            <Button variant={showDead ? 'secondary' : 'ghost'} aria-pressed={showDead} onClick={() => setShowDead((on) => !on)}
              title='Releases no seed answered for in several checks. They come back by themselves when a seed does.'>
              {showDead ? 'Hide dead' : 'Show dead'} <span className='font-mono text-xs tabular-nums text-muted-foreground'>{deadCount}</span>
            </Button>
          )}
          <KeptButton />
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
          <EmptyTitle>{query ? 'Nothing matches' : place === 'upgrade' ? 'No better release waiting' : 'Nothing to review'}</EmptyTitle>
        </Empty>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 flex-1 overflow-auto' }}>
          <TableHeader className='sticky top-0 z-10 bg-(--secondary)'>
            <TableRow>
              <TableHead className='w-8 pr-0'>
                <QueueTick
                  label='Select every release shown'
                  checked={picked.length > 0 && picked.length === listed.length}
                  indeterminate={picked.length > 0 && picked.length < listed.length}
                  onChange={picks.all}
                />
              </TableHead>
              <TableHead className='w-10'><span className='sr-only'>Cover</span></TableHead>
              <SortHeader label='Title' column='name' sort={sort} onSort={toggleSort} />
              <SortHeader label='Year' column='year' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Release' column='release' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Res' column='resolution' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Found' column='found' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <TableHead className='sticky right-0 bg-(--secondary)'><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownRows.map((group) => {
              const open = opened.has(group.key);
              return (open ? group.releases : group.releases.slice(0, 1)).map((release, index) => (
                <ReviewRow
                  key={release.id}
                  group={group}
                  release={release}
                  first={index === 0}
                  open={open}
                  onOpen={() => setOpened((current) => { const next = new Set(current); if (open) next.delete(group.key); else next.add(group.key); return next; })}
                  picked={picks.picked.has(release.id)}
                  onTick={(on) => picks.tick(release.id, on)}
                  onRowClick={(event) => picks.rowClick(release.id, event)}
                  onRowMouseDown={picks.rowMouseDown}
                  onDownload={(how) => download(release, how)}
                  onReplace={() => setReplacing({ group, release })}
                  onRemove={() => remove([release.id])}
                  onLink={() => link(group, group.match ? group.releases.map((row) => row.id) : [release.id])}
                />
              ));
            })}
          </TableBody>
        </Table>
      )}

      <SelectionBar count={picked.length} noun='release' onClear={picks.clear}>
        <Button size='sm' disabled={downloadable.length === 0} onClick={() => { downloadMany(downloadable); picks.clear(); }}
          title='One release a film. What would replace a file in the library is decided one by one.'>
          <Download data-icon='inline-start' /> Download {downloadable.length}
        </Button>
        <Button size='sm' variant='secondary' disabled={!oneKind} title={oneKind ? undefined : 'Tick films or shows alone to link them'}
          onClick={() => link(picked[0].group, picked.map((row) => row.release.id))}>
          <Link2 data-icon='inline-start' /> Link
        </Button>
        <Button size='sm' variant='secondary' onClick={() => checkSeeds(picked.map((row) => row.release.id))} title='Connect to their peers now and see whether a seed is there'>
          <Radar data-icon='inline-start' /> Check seeds
        </Button>
        <Button size='sm' variant='secondary' onClick={() => { remove(picked.map((row) => row.release.id)); picks.clear(); }}>
          <X data-icon='inline-start' /> Remove
        </Button>
      </SelectionBar>

      <ReplaceDialog
        target={replacing}
        onClose={() => setReplacing(null)}
        onReplace={(target) => {
          setReplacing(null);
          download(target.release, { replace: true, instead: blocking(target.group, target.release).length > 0 });
        }}
      />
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

/** What the library has, in a few words: "1080p · 1.2 GB · German". */
function ownedText(owned: MasOwned, show: boolean): string {
  const audio = owned.german === 0 ? 'no German' : show && owned.german < owned.files ? `${owned.german} of ${owned.files} in German` : 'German';
  return [
    [owned.quality, owned.hdr].filter(Boolean).join(' '),
    show ? `${owned.files} episode${owned.files === 1 ? '' : 's'}` : null,
    formatSize(owned.size), audio,
  ].filter(Boolean).join(' · ');
}

/** How a release compares with the library's file. */
function CompareTag({ compare }: { compare?: MasCompare }) {
  if (!compare) return null;
  const rates = compare.rate && compare.owned?.rate ? `About ${compare.rate} Mbit/s against ${compare.owned.rate} in the library (as H.264 would need for the same picture)` : undefined;
  return (
    <>
      {compare.owned && (compare.verdict === 'better' ? <StatusTag variant='success' title={rates}>Better</StatusTag>
        : compare.verdict === 'worse' ? <StatusTag variant='warning' title={rates}>Worse</StatusTag>
        : compare.verdict === 'same' ? <StatusTag variant='muted' title={rates}>About the same</StatusTag>
        : <StatusTag variant='muted' title='Its name does not say enough to compare it'>In library</StatusTag>)}
      {compare.owned && compare.owned.german === 0 && <StatusTag variant='info' title='The library has it without German audio'>Adds German</StatusTag>}
      {compare.owned && (compare.missing ?? 0) > 0 && <StatusTag variant='info' title='Episodes the library does not have in German'>+{compare.missing} episodes</StatusTag>}
      {compare.upscaled && <StatusTag variant='muted' title='A 1080p picture made larger by software, not a real 2160p one'>AI upscale</StatusTag>}
    </>
  );
}

/** One release. A title's first row carries the title; the others, opened, stand under it. */
function ReviewRow({
  group,
  release,
  first,
  open,
  onOpen,
  picked,
  onTick,
  onRowClick,
  onRowMouseDown,
  onDownload,
  onReplace,
  onRemove,
  onLink,
}: {
  group: Group;
  release: MasReviewRelease;
  first: boolean;
  open: boolean;
  onOpen: () => void;
  picked: boolean;
  onTick: (on: boolean) => void;
  onRowClick: (event: MouseEvent) => void;
  onRowMouseDown: (event: MouseEvent) => void;
  onDownload: (how?: How) => void;
  onReplace: () => void;
  onRemove: () => void;
  onLink: () => void;
}) {
  const { match } = group;
  const german = match?.german_title && match.german_title.toLowerCase() !== group.name.toLowerCase() ? match.german_title : null;
  const more = group.releases.length - 1;
  const inTheWay = blocking(group, release);
  // A film there already is replaced; a season has both: only what is missing, or all of it anew.
  const replaces = Boolean(release.compare?.replace);
  const adds = group.kind === 'show' ? !replaces || (release.compare?.missing ?? 0) > 0 : !replaces;
  const instead = inTheWay.length > 0;
  return (
    <TableRow className={cn('data-row', !first && 'bg-muted/25')} data-selected={picked ? '' : undefined} onClick={onRowClick} onMouseDown={onRowMouseDown}>
      <TableCell className='w-8 py-1 pr-0'>
        <QueueTick label={'Select ' + release.title} checked={picked} onChange={onTick} />
      </TableCell>
      <TableCell className='w-10 py-1'>
        {first && <AnimePoster url={match?.poster_url ?? null} title={group.name} className='w-8 rounded-sm' />}
      </TableCell>
      <TableCell className={cn('max-w-48 py-1.5 max-md:max-w-0 max-md:w-full 2xl:max-w-64', !first && 'md:hidden')}>
        <div className='min-w-0'>
          {first && (
            <>
              <div className='flex min-w-0 items-center gap-1.5'>
                {group.kind === 'movie' ? <Film className='size-3.5 shrink-0 text-muted-foreground max-md:hidden' /> : <Tv className='size-3.5 shrink-0 text-muted-foreground max-md:hidden' />}
                {match ? (
                  <a
                    href={`https://www.themoviedb.org/${group.kind === 'movie' ? 'movie' : 'tv'}/${match.tmdb_id}`}
                    target='_blank' rel='noreferrer' className='truncate font-medium text-foreground hover:underline' title={german ? `${group.name} · ${german}` : group.name}
                  >
                    {group.name}
                  </a>
                ) : (
                  <>
                    <span className='truncate text-muted-foreground' title='No TMDB title answered: what its name reads as'>{group.name}</span>
                    <StatusTag variant='warning'>Unmatched</StatusTag>
                  </>
                )}
                <span className='shrink-0 font-mono text-xs text-muted-foreground md:hidden'>{group.year ?? ''}</span>
              </div>
              {german && <div className='truncate text-[0.68rem] text-muted-foreground'>{german}</div>}
              {match?.owned && <div className='truncate text-[0.68rem] text-foreground/80'>In library: {ownedText(match.owned, group.kind === 'show')}</div>}
              {(match?.downloading ?? []).map((row) => (
                <div key={row.id} className='flex min-w-0 items-center gap-1.5 text-[0.68rem] text-muted-foreground' title={row.title}>
                  <StatusTag variant={row.state === 'failed' || row.swarm?.state === 'dead' ? 'destructive' : 'transfer'}>
                    {row.state === 'failed' ? 'Download failed' : row.swarm?.state === 'dead' ? 'Downloading, no seeds' : 'Downloading'}
                  </StatusTag>
                  <span className='truncate'>{row.title}</span>
                </div>
              ))}
              {more > 0 && (
                <button type='button' aria-expanded={open} onClick={(event) => { event.stopPropagation(); onOpen(); }}
                  className='mt-0.5 inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-ring'>
                  <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
                  {open ? 'Hide the others' : `${more} more release${more === 1 ? '' : 's'}`}
                </button>
              )}
            </>
          )}
          <ReleaseLine title={release.title} url={release.info_url} facts={[release.resolution, formatSize(release.size_bytes), seedFact(release.swarm, release.seeders ?? 0), timeAgo(release.found_at)]} />
          <div className='mt-1 flex flex-wrap gap-1 empty:hidden md:hidden'><CompareTag compare={release.compare} /></div>
        </div>
      </TableCell>
      {first && <TableCell className='py-1.5 font-mono text-xs tabular-nums text-muted-foreground max-md:hidden'>{group.year ?? '–'}</TableCell>}
      {/* An opened release has the title's and the year's room for its whole name. */}
      <TableCell colSpan={first ? undefined : 3} className={cn('py-1.5 max-md:hidden', first ? 'max-w-[13rem] 2xl:max-w-[18rem]' : 'max-w-0 pl-8')}>
        {release.info_url ? (
          <a href={release.info_url} target='_blank' rel='noreferrer' className='block truncate font-mono text-xs text-foreground hover:underline' title={release.title}>{release.title}</a>
        ) : (
          <span className='block truncate font-mono text-xs' title={release.title}>{release.title}</span>
        )}
        <div className='mt-1 flex flex-wrap items-center gap-1 text-[0.68rem] text-muted-foreground empty:hidden'>
          {group.kind === 'show' && release.season != null && <span className='mr-1'>Season {release.season}</span>}
          <CompareTag compare={release.compare} />
        </div>
      </TableCell>
      <TableCell className='py-1.5 font-mono text-xs max-md:hidden'>{release.resolution ?? '–'}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden'>{formatSize(release.size_bytes)}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden' title={release.indexer ?? undefined}><SwarmSeeds swarm={release.swarm} seeders={release.seeders} /></TableCell>
      <TableCell className='whitespace-nowrap py-1.5 font-mono text-[0.68rem] tabular-nums text-muted-foreground max-md:hidden' title={new Date(release.found_at * 1000).toLocaleString()}>
        {timeAgo(release.found_at)}
      </TableCell>
      <TableCell className='sticky right-0 bg-background py-1.5'>
        <div className='flex items-center justify-end gap-1'>
          {adds && (
            <Button size={instead ? 'sm' : 'icon-sm'} variant='secondary' onClick={() => onDownload({ instead })} aria-label={'Download ' + release.title}
              title={instead ? `Give up ${inTheWay[0].title} and download this one` : group.kind === 'show' && replaces ? 'Download only what the library lacks in German' : 'Download into the German folder'}>
              <Download data-icon={instead ? 'inline-start' : undefined} />{instead && ' Instead'}
            </Button>
          )}
          {replaces && (
            <Button size='sm' variant='secondary' onClick={onReplace} title='Take the place of the file in the library, which is kept for a week'>
              <ArrowLeftRight data-icon='inline-start' /> Replace
            </Button>
          )}
          {first && (
            <Button size='icon-sm' variant='ghost' className='max-md:hidden' onClick={onLink} aria-label={'Link ' + group.name + ' to a title'} title={match ? 'Wrong title? Link its releases to another' : 'Link it to its title'}>
              <Link2 />
            </Button>
          )}
          <Button size='icon-sm' variant='ghost' onClick={onRemove} aria-label={'Remove ' + release.title} title='Remove this release from the review'>
            <X />
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

/** The library's file beside the release that would take its place. */
function ReplaceDialog({
  target,
  onClose,
  onReplace,
}: {
  target: { group: Group; release: MasReviewRelease } | null;
  onClose: () => void;
  onReplace: (target: { group: Group; release: MasReviewRelease }) => void;
}) {
  const compare = target?.release.compare;
  const owned = compare?.owned;
  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='sm'>
        <DialogHeader>
          <DialogTitle>Replace {target?.group.name}{target?.group.kind === 'show' && target.release.season != null ? `, season ${target.release.season}` : ''}?</DialogTitle>
          <DialogDescription>
            The new file is downloaded and checked first: it must have German audio and the right length. The old one is kept for a week.
          </DialogDescription>
        </DialogHeader>
        {target && owned && (
          <DialogBody className='flex flex-col gap-3 text-sm'>
            <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-2'>
              <dt className='text-muted-foreground'>In library</dt>
              <dd className='text-foreground'>{ownedText(owned, target.group.kind === 'show')}</dd>
              <dt className='text-muted-foreground'>This one</dt>
              <dd className='min-w-0 text-foreground'>
                {[target.release.resolution, formatSize(target.release.size_bytes), seedFact(target.release.swarm, target.release.seeders ?? 0)].filter(Boolean).join(' · ')}
                <span className='block break-words font-mono text-xs text-muted-foreground'>{target.release.title}</span>
              </dd>
            </dl>
            <div className='flex flex-wrap gap-1'><CompareTag compare={compare} /></div>
            {compare?.verdict === 'worse' && <p className='text-xs text-warning'>The library’s file looks better than this one.</p>}
            <div className='flex justify-end gap-2'>
              <Button variant='ghost' onClick={onClose}>Cancel</Button>
              <Button onClick={() => onReplace(target)}><ArrowLeftRight data-icon='inline-start' /> Replace</Button>
            </div>
          </DialogBody>
        )}
      </DialogContent>
    </Dialog>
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

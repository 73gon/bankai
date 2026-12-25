import { memo, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { useKept } from '@/lib/kept';
import { useAskedQuery } from '@/components/find/find-bar';
import { ArrowLeftRight, ChevronRight, Download, History, Link2, Radar, RefreshCw, Search, Undo2, UserPlus, Users, X } from '@/icons';
import { api, type DiscoverItem, type MasCompare, type MasOwned, type MasReview as Review, type MasReviewRelease, type MasReviewTitle, type MasUploaders } from '@/lib/api';
import { Act, DecideBar, DecideEmpty, DecidePanel, DecideSplit, ReleaseChoice, ReleaseList, RowButton, Versus, rowActions, rowClass } from '@/components/decide';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { ReleaseLine } from '@/components/release-line';
import { SwarmSeeds, seedFact } from '@/components/swarm-seeds';
import { formatSize } from '@/components/library/library-page';
import { usePolled } from '@/lib/polling';
import { useProgressive } from '@/lib/progressive';
import { rowId, useRowKeys, useStable } from '@/lib/row-keys';
import { inBatches, useRowPicks } from '@/lib/row-picks';
import { ago } from '@/lib/time';
import { useTitleArt } from '@/lib/title-art';
import { cn } from '@/lib/utils';
import { SelectionBar } from '@/components/selection-bar';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem,
} from '@zonsh/ui';

type Kind = 'all' | 'movie' | 'show';

/**
 * German-dubbed films and shows found on the indexers (web/mas_releases.py), waiting for a word: a row per
 * title with its best release, the others opened under it or in the panel beside. Download takes one into the
 * library's German folder; what the library has already says how the release compares, and Replace puts it in the
 * old file's place (kept a week). Remove offers it no more. Releases no TMDB title answered for are Unmatched.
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
      <Button size='icon-sm' variant='ghost' onClick={() => setOpen(true)} aria-label='Uploaders followed' title='Uploaders followed'>
        <Users />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size='lg'>
          <DialogHeader>
            <DialogTitle>Uploaders followed</DialogTitle>
          </DialogHeader>
          <DialogBody className='flex flex-col gap-3'>
            {data === null ? <Spinner /> : (
              <ul className='flex flex-col border-t border-border'>
                {data.uploaders.map((row) => (
                  <li key={row.site + row.name} className='flex items-center gap-3 border-b border-border py-1.5 text-[13px]'>
                    <span className='font-semibold'>{row.name}</span>
                    <span className='text-muted-foreground'>{row.label}</span>
                    <span className='ml-auto flex flex-wrap justify-end gap-x-4 font-mono text-[12.5px] text-muted-foreground'>
                      <span>{row.read.toLocaleString()} read</span>
                      <span className='text-success'>{row.german} German</span>
                      {row.site === 'tpb'
                        ? row.blocked_until
                          ? <span className='text-warning' title='The Pirate Bay answered "too many requests"'>{row.unread} waiting until {new Date(row.blocked_until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                          : <span>{row.unread ? `${row.unread} to read` : 'newest 50 read'}</span>
                        : <span>{row.done ? 'all read' : `at page ${row.back_to_page ?? 1}`}</span>}
                    </span>
                    <Button size='icon-sm' variant='ghost' aria-label={`Stop following ${row.name}`} title='Stop following' disabled={busy}
                      onClick={() => void act(() => api.masUnfollowUploader(row.site, row.name))}>
                      <X />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <form className='flex flex-wrap gap-2' onSubmit={(event) => { event.preventDefault(); if (name.trim()) void act(() => api.masFollowUploader(site, name.trim())); }}>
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
      <Button size='sm' variant='ghost' onClick={() => setOpen(true)} title='Files a better release took the place of, kept for a week'>
        <History data-icon='inline-start' /> Replaced <span className='font-mono text-[12px] text-muted-foreground'>{files.length}</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size='lg' className='max-h-[85dvh]'>
          <DialogHeader>
            <DialogTitle>Replaced files</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <ul className='flex flex-col divide-y divide-border border-y border-border'>
              {files.map((file) => (
                <li key={file.id} className='flex items-center gap-3 py-1.5 text-[13px]'>
                  <div className='min-w-0 flex-1'>
                    <div className='truncate' title={file.file}>{file.file}</div>
                    <div className='truncate font-mono text-[12.5px] text-muted-foreground' title={file.release}>
                      {formatSize(file.bytes)}, goes on {new Date(file.until * 1000).toLocaleDateString()}, replaced by {file.release}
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
  const [kind, setKind] = useKept<Kind>('mas.review.kind', 'all');
  const [query, setQuery] = useKept('mas.review.query', '');
  // What the library lacks first.
  const [place, setPlace] = useKept<Place>('mas.review.place', 'new');
  const [sort, setSort] = useKept<SortState<SortKey>>('mas.review.sort', { key: 'found', dir: 'desc' });
  // A title looked for from the library or the search is shown wherever it is.
  useAskedQuery((asked) => { setQuery(asked); setPlace('all'); setKind('all'); });
  const [looking, setLooking] = useState(false);
  // Releases whose swarm has no seed left (torrent/swarm.py): out of the list unless asked for.
  const [showDead, setShowDead] = useKept('mas.review.showDead', false);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  // The panel as a sheet, on a narrow window; the release picked in it, of the title in focus.
  const [sheet, setSheet] = useState(false);
  const [choice, setChoice] = useState<{ row: string; id: string } | null>(null);
  const art = useTitleArt();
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
      success: how.replace ? 'Queued, to take the old file’s place' : 'Queued',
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
        return `${queued} release${queued === 1 ? '' : 's'} queued${failed.length ? `, ${failed.length} refused` : ''}`;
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
      toast.success(`${result.added} new release${result.added === 1 ? '' : 's'} of ${result.found} looked at`);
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
  const shownRows = useProgressive(rows, 26, 40);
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

  // What the panel shows: the title of the row in focus with every release of it, whatever the filter leaves out.
  const byRelease = useMemo(() => new Map(listed.map((row) => [row.release.id, row])), [listed]);
  const chosenOf = (id: string) => {
    const row = byRelease.get(id);
    if (!row) return null;
    const group = groups.find((one) => one.key === row.group.key) ?? row.group;
    return { group, release: (choice?.row === id && group.releases.find((one) => one.id === choice.id)) || row.release };
  };
  function take(group: Group, release: MasReviewRelease) {
    const { adds, replaces, instead } = waysOf(group, release);
    if (adds) download(release, { instead });
    else if (replaces) setReplacing({ group, release });
  }
  const step = (id: string, by: number) => {
    const at = chosenOf(id);
    const next = at?.group.releases[at.group.releases.indexOf(at.release) + by];
    if (next) setChoice({ row: id, id: next.id });
  };
  const withChosen = (run: (at: { group: Group; release: MasReviewRelease }) => void) => (id: string) => { const at = chosenOf(id); if (at) run(at); };
  const keyed = withChosen(({ group, release }) => take(group, release));
  const keys = useRowKeys(useMemo(() => listed.map((row) => row.release.id), [listed]), {
    enter: keyed,
    d: keyed,
    r: withChosen(({ group, release }) => { if (waysOf(group, release).replaces) setReplacing({ group, release }); }),
    x: withChosen(({ release }) => remove([release.id])),
    m: withChosen(({ group, release }) => link(group, group.match ? group.releases.map((row) => row.id) : [release.id])),
    s: withChosen(({ release }) => checkSeeds([release.id])),
    ' ': (id) => picks.pick(id, !picks.picked.has(id)),
    arrowright: (id) => step(id, 1),
    arrowleft: (id) => step(id, -1),
  }, [kind, query, place, sort]);
  const shown = keys.focused ? chosenOf(keys.focused) : null;
  const on = useStable<RowActs>({
    open: (group) => setOpened((current) => { const next = new Set(current); if (!next.delete(group.key)) next.add(group.key); return next; }),
    tick: (id, checked) => picks.tick(id, checked),
    click: (id, event) => {
      if ((event.target as HTMLElement).closest('a, button, input, [role="checkbox"]')) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey) picks.rowClick(id, event);
      else { keys.focus(id); setSheet(true); }
    },
    press: picks.rowMouseDown,
    download: (release, how) => download(release, how),
    replace: (group, release) => setReplacing({ group, release }),
    remove: (release) => remove([release.id]),
  });

  return (
    <div className='flex flex-col'>
      <DecideBar>
        <ToggleGroup aria-label='What the library has' className='no-bar max-w-full overflow-x-auto' value={[place]} onValueChange={(values) => values[0] && setPlace(values[0] as Place)}>
          {([
            ['new', 'New', 'The library has nothing of it'],
            ['upgrade', 'Upgrades', 'Better than the library’s file, or with German or episodes it lacks'],
            ['alternative', 'Alternatives', 'The others of a title you have taken one of'],
            ['owned', 'In library', 'The library’s file is as good or better'],
            ['all', 'All', 'Every release waiting'],
          ] as const).map(([value, label, title]) => (
            <ToggleGroupItem key={value} value={value} title={title}>
              {label} <span className='font-mono text-[11.5px] text-muted-foreground'>{counts[value]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ToggleGroup aria-label='Films or shows' value={[kind]} onValueChange={(values) => values[0] && setKind(values[0] as Kind)}>
          <ToggleGroupItem value='all'>Both</ToggleGroupItem>
          <ToggleGroupItem value='movie'>Films</ToggleGroupItem>
          <ToggleGroupItem value='show'>Shows</ToggleGroupItem>
        </ToggleGroup>
        <InputGroup className='w-52 max-sm:w-auto max-sm:min-w-32 max-sm:flex-1'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Title, year, release' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter releases' />
        </InputGroup>
        <div className='ml-auto flex items-center gap-1'>
          {deadCount > 0 && (
            <Button size='sm' variant={showDead ? 'secondary' : 'ghost'} aria-pressed={showDead} onClick={() => setShowDead((now) => !now)}
              title='Releases no seed answered for in several checks'>
              Dead <span className='font-mono text-[12px] text-muted-foreground'>{deadCount}</span>
            </Button>
          )}
          <KeptButton />
          <UploadersButton />
          <Button size='icon-sm' variant='ghost' onClick={() => void lookNow()} disabled={looking} aria-label='Look for releases now' title='Look for releases now'>
            <RefreshCw className={looking ? 'animate-spin' : ''} />
          </Button>
        </div>
      </DecideBar>

      {review === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <DecideEmpty>{query ? 'Nothing matches' : 'All decided'}</DecideEmpty>
      ) : (
        <DecideSplit
          open={sheet}
          onClose={() => setSheet(false)}
          list={(
            <Table variant='plain' size='sm' containerProps={{ className: 'overflow-visible' }}>
              <TableHeader className='bg-card xl:sticky xl:top-12 xl:z-10'>
                <TableRow>
                  <TableHead className='w-10 pr-1.5'>
                    <QueueTick
                      label='Select every release shown'
                      checked={picked.length > 0 && picked.length === listed.length}
                      indeterminate={picked.length > 0 && picked.length < listed.length}
                      onChange={picks.all}
                    />
                  </TableHead>
                  <TableHead className='w-8 px-1'><span className='sr-only'>Cover</span></TableHead>
                  <SortHeader label='Title' column='name' sort={sort} onSort={toggleSort} />
                  <SortHeader label='Year' column='year' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Release' column='release' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Res' column='resolution' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <SortHeader label='Found' column='found' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <TableHead className='w-16'><span className='sr-only'>Actions</span></TableHead>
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
                      picked={picks.picked.has(release.id)}
                      focused={keys.focused === release.id}
                      on={on}
                    />
                  ));
                })}
              </TableBody>
            </Table>
          )}
          panel={shown && (
            <TitlePanel
              group={shown.group}
              release={shown.release}
              backdrop={art.tmdb(shown.group.kind, shown.group.match?.tmdb_id)?.backdrop}
              onChoose={(id) => setChoice({ row: keys.focused!, id })}
              onDownload={() => download(shown.release, { instead: waysOf(shown.group, shown.release).instead })}
              onReplace={() => setReplacing(shown)}
              onRemove={() => remove([shown.release.id])}
              onLink={() => link(shown.group, shown.group.match ? shown.group.releases.map((row) => row.id) : [shown.release.id])}
              onSeeds={() => checkSeeds([shown.release.id])}
            />
          )}
        />
      )}

      <SelectionBar count={picked.length} noun='release' onClear={picks.clear}>
        <Button size='sm' disabled={downloadable.length === 0} onClick={() => { downloadMany(downloadable); picks.clear(); }}
          title='One release a film; what would replace a file is decided one by one'>
          <Download data-icon='inline-start' /> Download {downloadable.length}
        </Button>
        <Button size='sm' variant='secondary' disabled={!oneKind} title={oneKind ? undefined : 'Tick films or shows alone to link them'}
          onClick={() => link(picked[0].group, picked.map((row) => row.release.id))}>
          <Link2 data-icon='inline-start' /> Link
        </Button>
        <Button size='sm' variant='secondary' onClick={() => checkSeeds(picked.map((row) => row.release.id))} title='Ask their peers now'>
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

/** What the library has, in a few words. */
function ownedText(owned: MasOwned, show: boolean): string {
  return [[owned.quality, owned.hdr].filter(Boolean).join(' '), show ? `${owned.files} episode${owned.files === 1 ? '' : 's'}` : null, formatSize(owned.size), germanOf(owned, show)].filter(Boolean).join(', ');
}
const germanOf = (owned: MasOwned, show: boolean) =>
  owned.german === 0 ? 'no German' : show && owned.german < owned.files ? `German ${owned.german} of ${owned.files}` : 'German';

/** How a release can be taken. A film there already is replaced; a season has both: only what is missing, or all of it anew. */
function waysOf(group: Group, release: MasReviewRelease) {
  const replaces = Boolean(release.compare?.replace);
  return {
    replaces,
    adds: group.kind === 'show' ? !replaces || (release.compare?.missing ?? 0) > 0 : !replaces,
    /** Another release of it is on its way: this one takes its place in the queue. */
    instead: blocking(group, release).length > 0,
  };
}

/** How a release compares with the library's file. */
function CompareTag({ compare, plain = false }: { compare?: MasCompare; /** In a list: no tooltips. */ plain?: boolean }) {
  if (!compare) return null;
  const rates = !plain && compare.rate && compare.owned?.rate ? `${compare.rate} against ${compare.owned.rate} Mbit/s, as H.264 would need` : undefined;
  return (
    <>
      {compare.owned && (compare.verdict === 'better' ? <StatusTag variant='success' title={rates}>Better</StatusTag>
        : compare.verdict === 'worse' ? <StatusTag variant='warning' title={rates}>Worse</StatusTag>
        : compare.verdict === 'same' ? <StatusTag variant='muted' title={rates}>Same</StatusTag>
        : <StatusTag variant='muted' title={plain ? undefined : 'Its name does not say enough to compare it'}>In library</StatusTag>)}
      {compare.owned && compare.owned.german === 0 && <StatusTag variant='info'>Adds German</StatusTag>}
      {compare.owned && (compare.missing ?? 0) > 0 && <StatusTag variant='info'>+{compare.missing} episodes</StatusTag>}
      {compare.upscaled && <StatusTag variant='muted' title={plain ? undefined : 'A 1080p picture made larger by software'}>Upscaled</StatusTag>}
    </>
  );
}

const DOWNLOADING = (row: MasReviewTitle['downloading'][number]) =>
  row.state === 'failed' ? { tone: 'destructive' as const, label: 'Failed' }
    : row.swarm?.state === 'dead' ? { tone: 'destructive' as const, label: 'No seeds' } : { tone: 'transfer' as const, label: 'Downloading' };

/** The title in focus: what the library has of it, what this release brings, its other releases. */
function TitlePanel({ group, release, backdrop, onChoose, onDownload, onReplace, onRemove, onLink, onSeeds }: {
  group: Group;
  release: MasReviewRelease;
  backdrop?: string | null;
  onChoose: (id: string) => void;
  onDownload: () => void;
  onReplace: () => void;
  onRemove: () => void;
  onLink: () => void;
  onSeeds: () => void;
}) {
  const { match } = group;
  const show = group.kind === 'show';
  const { adds, replaces, instead } = waysOf(group, release);
  const owned = release.compare?.owned ?? null;
  const german = match?.german_title && match.german_title.toLowerCase() !== group.name.toLowerCase() ? match.german_title : null;
  return (
    <DecidePanel
      backdrop={backdrop}
      poster={match?.poster_url}
      title={group.name}
      href={match && `https://www.themoviedb.org/${show ? 'tv' : 'movie'}/${match.tmdb_id}`}
      facts={(
        <>
          {group.year && <span>{group.year}</span>}
          <span>{show ? (release.season != null ? `Season ${release.season}` : 'Show') : 'Film'}</span>
          {!match && <StatusTag variant='warning' title='No TMDB title answered for its name'>Unmatched</StatusTag>}
        </>
      )}
      sub={german}
      actions={(
        <>
          {adds && (
            <Act variant='primary' hint='⏎' onClick={onDownload} title={instead ? `Instead of ${blocking(group, release)[0].title}` : show && replaces ? 'Only the episodes the library lacks in German' : undefined}>
              <Download data-icon='inline-start' /> {instead ? 'Take instead' : show && replaces ? `Add ${release.compare?.missing}` : 'Download'}
            </Act>
          )}
          {replaces && <Act variant={adds ? 'secondary' : 'primary'} hint={adds ? 'R' : '⏎'} onClick={onReplace}><ArrowLeftRight data-icon='inline-start' /> Replace</Act>}
          <Act hint='X' onClick={onRemove}><X data-icon='inline-start' /> Remove</Act>
          <Act variant='ghost' hint='M' onClick={onLink} title={match ? 'Link its releases to another title' : 'Link it to its title'}><Link2 data-icon='inline-start' /> {match ? 'Relink' : 'Link'}</Act>
          <Act variant='ghost' hint='S' onClick={onSeeds} title='Ask its peers now'><Radar data-icon='inline-start' /> Seeds</Act>
        </>
      )}
    >
      {(match?.downloading ?? []).map((row) => {
        const { tone, label } = DOWNLOADING(row);
        return (
          <p key={row.id} className='flex min-w-0 items-center gap-2 font-mono text-[12.5px]' title={row.title}>
            <StatusTag variant={tone}>{label}</StatusTag><span className='truncate'>{row.title}</span>
          </p>
        );
      })}
      {owned ? (
        <Versus
          verdict={<CompareTag compare={release.compare} />}
          rows={[
            ['Picture', [owned.quality, owned.hdr].filter(Boolean).join(' ') || null, release.resolution],
            ['Size', formatSize(owned.size), formatSize(release.size_bytes)],
            ['Bitrate', owned.rate ? `${owned.rate} Mbit/s` : null, release.compare?.rate ? `${release.compare.rate} Mbit/s` : null],
            ['Audio', germanOf(owned, show), 'German'],
            ['Codec', owned.codec?.toUpperCase() ?? null, /x265|h\.?265|hevc/i.test(release.title) ? 'HEVC' : /x264|h\.?264|avc/i.test(release.title) ? 'H264' : null],
            ['Episodes', show ? owned.files : null, show && release.compare?.missing ? `+${release.compare.missing}` : null],
          ]}
        />
      ) : match && <p className='text-[13px] text-muted-foreground'>{match.owned ? `Library: ${ownedText(match.owned, show)}` : 'Not in the library'}</p>}
      <ReleaseList count={group.releases.length}>
        {group.releases.map((row) => (
          <ReleaseChoice
            key={row.id}
            title={row.title}
            url={row.info_url}
            chosen={row.id === release.id}
            onChoose={() => onChoose(row.id)}
            facts={(
              <>
                {show && row.season != null && <span className='text-foreground-soft'>S{row.season}</span>}
                <span className='text-foreground-soft'>{row.resolution ?? '–'}</span>
                <span className='text-foreground-soft'>{formatSize(row.size_bytes)}</span>
                <SwarmSeeds swarm={row.swarm} seeders={row.seeders} />
                <span>{ago(row.found_at)}</span>
                {row.indexer && <span>{row.indexer}</span>}
              </>
            )}
            tags={<CompareTag compare={row.compare} />}
          />
        ))}
      </ReleaseList>
    </DecidePanel>
  );
}

interface RowActs {
  open: (group: Group) => void;
  tick: (id: string, on: boolean) => void;
  click: (id: string, event: MouseEvent) => void;
  press: (event: MouseEvent) => void;
  download: (release: MasReviewRelease, how?: How) => void;
  replace: (group: Group, release: MasReviewRelease) => void;
  remove: (release: MasReviewRelease) => void;
}

/** One release, one line. A title's first row carries the title; the others, opened, stand under it. Memoised: moving
 *  the focus draws two rows, not seven hundred. */
const ReviewRow = memo(function ReviewRow({ group, release, first, open, picked, focused, on }: {
  group: Group;
  release: MasReviewRelease;
  first: boolean;
  open: boolean;
  picked: boolean;
  focused: boolean;
  on: RowActs;
}) {
  const { match } = group;
  const german = match?.german_title && match.german_title.toLowerCase() !== group.name.toLowerCase() ? match.german_title : null;
  const more = group.releases.length - 1;
  const { adds, replaces, instead } = waysOf(group, release);
  const cell = 'max-md:hidden font-mono text-[12.5px]';
  return (
    <TableRow id={rowId(release.id)} className={cn(rowClass, !first && 'bg-card')} data-selected={picked ? '' : undefined} data-focused={focused ? '' : undefined}
      onClick={(event) => on.click(release.id, event)} onMouseDown={on.press}>
      <TableCell className='w-10 pr-1.5'>
        <QueueTick label={'Select ' + release.title} checked={picked} onChange={(checked) => on.tick(release.id, checked)} />
      </TableCell>
      <TableCell className='w-8 px-1'>
        {first && <AnimePoster url={match?.poster_url ?? null} title={group.name} className='w-6 rounded-[4px] max-md:w-9' />}
      </TableCell>
      <TableCell className={cn('max-w-0 w-1/2 max-md:w-full', !first && 'md:hidden')}>
        {first && (
          <div className='flex min-w-0 items-center gap-2'>
            <span className={cn('truncate text-[13.5px] font-semibold', !match && 'text-foreground-soft')} title={group.name}>{group.name}</span>
            <span className='shrink-0 font-mono text-[12.5px] text-muted-foreground md:hidden'>{group.year ?? ''}</span>
            {!match && <StatusTag variant='warning'>Unmatched</StatusTag>}
            {german && <span className='min-w-0 shrink-[9999] truncate text-[12.5px] text-muted-foreground max-md:hidden' title={german}>{german}</span>}
            {(match?.downloading ?? []).slice(0, 1).map((row) => {
              const { tone, label } = DOWNLOADING(row);
              return <StatusTag key={row.id} variant={tone} title={row.title}>{label}</StatusTag>;
            })}
            {more > 0 && (
              <button type='button' aria-expanded={open} aria-label={open ? 'Hide the other releases' : `${more} more releases`} title={`${more} more release${more === 1 ? '' : 's'}`}
                onClick={() => on.open(group)} className='flex shrink-0 cursor-pointer items-center font-mono text-[12.5px] text-muted-foreground hover:text-foreground focus-ring'>
                +{more}<ChevronRight className={cn('size-3.5', open && 'rotate-90')} />
              </button>
            )}
          </div>
        )}
        <ReleaseLine title={release.title} facts={[release.season != null ? `S${release.season}` : null, release.resolution, formatSize(release.size_bytes), seedFact(release.swarm, release.seeders ?? 0), ago(release.found_at)]} />
        <div className='mt-1 flex flex-wrap gap-1 empty:hidden md:hidden'><CompareTag compare={release.compare} plain /></div>
      </TableCell>
      {first && <TableCell className={cn(cell, 'text-muted-foreground')}>{group.year ?? '–'}</TableCell>}
      {/* An opened release has the title's and the year's room for its whole name. */}
      <TableCell colSpan={first ? undefined : 3} className={cn(cell, 'w-1/2 max-w-0', !first && 'pl-6')}>
        <span className='flex min-w-0 items-center gap-2'>
          {release.season != null && <span className='shrink-0 font-semibold text-foreground-soft'>S{release.season}</span>}
          <span className='min-w-0 truncate text-muted-foreground' title={release.title}>{release.title}</span>
          <span className='ml-auto flex shrink-0 gap-1 pl-1 empty:hidden'><CompareTag compare={release.compare} plain /></span>
        </span>
      </TableCell>
      <TableCell className={cell}>{release.resolution ?? '–'}</TableCell>
      <TableCell numeric className={cn(cell, 'whitespace-nowrap')}>{formatSize(release.size_bytes)}</TableCell>
      <TableCell numeric className={cell} title={release.indexer ?? undefined}><SwarmSeeds swarm={release.swarm} seeders={release.seeders} /></TableCell>
      <TableCell numeric className={cn(cell, 'text-muted-foreground')} title={new Date(release.found_at * 1000).toLocaleString()}>{ago(release.found_at)}</TableCell>
      <TableCell className='w-16'>
        <div className={rowActions}>
          {adds ? (
            <RowButton onClick={() => on.download(release, { instead })} label={'Download ' + release.title} title={instead ? 'Take instead of the one downloading' : 'Download'}><Download /></RowButton>
          ) : replaces && (
            <RowButton onClick={() => on.replace(group, release)} label={'Replace with ' + release.title} title='Replace the library’s file'><ArrowLeftRight /></RowButton>
          )}
          <RowButton onClick={() => on.remove(release)} label={'Remove ' + release.title} title='Remove'><X /></RowButton>
        </div>
      </TableCell>
    </TableRow>
  );
});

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
        </DialogHeader>
        {target && owned && (
          <DialogBody className='flex flex-col gap-3'>
            <Versus
              verdict={<CompareTag compare={compare} />}
              rows={[
                ['Picture', [owned.quality, owned.hdr].filter(Boolean).join(' ') || null, target.release.resolution],
                ['Size', formatSize(owned.size), formatSize(target.release.size_bytes)],
                ['Audio', germanOf(owned, target.group.kind === 'show'), 'German'],
                ['Seeds', null, seedFact(target.release.swarm, target.release.seeders ?? 0)],
              ]}
            />
            <p className='font-mono text-[12.5px] text-muted-foreground [overflow-wrap:anywhere]'>{target.release.title}</p>
            {compare?.verdict === 'worse' && <p className='text-[13px] text-warning'>The library’s file looks better than this one.</p>}
            <p className='text-[13px] text-foreground-soft'>The old file is kept for a week.</p>
          </DialogBody>
        )}
        <DialogFooter>
          <Button variant='ghost' onClick={onClose}>Cancel</Button>
          <Button autoFocus onClick={() => target && onReplace(target)}><ArrowLeftRight data-icon='inline-start' /> Replace</Button>
        </DialogFooter>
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
          <DialogTitle>Which title is it?</DialogTitle>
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
            <p className='text-muted-foreground'>Nothing on TMDB</p>
          ) : (
            <ul className='grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-x-2.5 gap-y-4'>
              {results.map((item) => (
                <li key={item.tmdb_id}>
                  <button type='button' onClick={() => onPick(item, kind)} className='group block w-full cursor-pointer text-left focus-ring'>
                    <AnimePoster url={item.poster_url} title={item.name} className='w-full rounded-[4px]' />
                    <span className='mt-1.5 flex items-baseline gap-1.5'>
                      <span className='min-w-0 flex-1 truncate text-[13px] font-semibold group-hover:text-brand' title={item.name}>{item.name}</span>
                      <span className='font-mono text-[12px] text-muted-foreground'>{item.year ?? '–'}</span>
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

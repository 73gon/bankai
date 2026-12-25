import { useEffect, useState } from 'react';
import { Check, Download, ExternalLink, Magnet, Search } from '@/icons';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, NativeSelect, NativeSelectOption, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn,
} from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { FindBar, Quiet, Seeds, useAskedQuery } from '@/components/find/find-bar';
import { TorrentLinkField } from '@/components/torrent-link-field';
import { api, type DirectKind, type DirectRelease, type DirectSearch, type DirectTarget, type DiscoverItem } from '@/lib/api';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';
import { formatBytes } from '@/lib/utils';

type View = {
  query: string;
  kind: DirectKind;
  quality: string;
  include: string;
  exclude: string;
  minSeeders: string;
};

const QUALITIES = ['all', '2160p', '1080p', '720p', '480p'];

// The search and its filters, kept for this browser tab: leaving the page and
// coming back finds them -- and the last results -- as they were.
const VIEW_KEY = 'bankai:torrents:view';
const DEFAULT_VIEW: View = { query: '', kind: 'show', quality: 'all', include: '', exclude: '', minSeeders: '1' };
let lastResult: { key: string; result: DirectSearch } | null = null;

function storedView(): View {
  try {
    const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? '{}');
    return {
      query: typeof saved.query === 'string' ? saved.query : '',
      kind: saved.kind === 'movie' ? 'movie' : 'show',
      quality: QUALITIES.includes(saved.quality) ? saved.quality : 'all',
      include: typeof saved.include === 'string' ? saved.include : '',
      exclude: typeof saved.exclude === 'string' ? saved.exclude : '',
      minSeeders: typeof saved.minSeeders === 'string' ? saved.minSeeders : DEFAULT_VIEW.minSeeders,
    };
  } catch {
    return { ...DEFAULT_VIEW };
  }
}

function viewKey(view: View) {
  return JSON.stringify(view);
}

function published(value: string | null) {
  const at = value ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? '–' : ago(at / 1000);
}

/** The folder a download lands in, as it will be named: shown before it starts. */
function preview(target: DirectTarget | undefined, kind: DirectKind, title: string, year: string, season: string) {
  if (!target || !title.trim()) return '';
  const name = year ? `${title.trim()} (${year})` : title.trim();
  return kind === 'movie'
    ? `${target.root}/${name}/${name}.mkv`
    : `${target.root}/${name}/Season ${String(Number(season) || 1).padStart(2, '0')}/${title.trim()} - S${String(Number(season) || 1).padStart(2, '0')}E01.mkv …`;
}

function DownloadDialog({ release, kind, targets, onClose }: {
  release: DirectRelease | null;
  kind: DirectKind;
  targets: DirectTarget[];
  onClose: () => void;
}) {
  // What it is comes from TMDB, as for Review's downloads: the folder is named as TMDB names the
  // title, so the library and Jellyfin match it. Searched by the release's name first; any search
  // may be typed. Only a title TMDB does not know is named by hand.
  const [asKind, setAsKind] = useState<DirectKind>(kind);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<DiscoverItem[] | null>(null);
  const [tmdb, setTmdb] = useState<DiscoverItem | null>(null);
  const [byHand, setByHand] = useState(false);
  const [title, setTitle] = useState('');
  const [year, setYear] = useState('');
  const [season, setSeason] = useState('');
  const [root, setRoot] = useState('');
  const [busy, setBusy] = useState(false);

  async function search(text: string, which: DirectKind, preferYear: number | null, choose: boolean) {
    if (!text.trim()) return;
    setMatches(null);
    try {
      const found = (await api.discoverSearch(text.trim(), which, 'title', 0, 12)).items.filter((item) => item.tmdb_id);
      // Opening: the same year if the name says one (remakes share a name), else the first; it stands first in the list.
      const best = found.find((item) => preferYear && item.year === preferYear) ?? (preferYear ? null : found[0] ?? null);
      setMatches(best ? [best, ...found.filter((item) => item !== best)] : found);
      if (choose) setTmdb(best);
    } catch (error: any) {
      toast.error(error.message);
      setMatches([]);
    }
  }

  useEffect(() => {
    if (!release) return;
    const guessed = release.guess;
    setAsKind(kind);
    setQuery(guessed.title);
    setTitle(guessed.title);
    setYear(guessed.year ? String(guessed.year) : '');
    setSeason(guessed.season ? String(guessed.season) : '');
    setTmdb(null);
    setByHand(false);
    void search(guessed.title, kind, guessed.year, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [release, kind]);

  const library = asKind === 'movie' ? 'movies' : 'shows';
  const choices = targets.filter((row) => row.library === library);
  useEffect(() => {
    if (!release) return;
    const remembered = (() => {
      try { return localStorage.getItem(`bankai:torrents:root:${library}`); } catch { return null; }
    })();
    const pick = choices.find((row) => row.root === remembered && row.exists)
      ?? choices.find((row) => row.language === (release.languages?.includes('German') ? 'German' : 'English') && row.exists)
      ?? choices.find((row) => row.exists);
    setRoot(pick?.root ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [release, library, targets]);

  // The name the folder gets: TMDB's, or typed when TMDB does not know it.
  const name = byHand ? title.trim() : tmdb?.name ?? '';
  const yearText = byHand ? year.trim() : tmdb?.year ? String(tmdb.year) : '';
  const yearNumber = yearText ? Number(yearText) : null;
  const target = choices.find((row) => row.root === root);
  const problem = !name
    ? byHand ? 'Needs a title' : 'Which title is it?'
    : yearNumber !== null && !(yearNumber >= 1900 && yearNumber <= 2100)
      ? 'Not a year'
      : !target
        ? 'Needs a folder'
        : null;

  async function start() {
    if (!release || problem || !target) return;
    setBusy(true);
    try {
      const answer = await api.directDownload({
        id: release.id,
        kind: asKind,
        root: target.root,
        title: name,
        year: yearNumber,
        season: asKind === 'show' && season.trim() ? Number(season) : null,
      });
      try { localStorage.setItem(`bankai:torrents:root:${library}`, target.root); } catch { /* per-browser convenience only */ }
      if (answer.status === 'duplicate') toast.info('Already queued');
      else toast.success(`Downloading ${name} into ${target.label.replace(' · ', ', ')}`);
      onClose();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  const path = preview(target, asKind, name, yearText, season);
  return (
    <Dialog open={release !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='lg' className='max-w-5xl'>
        <DialogHeader>
          <DialogTitle className='pr-8'><span className='block break-words font-mono text-[14px] font-semibold leading-snug'>{release?.title}</span></DialogTitle>
        </DialogHeader>
        <DialogBody className='grid min-h-0 flex-1 content-start gap-x-8 gap-y-4 overflow-y-auto md:grid-cols-[minmax(0,1fr)_19rem]'>
          <div className='flex min-w-0 flex-col'>
            <div className='flex items-center gap-2 border-b border-border'>
              {byHand ? (
                <>
                  <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder='Title' aria-label='Title' autoFocus className='my-1 min-w-0 flex-1' />
                  <Input type='number' min='1900' max='2100' value={year} onChange={(event) => setYear(event.target.value)} placeholder='Year' aria-label='Year' className='w-24' />
                </>
              ) : (
                <form className='flex min-w-0 flex-1 items-center gap-2.5' onSubmit={(event) => { event.preventDefault(); void search(query, asKind, null, false); }}>
                  {matches === null ? <Spinner className='size-4 shrink-0' /> : <Search className='size-4 shrink-0 text-muted-foreground' aria-hidden='true' />}
                  <input aria-label='Title on TMDB' value={query} onChange={(event) => setQuery(event.target.value)} className='h-10 min-w-0 flex-1 bg-transparent outline-none' />
                </form>
              )}
              <ToggleGroup<DirectKind>
                aria-label='Film or show'
                value={[asKind]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (!next || next === asKind) return;
                  setAsKind(next);
                  setTmdb(null);
                  void search(query, next, release?.guess.year ?? null, true);
                }}
              >
                <ToggleGroupItem<DirectKind> value='movie'>Film</ToggleGroupItem>
                <ToggleGroupItem<DirectKind> value='show'>Show</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {!byHand && matches?.length === 0 && <Quiet>TMDB knows no {asKind === 'movie' ? 'film' : 'show'} of that name.</Quiet>}
            {!byHand && (
              <div role='radiogroup' aria-label='Title'>
                {(matches ?? []).map((item) => {
                  const chosen = tmdb?.tmdb_id === item.tmdb_id;
                  return (
                    <button
                      key={item.tmdb_id}
                      type='button'
                      role='radio'
                      aria-checked={chosen}
                      onClick={() => setTmdb(item)}
                      className={cn('flex w-full cursor-pointer items-center gap-3 border-b border-border px-2 py-1.5 text-left focus-ring', chosen ? 'bg-raised' : 'hover:bg-raised/60')}
                    >
                      <AnimePoster url={item.poster_url} title={item.name} className='w-8 shrink-0 rounded-[4px]' />
                      <span className='min-w-0 flex-1'>
                        <span className='flex items-baseline gap-2'><span className='truncate font-semibold'>{item.name}</span><span className='font-mono text-[12.5px] text-muted-foreground'>{item.year ?? ''}</span></span>
                        {item.overview && <span className='block truncate text-[12.5px] text-muted-foreground'>{item.overview}</span>}
                      </span>
                      {chosen && <Check className='size-4 shrink-0 text-brand' aria-hidden='true' />}
                    </button>
                  );
                })}
              </div>
            )}
            <Button size='sm' variant='ghost' className='mt-1 self-start' onClick={() => { if (!byHand && tmdb) { setTitle(tmdb.name); setYear(tmdb.year ? String(tmdb.year) : ''); } setByHand(!byHand); }}>
              {byHand ? 'Pick it on TMDB' : 'Name it by hand'}
            </Button>
          </div>

          <div className='flex min-w-0 flex-col gap-3'>
            <div role='radiogroup' aria-label='Folder' className='border-t border-border'>
              {choices.map((row) => {
                const chosen = row.root === root;
                return (
                  <button key={row.root} type='button' role='radio' aria-checked={chosen} disabled={!row.exists} onClick={() => setRoot(row.root)} className={cn('flex w-full flex-col border-b border-border px-2 py-1.5 text-left focus-ring enabled:cursor-pointer disabled:opacity-45', chosen ? 'bg-raised' : 'enabled:hover:bg-raised/60')}>
                    <span className='flex items-center justify-between gap-2 font-semibold'>{row.label.replace(' · ', ', ')}{chosen && <Check className='size-4 text-brand' aria-hidden='true' />}</span>
                    <span className='truncate font-mono text-[12px] text-muted-foreground'>{row.root}</span>
                  </button>
                );
              })}
            </div>
            {asKind === 'show' && (
              <label className='flex items-center justify-between gap-3 text-[13px]' title='Only for files that name an episode alone'>
                Season
                <Input type='number' min='0' value={season} onChange={(event) => setSeason(event.target.value)} placeholder='From names' className='w-32' />
              </label>
            )}
            {path && <p className='break-all font-mono text-[12.5px] text-foreground-soft'>{path}</p>}
          </div>
        </DialogBody>
        <DialogFooter>
          {problem && <span className='mr-auto text-[13px] text-warning'>{problem}</span>}
          <Button disabled={Boolean(problem) || busy} onClick={() => void start()}>
            {busy ? <Spinner /> : <Download data-icon='inline-start' />} Download
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const isMagnet = (text: string) => /^magnet:\?.*xt=urn:btih:/i.test(text.trim());

/** A release one has as a magnet link or a .torrent: taken on to the download dialog. */
function FromMagnetDialog({ open, onClose, onRelease }: { open: boolean; onClose: () => void; onRelease: (release: DirectRelease) => void }) {
  const [magnet, setMagnet] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setMagnet(''); }, [open]);
  const valid = isMagnet(magnet);
  async function next() {
    setBusy(true);
    try {
      onRelease(await api.directMagnet(magnet.trim()));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent size='lg' data-confirm='' className='max-w-2xl'>
        <DialogHeader><DialogTitle>Magnet or .torrent</DialogTitle></DialogHeader>
        <DialogBody>
          <TorrentLinkField multiline autoFocus value={magnet} onChange={setMagnet} disabled={busy} />
          {magnet.trim() && !valid && <p className='mt-2 text-[13px] text-warning'>Not a magnet link</p>}
        </DialogBody>
        <DialogFooter>
          <Button onClick={() => void next()} disabled={!valid || busy}>{busy && <Spinner />} Next</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Films & shows, Torrents: any release Prowlarr finds, downloaded and filed as it is into the folder picked for it --
 * English-only shows, say, which the German pipeline would not take. A magnet link in the search line is taken as it is.
 */
export default function Torrents() {
  const [draft, setDraft] = useState<View>(storedView);
  const [view, setView] = useState<View | null>(() => (draft.query.trim() ? draft : null));
  const [result, setResult] = useState<DirectSearch | null>(() => (lastResult && view && lastResult.key === viewKey(view) ? lastResult.result : null));
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [targets, setTargets] = useState<DirectTarget[]>([]);
  const [picked, setPicked] = useState<DirectRelease | null>(null);
  // A release from a magnet or .torrent: its kind told from its name, not the search's.
  const [pickedKind, setPickedKind] = useState<DirectKind | null>(null);
  const [fromMagnet, setFromMagnet] = useState(false);

  useEffect(() => {
    api.directTargets().then((answer) => setTargets(answer.targets)).catch((error: any) => toast.error(error.message));
  }, []);

  useEffect(() => {
    try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(draft)); } catch { /* per-tab convenience only */ }
  }, [draft]);

  useEffect(() => {
    if (!view) return;
    const key = viewKey(view);
    if (lastResult?.key === key) {
      setResult(lastResult.result);
      return;
    }
    let cancelled = false;
    // Another search's rows (or its "found nothing") must not stand for this one while it runs.
    setResult(null);
    setFailed(null);
    setLoading(true);
    api.directSearch(view.query.trim(), view.kind, {
      quality: view.quality,
      titleFilters: view.include.trim(),
      excludeFilters: view.exclude.trim(),
      minSeeders: Math.max(0, Number.parseInt(view.minSeeders || '0', 10) || 0),
    })
      .then((answer) => {
        if (cancelled) return;
        lastResult = { key, result: answer };
        setResult(answer);
      })
      .catch((error: any) => !cancelled && setFailed(error.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
      // A hidden page's search is asked again when it is shown; no spinner is left behind.
      setLoading(false);
    };
  }, [view]);

  const [reading, setReading] = useState(false);
  async function takeMagnet(magnet: string) {
    setReading(true);
    try {
      const release = await api.directMagnet(magnet.trim());
      setPickedKind(release.guess.kind);
      setPicked(release);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setReading(false);
    }
  }

  function search() {
    if (!draft.query.trim()) return;
    if (isMagnet(draft.query)) {
      void takeMagnet(draft.query);
      return;
    }
    lastResult = null;
    setView({ ...draft });
  }

  useAskedQuery((query) => {
    const next: View = { ...draft, query, kind: /\bS\d{1,2}\b/i.test(query) ? 'show' : draft.kind };
    setDraft(next);
    setView(next);
  });

  /** Film or show: what was searched is searched there at once. */
  function setKind(kind: DirectKind) {
    const next = { ...draft, kind };
    setDraft(next);
    if (view && view.query === draft.query) setView(next);
  }

  function set<K extends keyof View>(key: K, value: View[K]) {
    setDraft((old) => ({ ...old, [key]: value }));
  }

  const enter = { onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter') search(); } };
  return (
    <div className='flex flex-col'>
      <FindBar
        value={draft.query}
        onChange={(query) => set('query', query)}
        onSearch={search}
        onClear={() => { setView(null); setResult(null); setFailed(null); }}
        busy={loading || reading}
        label='Search torrents'
        placeholder={draft.kind === 'show' ? 'Modern Family S01' : 'The Matrix 1999'}
        scope={(
          <ToggleGroup<DirectKind> aria-label='Films or shows' value={[draft.kind]} onValueChange={(values) => values[0] && setKind(values[0])}>
            <ToggleGroupItem<DirectKind> value='movie'>Films</ToggleGroupItem>
            <ToggleGroupItem<DirectKind> value='show'>Shows</ToggleGroupItem>
          </ToggleGroup>
        )}
      >
        <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={draft.quality} onChange={(event) => set('quality', event.target.value)} aria-label='Quality'>
          {QUALITIES.map((value) => <NativeSelectOption key={value} value={value}>{value === 'all' ? 'Any quality' : value}</NativeSelectOption>)}
        </NativeSelect>
        <Input size='sm' className='w-40 max-sm:min-w-36 max-sm:flex-1' value={draft.include} onChange={(event) => set('include', event.target.value)} {...enter} placeholder='With x265, BluRay' aria-label='Name has one of' title='One of these in its name, commas between' />
        <Input size='sm' className='w-40 max-sm:min-w-36 max-sm:flex-1' value={draft.exclude} onChange={(event) => set('exclude', event.target.value)} {...enter} placeholder='Without CAM, TS' aria-label='Name has none of' title='None of these in its name, commas between' />
        <label className='flex items-center gap-1.5 text-[13px] text-muted-foreground'>Seeds from
          <Input size='sm' className='w-16' type='number' min='0' value={draft.minSeeders} onChange={(event) => set('minSeeders', event.target.value)} {...enter} />
        </label>
        {result && <span className='ml-2 font-mono text-[12.5px] text-muted-foreground'><span className='text-foreground'>{result.items.length}</span> of {result.found}</span>}
        <Button size='sm' variant='ghost' className='ml-auto' onClick={() => setFromMagnet(true)}><Magnet data-icon='inline-start' /> Magnet or .torrent</Button>
      </FindBar>

      {loading && !result && <Quiet>Asking every indexer; a slow one takes up to a minute.</Quiet>}
      {!loading && failed && <p className='flex items-center gap-3 py-4 text-[13px] text-destructive'>{failed} <Button size='sm' variant='secondary' onClick={search}>Again</Button></p>}
      {result && result.items.length === 0 && <Quiet>{result.problem ?? (result.found ? `None of ${result.found} passes the filters.` : 'Nothing found.')}</Quiet>}
      {result && result.items.length > 0 && (
        <Table variant='plain' size='sm'>
          <TableHeader>
            <TableRow>
              <TableHead className='w-full'>Release</TableHead>
              <TableHead className='max-md:hidden'>Picture</TableHead>
              <TableHead className='max-md:hidden'>Languages</TableHead>
              <TableHead numeric className='max-sm:hidden'>Size</TableHead>
              <TableHead numeric>Seeds</TableHead>
              <TableHead className='max-lg:hidden'>Indexer</TableHead>
              <TableHead numeric className='max-lg:hidden'>Age</TableHead>
              <TableHead><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.items.map((row) => {
              const picture = [row.resolution, row.source, row.codec?.toUpperCase()].filter(Boolean).join(' ');
              return (
                <TableRow key={row.id} className='data-row'>
                  <TableCell className='max-w-0 py-1.5'>
                    <span className='block truncate' title={row.title}>{row.title}</span>
                    <span className='block truncate font-mono text-[12.5px] text-muted-foreground md:hidden'>{[picture, formatBytes(row.size_bytes), row.languages.join(' ')].filter(Boolean).join(', ')}</span>
                  </TableCell>
                  <TableCell className='whitespace-nowrap py-1.5 font-mono text-[12.5px] max-md:hidden'>{picture || '–'}</TableCell>
                  <TableCell className='whitespace-nowrap py-1.5 text-[12.5px] max-md:hidden'>
                    {row.languages.length === 0 ? '–' : row.languages.map((language) => <span key={language} className={cn('mr-1.5', language === 'German' ? 'font-semibold text-success' : 'text-muted-foreground')}>{language}</span>)}
                  </TableCell>
                  <TableCell numeric className='whitespace-nowrap py-1.5 text-muted-foreground max-sm:hidden'>{formatBytes(row.size_bytes)}</TableCell>
                  <TableCell numeric className='py-1.5'><Seeds count={row.seeders} /></TableCell>
                  <TableCell className='whitespace-nowrap py-1.5 text-[12.5px] text-muted-foreground max-lg:hidden'>{row.indexer}</TableCell>
                  <TableCell numeric className='py-1.5 text-muted-foreground max-lg:hidden'>{published(row.published)}</TableCell>
                  <TableCell className='py-1'>
                    <div className='flex justify-end gap-0.5'>
                      <Button size='icon-sm' variant='ghost' aria-label={'Download ' + row.title} title='Download' onClick={() => { setPickedKind(null); setPicked(row); }}><Download /></Button>
                      <Button size='icon-sm' variant='ghost' aria-label='On the indexer' title='On the indexer' nativeButton={false} disabled={!row.info_url} render={<a href={row.info_url ?? undefined} target='_blank' rel='noreferrer' />}><ExternalLink /></Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <DownloadDialog release={picked} kind={pickedKind ?? result?.kind ?? draft.kind} targets={targets} onClose={() => { setPicked(null); setPickedKind(null); }} />
      <FromMagnetDialog
        open={fromMagnet}
        onClose={() => setFromMagnet(false)}
        onRelease={(release) => { setFromMagnet(false); setPickedKind(release.guess.kind); setPicked(release); }}
      />
    </div>
  );
}

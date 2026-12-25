import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useKept, useOnChange } from '@/lib/kept';
import { EmptyMark } from '@/components/empty-mark';
import { useNavigate } from 'react-router-dom';
import { ArrowRightToLine, Ban, Download, ExternalLink, FolderInput, FolderTree, Link2, ListOrdered, Merge, MoreHorizontal, Network, PanelRightOpen, Pencil, Plus, RotateCcw, Scissors, Star, StarOff, Trash2 } from '@/icons';
import { inBackground, toast } from '@/lib/toast';
import {
  api, pagePaths, recall,
  type MangaBreakdown, type MangaChapterRun, type MangaCollection, type MangaDetail, type MangaEntry, type MangaFolder, type MangaGraphNode,
  type MangaLayoutPlan, type MangaLibrary as Library, type MangaRelease, type MangaSeries,
} from '@/lib/api';
import { anilistMangaUrl, anilistName, anilistUrl, formatLabel } from '@/lib/anilist';
import { formatBytes } from '@/lib/utils';
import { AnimePoster } from '@/components/AnimePoster';
import { MangaGraph } from '@/components/MangaGraph';
import { MangaPickDialog } from '@/components/MangaPickDialog';
import { MoveMangaFiles } from '@/components/MoveMangaFiles';
import { SegmentMeter, rampParts } from '@/components/segment-meter';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { StatusTag, type StatusVariant } from '@/components/status-tag';
import { TruncatedText } from '@/components/TruncatedText';
import { releaseSpan } from '@/pages/MangaReview';
import { LibrarySplit } from '@/components/library-split';
import { SelectionBar } from '@/components/selection-bar';
import { TitleHead } from '@/components/title-head';
import { CORNER_TAG, FooterStat, LibraryFooter, LibraryHeader, PosterCard, PosterOrder, PosterGrid, TitlePage, formatSize, shortSize, useLibraryAddress, useLibraryView } from '@/components/library/library-page';
import { ago } from '@/lib/time';
import { useEscape } from '@/lib/use-escape';
import {
  Button, Checkbox, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  Empty, EmptyDescription, EmptyTitle, Input, Menu, MenuContent, MenuItem, MenuTrigger, Progress, Skeleton,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn,
} from '@zonsh/ui';

type Tab = 'library' | 'followed' | 'downloads' | 'match';
// 'split': the table beside the open series, to try out against the series' own page.
type SortKey = 'title' | 'volumes' | 'chapters' | 'size' | 'state';

const FIRST_DIRECTION: Record<SortKey, SortDir> = { title: 'asc', volumes: 'desc', chapters: 'desc', size: 'desc', state: 'asc' };
// The table's lesser columns, by the table's own width.
const COLUMN_CHAPTERS = 'hidden @3xl:table-cell';
const COLUMN_SIZE = 'hidden @xl:table-cell';
const COLUMN_STATE = 'hidden @lg:table-cell';

const STATUS: Record<string, { label: string; variant: StatusVariant }> = {
  review: { label: 'To review', variant: 'review' },
  queued: { label: 'Waiting for qBittorrent', variant: 'queue' },
  downloading: { label: 'Downloading', variant: 'torrent' },
  publishing: { label: 'Filing', variant: 'transfer' },
  done: { label: 'In the library', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  discarded: { label: 'Discarded', variant: 'muted' },
  owned: { label: 'Had it all', variant: 'muted' },
};

/** What a download put into the library and what it left out, each file with why on hover. */
function FiledNote({ release }: { release: MangaRelease }) {
  const copied = release.copied ?? [];
  const left = release.left ?? [];
  const reasons = [...new Set(left.map(([, why]) => why))];
  return (
    <span
      className='font-mono text-[12.5px] text-muted-foreground'
      title={[...copied.map((name) => '+ ' + name), ...left.map(([name, why]) => `− ${name}: ${why}`)].join('\n')}
    >
      {copied.length} file{copied.length === 1 ? '' : 's'} filed
      {left.length > 0 && `, ${left.length} left out (${reasons.join(', ')})`}
    </span>
  );
}

export function ReleaseStatus({ release }: { release: MangaRelease }) {
  const status = STATUS[release.status] ?? { label: release.status, variant: 'default' as StatusVariant };
  return <StatusTag variant={status.variant} title={release.error || release.reason || undefined}>{status.label}</StatusTag>;
}




type Holding = { label: string; variant: StatusVariant; order: number; title: string };

/** How much of a series the library has: the drawer's badge, the table's State and its sort. */
function holding(have: number, total: number, files: number, finished: boolean, noun: string): Holding {
  if (have === 0) {
    return files > 0
      ? { label: 'Unknown', variant: 'muted', order: 3, title: `Its files do not say which ${noun} they hold` }
      : { label: 'Not in library', variant: 'muted', order: 4, title: 'Nothing of it in your library yet' };
  }
  if (have >= total) {
    return finished
      ? { label: 'Complete', variant: 'success', order: 0, title: `All ${total} ${noun} are in your library` }
      : { label: 'Up to date', variant: 'info', order: 1, title: `All ${total} ${noun} out so far are in your library` };
  }
  return { label: 'Partial', variant: 'warning', order: 2, title: `${have} of ${total} ${noun} in your library, ${total - have} missing` };
}

function seriesHolding(series: MangaSeries): Holding {
  const count = series.count ?? { unit: 'chapter', have: 0, total: 0 };
  return holding(count.have, count.total, series.books ?? 0, series.status === 'FINISHED', count.unit === 'volume' ? 'volumes' : 'chapters');
}

const SORTERS: Record<SortKey, (series: MangaSeries) => number | string> = {
  title: (series) => anilistName(series).toLocaleLowerCase(),
  volumes: (series) => series.owned_volumes ?? 0,
  chapters: (series) => (series.count?.unit === 'chapter' ? series.count.have : -1),
  size: (series) => series.size ?? 0,
  state: (series) => seriesHolding(series).order,
};

/** "12/24" and a meter of it; "?" where nothing says how many there are. */
function CountMeter({ have, total, noun }: { have: number; total: number; noun: string }) {
  if (!have && !total) return <span className='font-mono text-[12px] text-muted-foreground'>–</span>;
  return (
    <div className='flex items-center gap-2'>
      <SegmentMeter className='w-[74px]' total={total || have} title={`${have} of ${total || '?'} ${noun}`} parts={rampParts(have, total || have)} />
      <span className='font-mono text-[12px] text-muted-foreground'>{have}/{total || '?'}</span>
    </div>
  );
}

// -- The drawer: a series' chapters, relations and releases ----------------------------

function span(from: number, to: number) {
  return from === to ? String(from) : from + '–' + to;
}

/** A run's name, as its tile says it: "Vol 12", "Ch 45–51"; a file that says neither, by its name. */
function runTitle(run: MangaChapterRun, byVolume: boolean): { big: string; small: string } {
  const range = run.from != null && run.to != null ? span(run.from, run.to) : null;
  if (byVolume) return { big: range ?? '?', small: run.kind === 'missing' ? 'missing' : range ? '' : run.via ?? '' };
  if (run.kind === 'volume' && run.volume != null) return { big: String(run.volume), small: range ? 'ch ' + range : '' };
  if (run.kind === 'missing') {
    const volume = run.volume == null ? '' : 'vol ' + (run.volume_to != null && run.volume_to !== run.volume ? span(run.volume, run.volume_to) : run.volume);
    return { big: range ? 'ch ' + range : '?', small: volume || 'missing' };
  }
  if (run.kind === 'chapter') return { big: range ? 'ch ' + range : '?', small: [run.volume != null ? 'vol ' + run.volume : null, run.names.length > 1 ? run.names.length + ' files' : null].filter(Boolean).join(', ') };
  return { big: range ? 'ch ' + range : '?', small: run.via ?? '' };
}

/**
 * Every volume and chapter as a tile: there, or a gap. A tile ticks its files (Shift: up to the last one ticked);
 * what can be done with them -- another series, other numbers -- is in the bar below. The rest of what is known of a
 * file is its tooltip.
 */
function Shelf({ breakdown, sizes, picked, onPick }: {
  breakdown: MangaBreakdown;
  sizes: Map<string, number>;
  picked: Set<string>;
  onPick: (names: string[], on: boolean) => void;
}) {
  const byVolume = breakdown.unit === 'volume';
  const last = useRef<number | null>(null);
  const files = useMemo(() => [...new Set(breakdown.rows.flatMap((run) => run.names))], [breakdown]);
  const ticked = files.filter((name) => picked.has(name)).length;
  if (breakdown.rows.length === 0) return <p className='py-8 text-center text-muted-foreground'>Nothing of it in the library yet.</p>;
  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-center gap-3 font-mono text-[12.5px] text-muted-foreground'>
        {files.length > 0 && (
          <label className='flex cursor-pointer items-center gap-2'>
            <Checkbox nativeButton render={<button type='button' />} aria-label='Tick every file' checked={ticked === files.length} indeterminate={ticked > 0 && ticked < files.length} onCheckedChange={(on) => onPick(files, on)} />
            All
          </label>
        )}
        <span><span className='text-foreground'>{breakdown.have}</span> of {breakdown.last ? breakdown.last - breakdown.first + 1 : '?'} {byVolume ? 'volumes' : 'chapters'}</span>
        {breakdown.missing > 0 && <span className='text-warning'>{breakdown.missing} missing</span>}
      </div>
      <ul className='grid grid-cols-[repeat(auto-fill,minmax(5.25rem,1fr))] gap-1'>
        {breakdown.rows.map((run, index) => {
          const { big, small } = runTitle(run, byVolume);
          const on = run.names.length > 0 && run.names.every((name) => picked.has(name));
          const size = run.names.reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0);
          const wide = run.kind === 'other' || run.kind === 'chapter' && run.names.length > 1 && big.length > 7;
          const facts = [
            run.names.join('\n'),
            size ? formatBytes(size) : null,
            run.guessed ? 'Its pages do not name their chapters: worked out from the volumes around it' : null,
            run.note,
          ].filter(Boolean).join('\n');
          const inside = (
            <>
              <span className={cn('truncate text-[15px] font-semibold leading-none tracking-[-0.03em]', big.startsWith('ch') && 'text-[13px]')}>{big}</span>
              <span className='truncate font-mono text-[12px] leading-tight opacity-75'>{small || (size ? formatBytes(size) : '')}{run.guessed && ' ~'}</span>
              {run.note && <span aria-hidden='true' className='absolute right-1.5 top-1.5 size-1.5 rounded-full bg-warning' />}
            </>
          );
          return (
            <li key={(run.names[0] ?? 'missing') + '|' + run.from + '|' + index} className={cn(wide && 'col-span-2')}>
              {run.names.length === 0 ? (
                <span className='flex h-12 flex-col justify-center gap-1 px-2.5 text-warning outline-1 -outline-offset-1 outline-dashed outline-warning/45' title='Missing'>{inside}</span>
              ) : (
                <button
                  type='button'
                  aria-pressed={on}
                  aria-label={`${big} ${small}`}
                  title={facts}
                  onClick={(event) => {
                    const from = event.shiftKey && last.current !== null ? last.current : index;
                    const [a, b] = [Math.min(from, index), Math.max(from, index)];
                    onPick(breakdown.rows.slice(a, b + 1).flatMap((other) => other.names), !on);
                    last.current = index;
                  }}
                  className={cn(
                    'press relative flex h-12 w-full cursor-pointer flex-col justify-center gap-1 px-2.5 text-left focus-ring',
                    on ? 'bg-brand text-brand-ink' : run.kind === 'chapter' ? 'bg-info/16 hover:bg-info/26' : 'bg-raised hover:bg-lifted',
                  )}
                >
                  {inside}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What the picked graph entries can do to the collection: the anime library's actions, for manga. */
function CollectionActions({ nodes, root, collection, armed, busy, onArm, onAct }: {
  nodes: MangaGraphNode[];
  root: MangaDetail;
  collection: MangaDetail['collection'];
  armed: number | null;
  busy: boolean;
  onArm: (id: number | null) => void;
  onAct: (work: () => Promise<MangaLayoutPlan>, done: string) => Promise<void>;
}) {
  const note = (text: string) => <p className='text-[13px] text-muted-foreground'>{text}</p>;
  const members = nodes.filter((node) => node.in_collection || (!collection && node.anilist_id === root.anilist_id));
  const related = nodes.filter((node) => !members.includes(node));
  if (members.length > 0 && related.length > 0) return note('Pick entries of the collection or related ones, not both at once.');
  if (related.some((node) => (node.format === 'NOVEL') !== (root.kind === 'novel'))) {
    return note('Light novels and manga live in different libraries: they never share a collection.');
  }
  if (collection && members.length > 0) {
    if (members.length >= collection.members.length) return note('Pick fewer than all its entries to split some off.');
    return (
      <Button size='sm' variant='secondary' className='justify-start' disabled={busy} onClick={() => void onAct(
        () => api.splitMangaCollection(members.map((node) => node.anilist_id)),
        members.length === 1 ? members[0].title + ' split off' : members.length + ' entries split off into a new collection',
      )}>
        <Scissors data-icon='inline-start' /> {members.length === 1 ? 'Split off on its own' : `Split these ${members.length} off into a new collection`}
      </Button>
    );
  }
  if (!collection && members.length > 0) return note('Pick a related manga to put this one together with it.');
  if (related.length !== 1) return note('Pull related entries in one at a time.');
  const node = related[0];
  if (!collection) {
    return (
      <div className='flex flex-col gap-2'>
        {node.collection_id != null ? (
          <Button size='sm' variant='secondary' className='justify-start' disabled={busy} onClick={() => void onAct(
            () => api.includeInMangaCollection(root.anilist_id, { collection: node.collection_id! }),
            anilistName(root) + ' moved into ' + node.collection_name,
          )}>
            <ArrowRightToLine data-icon='inline-start' /> Move it into {node.collection_name}
          </Button>
        ) : (
          <Button size='sm' variant='secondary' className='justify-start' disabled={busy} onClick={() => void onAct(
            () => api.includeInMangaCollection(node.anilist_id, { with: root.anilist_id }),
            node.title + ' and ' + anilistName(root) + ' are a collection now',
          )}>
            <Plus data-icon='inline-start' /> Put the two together in a collection
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className='flex flex-col gap-2'>
      <Button size='sm' variant='secondary' className='justify-start' disabled={busy} onClick={() => void onAct(
        () => api.includeInMangaCollection(node.anilist_id, { collection: collection.id }),
        node.title + ' pulled into ' + collection.name,
      )}>
        <Plus data-icon='inline-start' /> Pull this entry into the collection
      </Button>
      {node.collection_id != null && node.collection_id !== collection.id && (
        armed === node.collection_id ? (
          <Button size='sm' variant='destructive' className='justify-start' disabled={busy} onClick={() => void onAct(
            () => api.mergeMangaCollection(collection.id, node.collection_id!),
            'Merged ' + node.collection_name + ' into ' + collection.name,
          )}>
            <Merge data-icon='inline-start' /> Yes, merge all of {node.collection_name}
          </Button>
        ) : (
          <Button size='sm' variant='secondary' className='justify-start' disabled={busy} onClick={() => onArm(node.collection_id ?? null)}>
            <Merge data-icon='inline-start' /> Merge its whole collection in: {node.collection_name}
          </Button>
        )
      )}
    </div>
  );
}

/** A collection's entry as its tab says it: its name past the collection's -- "Part 3: Stardust
 *  Crusaders" -- or its whole name where that leaves too little ("Tokyo Ghoul:re", not "re"). */
function memberLabel(member: string, collection: string) {
  const plain = (text: string) => text.replace(/[’‘]/g, "'").toLocaleLowerCase();
  if (!plain(member).startsWith(plain(collection))) return member;
  const rest = member.slice(collection.length).replace(/^[\s:.,\-–—]+/, '');
  return rest.length >= 3 ? rest : member;
}

/** AniList's description without its markup and notes. */
function plainText(html: string | null | undefined): string {
  return (html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\n\s*(\(Source:|Notes?:)[\s\S]*$/, '').replace(/\n{2,}/g, '\n\n').trim();
}

/** One series: its own page (?series=<id>), or the right half of the split view. */
// Series answers kept while the page is open: a series opened again, or another entry of the
// collection, shows at once while its fresh answer comes (a click between entries waited 1-2 s).
const seen = new Map<number, MangaDetail>();

function SeriesView({ id, onOpen, onChanged }: { id: number | null; onOpen: (id: number) => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<MangaDetail | null>(null);
  const [releasesOpen, setReleasesOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Books ticked in the Chapters tab, and those being moved to another series.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<string[] | null>(null);
  // Moved to another series, or renumbered in this one.
  const [renumbering, setRenumbering] = useState(false);
  // The relations graph's dialog, and the question before the series is removed.
  const [graphOpen, setGraphOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The collection's name being edited (null: not), and a collection change under way.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [regrouping, setRegrouping] = useState(false);
  // The graph's picked manga (Shift+click adds), and a merge waiting for its "yes".
  const [graphPicked, setGraphPicked] = useState<number[]>([]);
  const [armed, setArmed] = useState<number | null>(null);
  const loads = useRef(0);
  const navigate = useNavigate();
  // Why the open series could not be loaded: shown with Retry instead of a skeleton that never ends.
  const [failed, setFailed] = useState<string | null>(null);

  async function load(which: number) {
    const mine = ++loads.current;
    setFailed(null);
    try {
      const answer = await api.mangaSeries(which);
      seen.set(which, answer);
      if (mine === loads.current) setDetail(answer);
      // The collection's other entries fetched behind it, one after another, so a click on one is instant.
      for (const member of answer.collection?.members ?? []) {
        if (mine !== loads.current) break;
        if (member.anilist_id === which || seen.has(member.anilist_id)) continue;
        try {
          seen.set(member.anilist_id, await api.mangaSeries(member.anilist_id));
        } catch {
          // A failed look-ahead costs nothing: the click loads it as before.
        }
      }
    } catch (error: any) {
      if (mine === loads.current) setFailed(error.message || 'The series could not be loaded');
    }
  }

  useOnChange(() => {
    setDetail(id !== null ? seen.get(id) ?? null : null);
    setReleasesOpen(false);
    setPicked(new Set());
    // A move left open (Back while its dialog was up) must not open on the next series with these names.
    setMoving(null);
    setGraphOpen(false);
    setConfirmRemove(false);
    setRenaming(null);
    setGraphPicked([]);
    setArmed(null);
  }, [id]);
  useEffect(() => { if (id !== null) void load(id); }, [id]);

  async function act(work: () => Promise<unknown>, done: string) {
    if (id === null) return;
    setBusy(true);
    try {
      await work();
      toast.success(done);
      await load(id);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  /** A collection changed by hand; its folders follow on disk (journaled), which the toast says. */
  async function regroup(work: () => Promise<MangaLayoutPlan>, done: string) {
    if (id === null) return;
    setRegrouping(true);
    try {
      const result = await work();
      const moved = result.folders.length;
      toast.success(done + (moved ? ` (${moved} folder${moved === 1 ? '' : 's'} moved)` : ''));
      setGraphPicked([]);
      setArmed(null);
      await load(id);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setRegrouping(false);
    }
  }

  async function removeSeries() {
    if (id === null) return;
    setConfirmRemove(false);
    setBusy(true);
    try {
      const result = await api.removeMangaSeries(id);
      toast.success(`${name} removed and blacklisted, deleted ${result.deleted_files} file${result.deleted_files === 1 ? '' : 's'}`);
      await load(id);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  function pick(names: string[], on: boolean) {
    setPicked((current) => {
      const next = new Set(current);
      for (const file of names) {
        if (on) next.add(file);
        else next.delete(file);
      }
      return next;
    });
  }

  const name = detail ? anilistName(detail) : '';
  const collection = detail?.collection ?? null;
  const graphNodes = useMemo(() => new Map((detail?.graph.nodes ?? []).map((node) => [node.anilist_id, node])), [detail]);
  const pickedNodes = graphPicked.map((pick) => graphNodes.get(pick)).filter((node): node is MangaGraphNode => Boolean(node));
  const blacklisted = detail?.policy?.mode === 'blacklisted';
  const byHand = detail?.policy?.mode === 'followed';
  const sizes = useMemo(() => new Map((detail?.files ?? []).map((file) => [file.name, file.size])), [detail]);
  // The ticked books still in the folder: the bar's count and what it moves.
  const ticked = useMemo(
    () => [...new Set((detail?.breakdown.rows ?? []).flatMap((run) => run.names))].filter((file) => picked.has(file)),
    [detail, picked],
  );
  useEscape(ticked.length > 0, () => setPicked(new Set()));
  const breakdown = detail?.breakdown;
  const noun = breakdown?.unit === 'volume' ? 'volumes' : 'chapters';
  const total = breakdown?.last ? breakdown.last - breakdown.first + 1 : 0;
  const state = holding(breakdown?.have ?? 0, total, detail?.files.length ?? 0, detail?.status === 'FINISHED', noun);
  return (
    <>
        {detail === null && failed !== null ? (
          <Empty>
            <EmptyTitle>This series could not be loaded</EmptyTitle>
            <EmptyDescription>{failed}</EmptyDescription>
            {id !== null && <Button variant='secondary' onClick={() => void load(id)}>Try again</Button>}
          </Empty>
        ) : detail === null ? (
          <div className='flex flex-col gap-4'>
            <Skeleton className='h-72 w-full' />
            <Skeleton className='h-96 w-full' />
          </div>
        ) : (
          <>
            <TitleHead
              art={detail.banner ? { id: '', kind: 'show', library: 'manga', name, year: detail.year ?? null, tmdb_id: null, anilist_ids: [], backdrop: detail.banner, logo: null, poster: detail.cover ?? null } : undefined}
              title={collection ? collection.name : name}
              poster={detail.cover}
              cover
              plot={plainText(detail.description)}
              facts={(
                <>
                  {collection && name !== collection.name && <span className='font-semibold text-foreground'>{name}</span>}
                  {!detail.banner && detail.year && <span>{detail.year}</span>}
                  <span>{formatLabel(detail.format)}</span>
                  {detail.status && <span className='first-letter:uppercase inline-block'>{detail.status.toLowerCase().replace(/_/g, ' ')}</span>}
                  {detail.authors.length > 0 && <span>{detail.authors.join(', ')}</span>}
                  <span className='text-muted-foreground'>{detail.genres.slice(0, 4).join(', ')}</span>
                  {(detail.size ?? 0) > 0 && <span>{formatSize(detail.size ?? 0)}</span>}
                  <StatusTag variant={state.variant} title={state.title}>{state.label}</StatusTag>
                  {blacklisted && <StatusTag variant='destructive'>Blacklisted</StatusTag>}
                </>
              )}
              actions={(
                <>
                  {(detail.waiting ?? 0) > 0 && <Button size='sm' onClick={() => navigate('/m/review')}>{detail.waiting} to review</Button>}
                  {blacklisted ? (
                    <Button size='sm' variant='secondary' disabled={busy} onClick={() => void act(() => api.restoreMangaSeries(detail.anilist_id), name + ' restored')}><RotateCcw data-icon='inline-start' /> Restore</Button>
                  ) : byHand ? (
                    <Button size='sm' variant='secondary' disabled={busy} onClick={() => void act(() => api.unfollowMangaSeries(detail.anilist_id), 'No longer following ' + name)}><StarOff data-icon='inline-start' /> Unfollow</Button>
                  ) : detail.why.length === 0 && (
                    <Button size='sm' variant='secondary' disabled={busy} onClick={() => void act(() => api.followMangaSeries(detail.anilist_id), 'Following ' + name)}><Star data-icon='inline-start' /> Follow</Button>
                  )}
                  {/* A finished series the library has whole is not looked for: no releases to see, unless some still wait. */}
                  {(state.label !== 'Complete' || (detail.waiting ?? 0) > 0) && (
                    <Button size='sm' variant='secondary' onClick={() => setReleasesOpen(true)}><Download data-icon='inline-start' /> Releases <span className='font-mono text-[12px] text-muted-foreground'>{detail.releases.length}</span></Button>
                  )}
                  <Button size='sm' variant='secondary' onClick={() => setGraphOpen(true)}><Network data-icon='inline-start' /> Relations</Button>
                  <Menu>
                    <MenuTrigger render={<Button size='icon-sm' variant='ghost' aria-label='More' title='More' className='bg-card/40' />}><MoreHorizontal /></MenuTrigger>
                    <MenuContent align='start'>
                      <MenuItem onClick={() => window.open(anilistMangaUrl(detail.anilist_id), '_blank', 'noreferrer')}><ExternalLink /> AniList</MenuItem>
                      {collection && <MenuItem onClick={() => setRenaming(collection.custom ?? collection.name)}><Pencil /> Rename the collection</MenuItem>}
                      {/* With books on disk it takes them too; asked first. */}
                      {!blacklisted && (detail.files.length > 0
                        ? <MenuItem className='text-destructive' disabled={busy} onClick={() => setConfirmRemove(true)}><Trash2 /> Delete and blacklist</MenuItem>
                        : <MenuItem className='text-destructive' disabled={busy} onClick={() => void act(() => api.blacklistMangaSeries(detail.anilist_id), name + ' blacklisted')}><Ban /> Blacklist</MenuItem>)}
                    </MenuContent>
                  </Menu>
                </>
              )}
            />
            {collection && (
              <ToggleGroup aria-label='Entry of the collection' className='flex-wrap [&>*]:flex-none' value={[String(detail.anilist_id)]} onValueChange={(values) => values[0] && onOpen(Number(values[0]))}>
                {collection.members.map((member) => (
                  <ToggleGroupItem
                    key={member.anilist_id}
                    value={String(member.anilist_id)}
                    className={cn(!member.on_disk && 'opacity-60')}
                    title={member.name + (member.year ? ' (' + member.year + ')' : '') + (member.on_disk ? '' : ': not in the library')}
                  >
                    {memberLabel(member.name, collection.name)}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            )}
            <Shelf breakdown={detail.breakdown} sizes={sizes} picked={picked} onPick={pick} />
            <Dialog open={releasesOpen} onOpenChange={setReleasesOpen}>
              <DialogContent size='lg' className='max-h-[90vh] max-w-4xl overflow-y-auto'>
                <DialogHeader>
                  <DialogTitle>Releases of {name}</DialogTitle>
                </DialogHeader>
                <DialogBody>
                {detail.releases.length === 0 ? (
                  <p className='py-6 text-center text-muted-foreground'>None found on nyaa yet.</p>
                ) : (
                  <Table variant='plain' size='sm'>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Release</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead className='text-right'>Size</TableHead>
                        <TableHead>Found</TableHead>
                        <TableHead className='text-right' />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.releases.map((release) => (
                        <TableRow key={release.info_hash}>
                          <TableCell className='max-w-xl'>
                            <TruncatedText text={release.title} className='line-clamp-2 break-words text-[13px]' />
                            {releaseSpan(release) && <span className='font-mono text-[12.5px] text-muted-foreground'>{releaseSpan(release)}</span>}
                            {release.status === 'done' && release.copied && <span className='block'><FiledNote release={release} /></span>}
                          </TableCell>
                          <TableCell><ReleaseStatus release={release} /></TableCell>
                          <TableCell className='whitespace-nowrap text-right font-mono text-[12.5px]'>{formatBytes(release.size_bytes)}</TableCell>
                          <TableCell className='whitespace-nowrap font-mono text-[12.5px] text-muted-foreground'>{ago(release.found_at)}</TableCell>
                          <TableCell>
                            <div className='flex justify-end gap-1'>
                              {release.status === 'review' && (
                                <>
                                  <Button size='sm' variant='secondary' disabled={busy} onClick={() => void act(() => api.downloadMangaRelease(release.info_hash), 'Downloading ' + release.title)}>
                                    <Download data-icon='inline-start' /> Download
                                  </Button>
                                  <Button size='icon-sm' variant='ghost' title='Discard: never offered again' aria-label={'Discard ' + release.title} disabled={busy} onClick={() => void act(() => api.discardMangaRelease(release.info_hash), 'Discarded')}>
                                    <Trash2 />
                                  </Button>
                                </>
                              )}
                              <Button
                                size='icon-sm'
                                variant='ghost'
                                className='text-muted-foreground'
                                nativeButton={false}
                                render={<a href={release.detail_url} target='_blank' rel='noreferrer' title='The release on nyaa' aria-label={release.title + ' on nyaa'} />}
                              >
                                <ExternalLink />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
                </DialogBody>
              </DialogContent>
            </Dialog>
            <SelectionBar count={ticked.length} noun='file' onClear={() => setPicked(new Set())}>
              <Button size='sm' variant='secondary' onClick={() => { setRenumbering(false); setMoving(ticked); }}><FolderInput data-icon='inline-start' /> Move to another series</Button>
              <Button size='sm' variant='secondary' onClick={() => { setRenumbering(true); setMoving(ticked); }}><ListOrdered data-icon='inline-start' /> Renumber</Button>
            </SelectionBar>
            {/* The graph is the dialog's whole body, edge to edge under the title, as the anime library's. */}
            <Dialog open={graphOpen} onOpenChange={(open) => { if (!open) { setGraphOpen(false); setGraphPicked([]); setArmed(null); } }}>
              <DialogContent className='h-[98dvh] max-h-none w-[98vw] max-w-none shrink-0 gap-0 p-0 sm:p-0'>
                <DialogHeader className='px-4 pb-3 pt-4 sm:px-5 sm:pt-5'>
                  <DialogTitle>{collection ? collection.name : name}</DialogTitle>
                </DialogHeader>
                <div className='relative min-h-0 flex-1 overflow-hidden border-t border-border'>
                  {graphOpen && (
                    <MangaGraph
                      graph={detail.graph}
                      selected={graphPicked}
                      onPick={(node, add) => {
                        setArmed(null);
                        setGraphPicked((current) => add
                          ? (current.includes(node.anilist_id) ? current.filter((other) => other !== node.anilist_id) : [...current, node.anilist_id])
                          : (current.length === 1 && current[0] === node.anilist_id ? [] : [node.anilist_id]));
                      }}
                      onOpen={(node) => window.open(anilistUrl(node.anilist_id), '_blank', 'noreferrer')}
                    />
                  )}
                  {/* What can be done with the picked entries, over the graph, as the anime library's. */}
                  {pickedNodes.length > 0 && (
                    <div className='absolute right-3 top-3 z-20 flex max-h-[calc(100%-24px)] w-72 flex-col gap-3 overflow-y-auto rounded-lg bg-popover p-3 text-[13px] shadow-[0_10px_40px_rgb(0_0_0/0.3)]'>
                      <ul className='flex flex-col gap-1.5'>
                        {pickedNodes.map((node) => (
                          <li key={node.anilist_id} className='min-w-0'>
                            <span className='block break-words text-foreground'>{node.title}</span>
                            <span className='block truncate font-mono text-[12px] text-muted-foreground'>
                              {[formatLabel(node.format), node.year, node.on_disk ? null : 'not in the library'].filter(Boolean).join(', ')}
                            </span>
                            {!node.in_collection && node.collection_name && <span className='block break-words text-[12px] text-brand'>In {node.collection_name}</span>}
                          </li>
                        ))}
                      </ul>
                      <CollectionActions
                        nodes={pickedNodes}
                        root={detail}
                        collection={collection}
                        armed={armed}
                        busy={regrouping}
                        onArm={setArmed}
                        onAct={regroup}
                      />
                      {pickedNodes.length === 1 && pickedNodes[0].anilist_id !== detail.anilist_id && (
                        <Button size='sm' variant='ghost' className='justify-start' onClick={() => { setGraphOpen(false); onOpen(pickedNodes[0].anilist_id); }}>
                          <PanelRightOpen data-icon='inline-start' /> Open this series
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </DialogContent>
            </Dialog>
            <Dialog open={renaming !== null} onOpenChange={(open) => { if (!open) setRenaming(null); }}>
              <DialogContent size='sm'>
                <DialogHeader>
                  <DialogTitle>Rename the collection</DialogTitle>
                  <DialogDescription>Its folder is renamed too. Empty: the name its entries share.</DialogDescription>
                </DialogHeader>
                <form
                  className='flex flex-col gap-4'
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!collection || renaming === null) return;
                    const next = renaming.trim();
                    setRenaming(null);
                    void regroup(() => api.renameMangaCollection(collection.id, next), next ? 'Renamed to ' + next : 'The shared name is back');
                  }}
                >
                  <Input autoFocus value={renaming ?? ''} onChange={(event) => setRenaming(event.target.value)} placeholder={collection?.name} />
                  <DialogFooter>
                    <Button type='button' variant='secondary' onClick={() => setRenaming(null)}>Cancel</Button>
                    <Button type='submit'>Rename</Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
            <Dialog open={confirmRemove} onOpenChange={(open) => { if (!open) setConfirmRemove(false); }}>
              <DialogContent size='sm'>
                <DialogHeader>
                  <DialogTitle>Remove {name}?</DialogTitle>
                  <DialogDescription>
                    {detail.files.length} book{detail.files.length === 1 ? '' : 's'}, {formatBytes(detail.files.reduce((sum, file) => sum + file.size, 0))}, deleted from disk for good.
                    The series is blacklisted and its downloads stop.
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button variant='secondary' onClick={() => setConfirmRemove(false)}>Cancel</Button>
                  <Button variant='destructive' onClick={() => void removeSeries()}>
                    <Trash2 data-icon='inline-start' /> Delete and blacklist
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <MoveMangaFiles
              from={{ id: detail.anilist_id, name }}
              files={moving}
              renumber={renumbering}
              onClose={() => setMoving(null)}
              onMoved={() => {
                // Only what moved leaves the ticked: another row ticked meanwhile stays.
                pick(moving ?? [], false);
                void load(detail.anilist_id);
                onChanged();
              }}
            />
          </>
        )}
    </>
  );
}

// -- The series, as posters or as a table ----------------------------------------------

/** A row of the lists: a series, or a collection standing in its first entry's place. */
type Row = MangaSeries & { collection?: { id: number; name: string; members: MangaSeries[] } };

/**
 * A list's series with each collection's (two or more of them in the list) in one row, as the
 * anime library's: its first entry's poster and place, the collection's name, every entry's books
 * counted. It opens on its first entry, the others a tab away.
 */
function grouped(items: MangaSeries[], collections: MangaCollection[]): Row[] {
  const owner = new Map<number, MangaCollection>();
  for (const collection of collections) for (const member of collection.members) owner.set(member, collection);
  const inList = new Map<number, MangaSeries[]>();
  for (const series of items) {
    const collection = owner.get(series.anilist_id);
    if (collection) inList.set(collection.id, [...(inList.get(collection.id) ?? []), series]);
  }
  const rows: Row[] = [];
  const placed = new Set<number>();
  for (const series of items) {
    const collection = owner.get(series.anilist_id);
    const members = collection ? inList.get(collection.id) ?? [] : [];
    if (!collection || members.length < 2) {
      rows.push(series);
      continue;
    }
    if (placed.has(collection.id)) continue;
    placed.add(collection.id);
    members.sort((a, b) => collection.members.indexOf(a.anilist_id) - collection.members.indexOf(b.anilist_id));
    const sum = (pick: (member: MangaSeries) => number) => members.reduce((total, member) => total + pick(member), 0);
    const first = members[0];
    rows.push({
      ...first,
      name: collection.name,
      english: collection.name,
      romaji: collection.name,
      owned: '',
      volumes: members.every((member) => member.volumes != null) ? sum((member) => member.volumes ?? 0) : null,
      owned_volumes: sum((member) => member.owned_volumes ?? 0),
      owned_chapters: sum((member) => member.owned_chapters ?? 0),
      last_volume: null,
      books: sum((member) => member.books ?? 0),
      size: sum((member) => member.size ?? 0),
      count: first.count && { unit: first.count.unit, have: sum((member) => member.count?.have ?? 0), total: sum((member) => member.count?.total ?? 0) },
      complete: members.every((member) => member.complete),
      waiting: sum((member) => member.waiting ?? 0),
      collection: { id: collection.id, name: collection.name, members },
    });
  }
  return rows;
}

/** "1986–2011": the years a collection's entries began in. */
function yearSpan(members: MangaSeries[]) {
  const years = members.map((member) => member.year).filter((year): year is number => Boolean(year));
  if (!years.length) return '';
  const [first, last] = [Math.min(...years), Math.max(...years)];
  return first === last ? String(first) : first + '–' + last;
}

/** Whether a row is the open series: a collection's row when it is any of its entries. */
function isOpen(row: Row, current: number | null) {
  return current !== null && (row.anilist_id === current || Boolean(row.collection?.members.some((member) => member.anilist_id === current)));
}

function SeriesGrid({ items, onOpen, current }: { items: Row[]; current: number | null; onOpen: (id: number) => void }) {
  return (
    <PosterGrid>
      {items.map((series) => (
        <PosterCard
          key={series.anilist_id}
          cover={series.cover}
          title={anilistName(series)}
          onOpen={() => onOpen(series.anilist_id)}
          current={series.anilist_id === current}
          year={series.collection ? undefined : series.year}
          topLeft={series.kind === 'novel' ? <StatusTag variant='outline' className={CORNER_TAG}>Light novel</StatusTag> : null}
          topRight={(series.waiting ?? 0) > 0 ? <StatusTag variant='warning' className={CORNER_TAG}>{series.waiting} to review</StatusTag> : null}
          bottomLeft={series.collection ? <StatusTag variant='outline' className={CORNER_TAG}>{series.collection.members.length} entries</StatusTag> : null}
        >
          <span className='flex justify-between gap-2 text-muted-foreground'>
            <span className='truncate'>{series.collection ? `${series.owned_volumes} vols` : series.owned?.replace(' · ', ', ') || (series.volumes ? series.volumes + ' vols' : formatLabel(series.format))}</span>
            {(series.size ?? 0) > 0 && <span className='shrink-0'>{shortSize(series.size ?? 0)}</span>}
          </span>
        </PosterCard>
      ))}
    </PosterGrid>
  );
}

function SeriesTable({ items, sort, onSort, onOpen, split = false, current = null }: { items: Row[]; sort: SortState<SortKey> | null; onSort: (key: SortKey) => void; onOpen: (id: number) => void; split?: boolean; current?: number | null }) {
  return (
    // In its own container, as the anime library's; the header stays put as it scrolls. Plain,
    // across the page's whole width: through its gutter, the cells' padding lining up with it.
    <Table variant='plain' size='sm' containerProps={{ className: split ? 'page-ground @container h-full overflow-auto' : 'page-ground @container min-h-0 flex-1 overflow-auto', 'data-keep-scroll': 'rows' } as object}>
      <TableHeader className='sticky top-0 z-10 bg-card'>
        <TableRow>
          <SortHeader label='Series' column='title' sort={sort} onSort={onSort} className='w-full' />
          <SortHeader label='Volumes' column='volumes' sort={sort} onSort={onSort} />
          <SortHeader label='Chapters' column='chapters' sort={sort} onSort={onSort} className={COLUMN_CHAPTERS} />
          <SortHeader label='Size' column='size' sort={sort} onSort={onSort} align='right' className={COLUMN_SIZE} />
          <SortHeader label='State' column='state' sort={sort} onSort={onSort} className={COLUMN_STATE} />
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((series) => {
          const name = anilistName(series);
          const state = seriesHolding(series);
          return (
            <TableRow
              key={series.anilist_id}
              tabIndex={0}
              onClick={() => onOpen(series.anilist_id)}
              aria-current={split && isOpen(series, current) ? 'true' : undefined}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(series.anilist_id); } }}
              className='data-row cursor-pointer aria-current:bg-lifted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-control-focus'
            >
              <TableCell className='max-w-0'>
                <div className='flex items-center gap-2.5'>
                  <AnimePoster url={series.cover} title={name} className='w-7 shrink-0 rounded-[4px]' />
                  <span className='truncate font-semibold text-foreground' title={name}>{name}</span>
                  <span className='shrink-0 font-mono text-[12px] text-muted-foreground'>{series.collection ? `${series.collection.members.length} entries, ${yearSpan(series.collection.members)}` : series.year}</span>
                </div>
              </TableCell>
              <TableCell>
                <CountMeter have={series.owned_volumes ?? 0} total={series.volumes ?? Math.max(series.owned_volumes ?? 0, series.last_volume ?? 0)} noun='volumes' />
              </TableCell>
              <TableCell className={COLUMN_CHAPTERS}>
                {series.count?.unit === 'chapter'
                  ? <CountMeter have={series.count.have} total={series.count.total} noun='chapters' />
                  : <span className='font-mono text-[12px] text-muted-foreground'>–</span>}
              </TableCell>
              <TableCell numeric className={cn(COLUMN_SIZE, 'whitespace-nowrap')}>{formatSize(series.size ?? 0)}</TableCell>
              <TableCell className={COLUMN_STATE}>
                <div className='flex flex-wrap items-center gap-1.5 @5xl:flex-nowrap @5xl:whitespace-nowrap'>
                  <StatusTag variant={state.variant} title={state.title}>{state.label}</StatusTag>
                  {(series.waiting ?? 0) > 0 && <StatusTag variant='warning'>{series.waiting} to review</StatusTag>}
                  {series.kind === 'novel' && <StatusTag variant='muted'>Light novel</StatusTag>}
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export default function MangaLibrary() {
  const [data, setData] = useState<Library | null>(() => recall<Library>(pagePaths.mangaLibrary) ?? null);
  const [tab, setTab] = useKept<Tab>('manga.library.tab', 'library');
  const { view, setView, split } = useLibraryView('manga');
  // The split view holds the Library and Followed lists; from another tab a series opens as its page.
  const splitHere = split && (tab === 'library' || tab === 'followed');
  // The open series lives in the address (?series=<id>): see useLibraryAddress.
  const address = useLibraryAddress(['series'], { split: splitHere });
  const [sort, setSort] = useKept<SortState<SortKey> | null>('manga.library.sort', null);
  const [query, setQuery] = useKept('manga.library.query', '');
  const [matchFolder, setMatchFolder] = useState<MangaFolder | null>(null);
  // What laying the manga out by collection would move (nothing moves until asked), and its dialog.
  const [layout, setLayout] = useState<MangaLayoutPlan | null>(null);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [laying, setLaying] = useState(false);
  const selected = address.current ? Number(address.current.key) : null;

  async function load() {
    try {
      setData(await api.mangaLibrary());
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  // What laying out would move: on opening and after a change, not with every refresh (it reads every
  // folder). Not there before the server knows it: no banner then.
  function loadLayout() {
    api.mangaLayout().then(setLayout, () => setLayout(null));
  }

  async function refresh() {
    loadLayout();
    await load();
  }

  async function layOut() {
    setLaying(true);
    try {
      const result = await api.applyMangaLayout();
      toast.success(`Laid out: ${result.folders.length} folder${result.folders.length === 1 ? '' : 's'} moved, ${result.files.length} book${result.files.length === 1 ? '' : 's'} renamed`);
      setLayoutOpen(false);
      await refresh();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLaying(false);
    }
  }
  const pending = layout ? layout.folders.length + layout.files.length : 0;
  const gathering = layout?.collections.filter((collection) => collection.folder) ?? [];

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(timer);
  }, []);


  function open(id: number) {
    if (id !== selected) address.open('series', String(id));
  }
  const close = address.close;

  // The list follows the typing a moment behind, so the search field never waits for it.
  const needle = useDeferredValue(query.trim().toLocaleLowerCase());
  const shown = useMemo(() => {
    const pick = (items: MangaSeries[]): Row[] => {
      const kept = grouped(items.filter((series) =>
        !needle || [series.name, series.romaji, series.english, series.folder].some((text) => (text ?? '').toLocaleLowerCase().includes(needle))), data?.collections ?? []);
      if (!sort) return kept;
      const key = SORTERS[sort.key];
      return [...kept].sort((a, b) => {
        const left = key(a);
        const right = key(b);
        const order = typeof left === 'string' ? left.localeCompare(String(right)) : left - (right as number);
        return sort.dir === 'asc' ? order : -order;
      });
    };
    return { series: pick(data?.series ?? []), followed: pick(data?.followed ?? []) };
  }, [data, needle, sort]);
  const active = data?.downloads.filter((release) => ['queued', 'downloading', 'publishing', 'failed'].includes(release.status)).length ?? 0;
  const totals = useMemo(() => ({
    volumes: (data?.series ?? []).reduce((sum, series) => sum + (series.owned_volumes ?? 0), 0),
    chapters: (data?.series ?? []).reduce((sum, series) => sum + (series.owned_chapters ?? 0), 0),
    size: (data?.series ?? []).reduce((sum, series) => sum + (series.size ?? 0), 0),
  }), [data]);

  const onSort = (key: SortKey) => setSort((current) => nextSort(current ?? { key: 'title', dir: 'asc' }, key, FIRST_DIRECTION));
  const listing = (items: Row[]) => {
    const list = view === 'grid'
      ? <SeriesGrid current={selected} items={items} onOpen={open} />
      : <SeriesTable items={items} sort={sort} onSort={onSort} onOpen={open} split={split} current={selected} />;
    if (!split) return list;
    return (
      <LibrarySplit list={list} open={selected !== null} of={selected === null ? null : String(selected)} onClose={close}>
        {selected !== null && <SeriesView id={selected} onOpen={open} onChanged={() => void refresh()} />}
      </LibrarySplit>
    );
  };

  // Every dialog, whichever way the page is laid out.
  const dialogs = (
    <>
    <Dialog open={layoutOpen} onOpenChange={(open) => { if (!open && !laying) setLayoutOpen(false); }}>
      <DialogContent size='xl'>
        <DialogHeader>
          <DialogTitle>Folders by collection</DialogTitle>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-4 text-[13px]'>
          {layout && layout.folders.length > 0 && (
            <div className='flex flex-col gap-1'>
              <p className='font-semibold text-foreground'>{layout.folders.length} folder{layout.folders.length === 1 ? '' : 's'} move</p>
              {layout.folders.map((move) => (
                <p key={move.anilist_id} className='font-mono text-[12.5px] text-muted-foreground'>{move.from} <span className='text-foreground'>→</span> {move.to}</p>
              ))}
            </div>
          )}
          {layout && layout.files.length > 0 && (
            <div className='flex flex-col gap-1'>
              <p className='font-semibold text-foreground'>{layout.files.length} book{layout.files.length === 1 ? '' : 's'} renamed</p>
              {layout.files.map((rename) => (
                <p key={rename.folder + '/' + rename.from} className='font-mono text-[12.5px] text-muted-foreground'>{rename.folder}: {rename.from} <span className='text-foreground'>→</span> {rename.to}</p>
              ))}
            </div>
          )}
          {layout && layout.skipped.length > 0 && (
            <div className='flex flex-col gap-1'>
              <p className='font-semibold text-foreground'>{layout.skipped.length} left as they are</p>
              {layout.skipped.map((skip) => (
                <p key={skip.from + skip.to} className='font-mono text-[12.5px] text-muted-foreground'>{skip.from} → {skip.to}: {skip.why}</p>
              ))}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' disabled={laying} onClick={() => setLayoutOpen(false)}>Cancel</Button>
          <Button disabled={laying || pending === 0} onClick={() => void layOut()}>
            <FolderTree data-icon='inline-start' /> {laying ? 'Laying out…' : 'Lay out'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <MangaPickDialog
      query={matchFolder ? matchFolder.title : null}
      kind={matchFolder?.kind ?? null}
      title={matchFolder ? 'Which series is “' + matchFolder.folder + '”?' : ''}
      action='Match'
      onClose={() => setMatchFolder(null)}
      onPick={async (entry: MangaEntry) => {
        const folder = matchFolder;
        if (!folder) return;
        setMatchFolder(null);
        void inBackground(api.matchMangaFolder(folder.kind, folder.folder, entry.anilist_id), {
          loading: 'Matching ' + folder.folder + '…',
          success: folder.folder + ' is ' + anilistName(entry),
        }).then(() => load(), () => undefined);
      }}
    />
    </>
  );

  // A series opened outside the split view is a page of its own.
  if (selected !== null && !splitHere) {
    return (
      <TitlePage onBack={close}>
        <SeriesView id={selected} onOpen={open} onChanged={() => void refresh()} />
        {dialogs}
      </TitlePage>
    );
  }

  const lists: Array<[Tab, string, number]> = [
    ['library', 'Library', data?.series.length ?? 0],
    ['followed', 'Followed', data?.followed.length ?? 0],
    ['downloads', 'Downloads', active],
    ...((data?.unmatched.length ?? 0) > 0 ? [['match', 'To match', data!.unmatched.length] as [Tab, string, number]] : []),
  ];
  const nothing = (text: string) => (
    <Empty>
      <EmptyMark />
      <EmptyTitle>{text}</EmptyTitle>
    </Empty>
  );
  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <LibraryHeader
        lead={(
          <ToggleGroup aria-label='List' value={[tab]} onValueChange={(values) => values[0] && setTab(values[0] as Tab)}>
            {lists.map(([value, label, count]) => (
              <ToggleGroupItem key={value} value={value}>{label} <span className={cn('font-mono text-[11.5px]', value === 'match' ? 'text-warning' : 'text-muted-foreground')}>{count}</span></ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        search={{ value: query, onChange: setQuery, placeholder: 'Series', label: 'Filter series' }}
        order={(tab === 'library' || tab === 'followed') && <PosterOrder sort={sort} onSort={onSort} options={[['title', 'Title'], ['volumes', 'Volumes'], ['chapters', 'Chapters'], ['size', 'Size'], ['state', 'State']]} />}
        view={view}
        onView={setView}
        // Nothing moves on its own: the collections' folders wait for a word.
        actions={pending > 0 && (
          <Button size='sm' variant='ghost' className='text-warning' onClick={() => setLayoutOpen(true)} title={gathering.map((collection) => collection.name).join(', ') || undefined}>
            <FolderTree data-icon='inline-start' /> {pending} to lay out
          </Button>
        )}
      />
      {data === null ? <Skeleton className='h-96 w-full' /> : tab === 'library' ? (
        data.series.length === 0 ? nothing('No series yet') : (
          <>
            {listing(shown.series)}
            <LibraryFooter>
              <FooterStat value={shown.series.length}>series{shown.series.length !== data.series.length ? ` of ${data.series.length}` : ''}</FooterStat>
              <FooterStat value={totals.volumes.toLocaleString('en')}>volumes</FooterStat>
              <FooterStat value={totals.chapters.toLocaleString('en')}>chapter files</FooterStat>
              <FooterStat value={formatSize(totals.size)}>stored</FooterStat>
            </LibraryFooter>
          </>
        )
      ) : tab === 'followed' ? (
        data.followed.length === 0 ? nothing('Nothing followed beyond the library') : listing(shown.followed)
      ) : tab === 'downloads' ? (
        data.downloads.length === 0 ? nothing('No downloads') : (
          <Table variant='plain' size='sm'>
            <TableHeader>
              <TableRow>
                <TableHead>Series</TableHead>
                <TableHead className='max-md:hidden'>Release</TableHead>
                <TableHead>State</TableHead>
                <TableHead numeric className='max-sm:hidden'>Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.downloads.map((release) => (
                <TableRow key={release.info_hash} className='data-row cursor-pointer' onClick={() => release.anilist_id && open(release.anilist_id)}>
                  <TableCell className='w-[38%] max-w-0'><span className='block truncate font-semibold' title={release.name || release.title}>{release.name || release.title}</span></TableCell>
                  <TableCell className='w-[42%] max-w-0 max-md:hidden'><span className='block truncate font-mono text-[12.5px] text-foreground-soft' title={release.title}>{release.title}</span></TableCell>
                  <TableCell>
                    <span className='flex items-center gap-2 whitespace-nowrap'>
                      <ReleaseStatus release={release} />
                      {release.status === 'downloading' && release.progress != null && <><Progress className='w-24' value={Math.round(release.progress * 100)} /><span className='font-mono text-[12.5px]'>{Math.round(release.progress * 100)}%</span></>}
                      {release.status === 'done' && release.copied && <FiledNote release={release} />}
                      {release.status === 'failed' && (
                        <Button
                          size='sm'
                          variant='secondary'
                          onClick={(event) => {
                            event.stopPropagation();
                            void api.downloadMangaRelease(release.info_hash)
                              .then(() => { toast.success('Trying ' + release.title + ' again'); void load(); })
                              .catch((error: any) => toast.error(error.message));
                          }}
                        >
                          <RotateCcw data-icon='inline-start' /> Try again
                        </Button>
                      )}
                    </span>
                    {release.status === 'failed' && release.error && <span className='block max-w-96 truncate text-[12.5px] text-destructive' title={release.error}>{release.error}</span>}
                  </TableCell>
                  <TableCell numeric className='whitespace-nowrap max-sm:hidden'>{formatBytes(release.size_bytes)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
      ) : (
        <ul className='bleed border-t border-border'>
          {data.unmatched.map((folder) => (
            <li key={folder.kind + '/' + folder.folder} className='flex min-h-9 items-center gap-3 border-b border-border text-[13px]'>
              <span className='min-w-0 truncate font-mono'>{folder.folder}</span>
              {folder.kind === 'novel' && <StatusTag variant='muted'>Light novel</StatusTag>}
              <Button size='sm' variant='secondary' className='ml-auto' onClick={() => setMatchFolder(folder)}><Link2 data-icon='inline-start' /> Match</Button>
            </li>
          ))}
        </ul>
      )}
      {dialogs}
    </div>
  );
}

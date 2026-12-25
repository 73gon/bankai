import { Fragment, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { usePolled } from '@/lib/polling';
import { ChevronRight, ExternalLink, Image, Link2, Magnet, MoreHorizontal, Search, Trash2, Undo2 } from 'lucide-react';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@zonsh/ui';
import { inBackground, toast } from '@/lib/toast';
import { api, pagePaths, recall, type AnimeLibraryEpisode, type DiscoverItem, type FollowOverview, type MasMovie, type MasShow } from '@/lib/api';
import { StatusTag } from '@/components/status-tag';
import { Button } from '@zonsh/ui';
import { cn } from '@zonsh/ui';
import { SortHeader, nextSort, type SortState } from '@/components/sort-header';
import { SegmentMeter, rampParts } from '@/components/segment-meter';
import { EpisodeBar, airedCount, airedStrip, describeStrip, type StripTier } from '@/components/episode-bar';
import { CORNER_TAG, FooterStat, LibraryBody, LibraryFooter, LibraryHeader, PosterCard, TitlePage, formatSize, shortSize, useLibraryAddress, useLibraryView } from '@/components/library/library-page';
import { Empty, EmptyTitle } from '@zonsh/ui';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@zonsh/ui';
import { ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { FollowPanel, FollowedShowView } from '@/components/EnglishTorrent';
import { ArtworkDialog, type MasArtworkTarget } from '@/components/ArtworkDialog';
import { TextArtTag, missingTextArt } from '@/components/library/text-art';
import { Attention } from '@/components/library/attention';
import { FileTracks } from '@/components/library/file-tracks';
import { SelectionBar } from '@/components/selection-bar';
import { TitleHead } from '@/components/title-head';
import { useTitleArt } from '@/lib/title-art';
import { useEscape } from '@/lib/use-escape';
import { MagnetReplaceDialog } from '@/components/MagnetReplaceDialog';
import { Checkbox } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@zonsh/ui';


type Row = MasMovie | MasShow;

function isShow(row: Row): row is MasShow {
  return 'downloaded_count' in row;
}

const COMPLETION: Record<string, { label: string; className: string }> = {
  complete: { label: 'Complete', className: 'bg-success' },
  upcoming: { label: 'Airing', className: 'bg-transfer' },
  partial: { label: 'Partial', className: 'bg-warning' },
  empty: { label: 'Empty', className: 'bg-destructive' },
  unknown: { label: 'Unknown', className: 'bg-muted-foreground' },
};

/** A followed show with nothing on disk yet: a card of its own, filled from the follow list. */
function followCard(row: FollowOverview): MasShow {
  const held = row.counts.german + row.counts.english;
  return {
    key: 'follow:' + row.tmdb_id,
    folders: [],
    title: row.title,
    tmdb_id: row.tmdb_id,
    year: row.year,
    poster_url: row.poster_url,
    episode_count: held,
    season_count: 0,
    size: 0,
    roots: [],
    downloaded_count: held,
    total_count: row.episodes - row.counts.upcoming,
    completion_state: held ? 'partial' : 'empty',
    finished: false,
    metadata_available: true,
    episodes: [],
    german_count: row.counts.german,
    english_count: row.counts.english,
  };
}

// What each letter of a show's strip is on the bar: the language of its episodes.
const LANGUAGE_TIERS: Record<string, StripTier> = {
  g: { label: 'German dub', className: 'bg-transfer' },
  e: { label: 'English', className: 'bg-info' },
  n: { label: 'English without English subtitles', className: 'bg-warning' },
  u: { label: 'tracks not read yet', className: 'bg-muted-foreground/50' },
};

/** Episodes and their languages as one bar, as the anime library has it: where in
 *  the show the library has episodes, each stretch coloured by what can be heard and
 *  read (purple German dub, blue English, yellow English without English subtitles).
 *  The number is the episodes on disk. */
function ShowEpisodes({ show, className }: { show: MasShow; className?: string }) {
  const count = (
    <span className='font-mono text-[12px] text-muted-foreground'>{show.downloaded_count}/{show.total_count}</span>
  );
  if (!show.strip?.length) {
    // A followed show with nothing on disk yet, or an answer from before the strip: the plain ratio.
    const total = show.total_count || show.downloaded_count || 1;
    return (
      <div className='flex items-center gap-2'>
        <SegmentMeter className={cn('w-[110px]', className)} total={total} title={`${show.downloaded_count} of ${show.total_count} episodes`} parts={rampParts(show.downloaded_count, total)} />
        {count}
      </div>
    );
  }
  // What has not aired yet (TBA) is not on the bar, nor in its count.
  const aired = airedStrip(show.strip);
  const total = airedCount(show.strip);
  const label = [
    `${show.downloaded_count} of ${total} aired episodes`,
    ...aired.map((season) => `${season.label}: ${describeStrip(season.states, LANGUAGE_TIERS)}`),
  ].join('\n');
  return (
    <div className='flex items-center gap-2'>
      <EpisodeBar strip={show.strip} tiers={LANGUAGE_TIERS} className={className} label={label} />
      <span className='font-mono text-[12px] text-muted-foreground'>{show.downloaded_count}/{total}</span>
    </div>
  );
}

/** A film's (or an episode's) audio: German dub, English only, or not read yet. */
/** German or English, as the followed shows' episodes say it: the same badge everywhere. */
/** ``short``: DE / EN, on a poster card, where the word ran into the size. */
function Dub({ german, short = false }: { german: boolean | null | undefined; short?: boolean }) {
  if (german == null) return <span className='text-muted-foreground' title='Its tracks are not read yet'>–</span>;
  // Nearly everything is German: on a card and in a list of episodes only what is not stands out.
  if (german && short) return <span className='font-mono text-[12px] text-muted-foreground' title='Carries a German dub'>DE</span>;
  return (
    <StatusTag variant={german ? 'success' : 'info'} title={german ? 'Carries a German dub' : 'No German audio'}>
      {short ? (german ? 'DE' : 'EN') : german ? 'German' : 'English'}
    </StatusTag>
  );
}

function Quality({ value }: { value: string | null | undefined }) {
  return <span className='font-mono text-[12.5px] text-muted-foreground'>{value ?? '–'}</span>;
}

/**
 * Pick the TMDB title a folder is. Needed where the folder name alone is not enough:
 * TMDB has two "Avatar: The Last Airbender" (2005, 2024) and the folder gives no year.
 */
function MatchDialog({ row, onClose, onMatched }: { row: Row | null; onClose: () => void; onMatched: () => void }) {
  const kind = row && isShow(row) ? 'show' : 'movie';
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<DiscoverItem[] | null>(null);

  useEffect(() => {
    if (!row) return;
    // The folder's name without a trailing year: the year narrows nothing TMDB's search would not.
    const start = row.folders[0]?.replace(/\s*\(\d{4}\)\s*$/, '') ?? row.title;
    setQuery(start);
    void search(start);
  }, [row?.key]);

  async function search(text: string) {
    if (!text.trim()) return;
    setResults(null);
    try {
      setResults((await api.discoverSearch(text.trim(), kind, 'title', 0, 20)).items.filter((item) => item.tmdb_id));
    } catch (error: any) {
      toast.error(error.message);
      setResults([]);
    }
  }

  async function choose(item: DiscoverItem | null) {
    if (!row) return;
    // The dialog closes at once; a toast follows the match.
    onClose();
    void inBackground(api.masLibraryMatch({
      kind, key: row.key, tmdb_id: item?.tmdb_id ?? null,
      name: item?.name, year: item?.year ?? null, poster_url: item?.poster_url ?? null,
    }), {
      loading: 'Matching ' + (row.folders[0] ?? row.title) + '…',
      success: item ? `${row.folders[0] ?? row.title} is ${item.name}${item.year ? ' (' + item.year + ')' : ''}` : 'Back to the automatic match',
    }).then((result) => {
      // The folder and files take the title's name, as a download of it would get.
      const renamed = result.renamed;
      if (renamed && renamed.moved > 0) {
        toast.success(`Renamed on disk: ${renamed.folders.join(', ')} (${renamed.files} file${renamed.files === 1 ? '' : 's'})`, {
          description: [...renamed.skipped, ...renamed.left].slice(0, 3).join(' · ') || undefined,
          action: {
            label: 'Undo',
            onClick: () => void inBackground(api.masLibraryRenameUndo(), {
              loading: 'Putting the names back…',
              success: (back) => `${back.undone} rename${back.undone === 1 ? '' : 's'} put back`,
            }).then(onMatched, () => undefined),
          },
        });
      } else if (renamed && (renamed.skipped.length || renamed.left.length)) {
        toast.warning('Not renamed on disk', { description: [...renamed.skipped, ...renamed.left].slice(0, 3).join(' · ') });
      }
      onMatched();
    }, () => undefined);
  }

  return (
    <Dialog open={row !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='lg' className='max-h-[90vh] max-w-3xl overflow-y-auto'>
        <DialogHeader><DialogTitle>Match {row?.folders[0] ?? row?.title}</DialogTitle></DialogHeader>
        <DialogBody className='flex flex-col gap-3'>
          <form className='flex gap-2' onSubmit={(event) => { event.preventDefault(); void search(query); }}>
            <InputGroup className='flex-1'>
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder='Title' />
            </InputGroup>
            <Button type='submit' variant='secondary'>Search</Button>
          </form>
          {results === null ? (
            <div className='flex min-h-32 items-center justify-center'><Spinner /></div>
          ) : results.length === 0 ? (
            <p className='py-6 text-center text-muted-foreground'>Nothing by that name.</p>
          ) : (
            <ul className='grid grid-cols-3 gap-x-2.5 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))]'>
              {results.map((item) => {
                const current = row?.tmdb_id === item.tmdb_id;
                return (
                  <li key={item.tmdb_id}>
                    <button
                      type='button'
                      onClick={() => void choose(item)}
                      className={cn(
                        'group flex w-full cursor-pointer flex-col text-left focus-ring',
                        current && 'outline-2 outline-offset-2 outline-brand',
                      )}
                    >
                      <AnimePoster url={item.poster_url} title={item.name} className='w-full rounded-[2px]' />
                      <span className='mt-1.5 text-[13px] font-[600] leading-tight group-hover:text-brand'>{item.name}</span>
                      <span className='font-mono text-[12px] text-muted-foreground'>{item.year ?? '–'}{current && <span className='ml-2 text-brand'>now</span>}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {row?.matched_by_hand && (
            <div>
              <Button variant='ghost' size='sm' onClick={() => void choose(null)}>
                <Undo2 data-icon='inline-start' /> Back to the automatic match
              </Button>
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Whether following a show would fetch anything, and what to call it. Following downloads
 * every aired episode missing and each new one as it airs; a finished show the library
 * holds whole has nothing left to get, so it gets no button.
 */
function followHint(show: MasShow): { label: string; title: string } | null {
  const missing = show.total_count - show.downloaded_count;
  if (missing > 0) {
    return { label: `Follow, get ${missing} missing`, title: 'Download the missing episodes from torrents, and each new one as it airs' };
  }
  if (!show.finished) {
    return { label: 'Follow', title: 'The library has every episode so far; new ones are downloaded from torrents as they air' };
  }
  return null;
}

/** What the library holds more than once of a title: "2 copies", "3 episodes twice". */
function copiesText(row: Row): string | null {
  if (isShow(row)) return row.twice ? `${row.twice} episode${row.twice === 1 ? '' : 's'} twice` : null;
  return (row.copies ?? 1) > 1 ? `${row.copies} copies` : null;
}

function LowTag({ row }: { row: Row }) {
  if (isShow(row) || !row.low_quality) return null;
  return <StatusTag variant='muted' title={row.bitrate ? `About ${row.bitrate} Mbit/s (as H.264): little for a ${row.quality ?? ''} film` : 'Below 1080p'}>Low quality</StatusTag>;
}

/** A better release waits in the review: a click opens it there. */
function BetterTag({ row, better }: { row: Row; better?: { releases: number; title: string } }) {
  if (!better) return null;
  return (
    <Link to={`/mas/review?q=${encodeURIComponent(row.title)}`} onClick={(event) => event.stopPropagation()} title={`Better release in the review: ${better.title}`} className='rounded-sm focus-ring'>
      <StatusTag variant='success'>Better one found</StatusTag>
    </Link>
  );
}

function TitleCard({ row, onOpen, following }: { row: Row; onOpen: () => void; following?: boolean }) {
  const show = isShow(row) ? row : null;
  const tone = show ? COMPLETION[show.completion_state] ?? COMPLETION.unknown : null;
  return (
    <PosterCard
      cover={row.poster_url}
      title={row.title}
      year={row.year}
      onOpen={onOpen}
      rule={tone}
      topLeft={following
        ? <StatusTag variant='torrent' className={CORNER_TAG}>Following</StatusTag>
        : !row.tmdb_id ? <StatusTag variant='muted' className={CORNER_TAG}>Not matched</StatusTag>
        : <TextArtTag art={row.artwork_text} className={CORNER_TAG} />}
      // More than one file of the film, or of an episode (a followed show keeps German and English apart).
      topRight={copiesText(row) && !following ? <StatusTag variant='warning' className={CORNER_TAG}>{copiesText(row)}</StatusTag> : null}
    >
      <div className='flex w-full items-center justify-between gap-2'>
        {show ? (
          <ShowEpisodes show={show} className='w-14' />
        ) : (
          <div className='flex min-w-0 items-center gap-2'>
            <Quality value={(row as MasMovie).quality} />
            <Dub german={(row as MasMovie).german} short />
          </div>
        )}
        <span className='shrink-0 whitespace-nowrap font-mono text-[12px] text-muted-foreground'>{shortSize(row.size)}</span>
      </div>
    </PosterCard>
  );
}

type MovieSort = 'title' | 'year' | 'quality' | 'german' | 'size';
type ShowSort = 'title' | 'seasons' | 'episodes' | 'size' | 'state';
const MOVIE_FIRST: Record<MovieSort, 'asc' | 'desc'> = { title: 'asc', year: 'desc', quality: 'desc', german: 'desc', size: 'desc' };
const SHOW_FIRST: Record<ShowSort, 'asc' | 'desc'> = { title: 'asc', seasons: 'desc', episodes: 'desc', size: 'desc', state: 'asc' };
const QUALITY_ORDER: Record<string, number> = { SD: 1, '720p': 2, '1080p': 3, '2160p': 4 };
const STATE_ORDER: Record<string, number> = { complete: 0, upcoming: 1, partial: 2, empty: 3, unknown: 4 };

function sorted<T extends Row>(rows: T[], sort: SortState<string> | null, value: (row: T, key: string) => number | string): T[] {
  if (!sort) return rows;
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a, sort.key);
    const y = value(b, sort.key);
    const order = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y);
    return order * sign || a.title.localeCompare(b.title);
  });
}

function movieValue(row: MasMovie, key: string): number | string {
  if (key === 'year') return row.year ?? 0;
  if (key === 'quality') return QUALITY_ORDER[row.quality ?? ''] ?? 0;
  if (key === 'german') return row.german == null ? -1 : Number(row.german);
  if (key === 'size') return row.size;
  return row.title;
}

function showValue(row: MasShow, key: string): number | string {
  if (key === 'seasons') return row.season_count;
  if (key === 'episodes') return row.downloaded_count;
  if (key === 'size') return row.size;
  if (key === 'state') return STATE_ORDER[row.completion_state] ?? 9;
  return row.title;
}

// The title cell of a fitting table: the columns that step out flow in after it, so the
// poster and the name sit together as one inline piece that wraps only at the last width.
// At module scope: a component defined in the page is a new type on every render, and the
// fitting table measures every row again whenever its cells are remounted. The cells that move
// in sit on its middle (align-middle), beside the name rather than level with the poster's top.
function TitleCell({ row }: { row: Row }) {
  return (
    <TableCell>
      <span className='inline-flex max-w-full items-center gap-2.5 align-middle'>
        <AnimePoster url={row.poster_url} title={row.title} className='w-7 shrink-0 rounded-[1px]' />
        <span className='min-w-0 truncate font-[600] text-foreground'>{row.title}</span>
        {row.year ? <span className='shrink-0 font-mono text-[12px] text-muted-foreground'>{row.year}</span> : null}
      </span>
    </TableCell>
  );
}

export default function MasLibrary() {
  // Started from the last answer this browser saw, refreshed straight after.
  const [movies, setMovies] = useState<MasMovie[]>(() => recall<{ movies: MasMovie[] }>(pagePaths.masLibrary)?.movies ?? []);
  const [shows, setShows] = useState<MasShow[]>(() => recall<{ shows: MasShow[] }>(pagePaths.masLibrary)?.shows ?? []);
  // Only a spinner with nothing to show: otherwise the held answer stays up while it refreshes.
  const [loading, setLoading] = useState(() => recall(pagePaths.masLibrary) === undefined);
  // This visit's own answer is in (the held one may be older than a title opened from it).
  const [fresh, setFresh] = useState(false);
  const [query, setQuery] = useState('');
  const { view, setView, wide, split } = useLibraryView('mas');
  const [follows, setFollows] = useState<FollowOverview[]>([]);
  // Until the follow list is in, a followed show would flash Match and Follow buttons it does not have.
  const [followsLoaded, setFollowsLoaded] = useState(false);
  const [following, setFollowing] = useState<number | null>(null);
  const [matching, setMatching] = useState<Row | null>(null);
  const [artwork, setArtwork] = useState<(MasArtworkTarget & { title: string }) | null>(null);
  // The title's button row: a followed show's own buttons are drawn into it.
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  // Files ticked in the open title (Replace with magnet link), for the card they belong to.
  const [picked, setPicked] = useState<{ key: string; paths: string[] }>({ key: '', paths: [] });
  const [magnetOpen, setMagnetOpen] = useState(false);
  // The open title, asked about before it is deleted from disk.
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Only the titles to sort out: not matched to TMDB, or stored twice.
  const [only, setOnly] = useState<'unmatched' | 'duplicates' | 'text-art' | 'low' | 'better' | null>(null);
  // Titles the review has a better release of (web/mas_owned.py).
  const [better] = usePolled(() => api.masUpgrades(), 300_000);
  const betterOf = (row: Row) => (row.tmdb_id ? better?.[`${isShow(row) ? 'show' : 'movie'}:${row.tmdb_id}`] : undefined);
  const [tab, setTab] = useState<'movies' | 'shows'>(() => (Number(new URLSearchParams(window.location.search).get('follow')) ? 'shows' : 'movies'));
  const [movieSort, setMovieSort] = useState<SortState<MovieSort> | null>(null);
  const [showSort, setShowSort] = useState<SortState<ShowSort> | null>(null);
  // The open title lives in the address (?movie=<key> or ?show=<key>): see useLibraryAddress.
  // ?follow=<tmdb id>: the Torrent tab's "Open in library" lands on that show.
  const [followParams] = useSearchParams();
  const opening = Number(followParams.get('follow')) || null;
  const address = useLibraryAddress('mas', ['movie', 'show'], { split, ready: !opening });
  const { search: params, setSearch: setParams, location } = address;
  const movieKey = address.current?.param === 'movie' ? address.current.key : null;
  const showKey = address.current?.param === 'show' ? address.current.key : null;
  const openKey = movieKey ?? showKey;
  const goRow = (row: Row) => address.open(isShow(row) ? 'show' : 'movie', row.key);
  const closeRow = address.close;

  async function loadFollows() {
    try {
      setFollows((await api.followList()).shows);
      setFollowsLoaded(true);
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  async function load(rescan = false) {
    void loadFollows();
    if (rescan) setLoading(true);
    try {
      // Episodes come with the page: a title opens on a row already held,
      // and a second round trip per click is slower than one larger answer.
      const result = await api.masLibrary(true, rescan);
      setMovies(result.movies);
      setShows(result.shows);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
      setFresh(true);
    }
  }

  useEffect(() => { void load(); }, []);

  // The list follows the typing a moment behind, so the search field never waits for it.
  const term = useDeferredValue(query.trim().toLowerCase());
  const visibleMovies = useMemo(
    () => movies.filter((row) => !term || row.title.toLowerCase().includes(term)),
    [movies, term],
  );
  const followed = useMemo(() => new Set(follows.map((row) => row.tmdb_id)), [follows]);
  const allShows = useMemo(() => {
    // A followed show with no file yet still gets its card.
    const onDisk = new Set(shows.map((row) => row.tmdb_id).filter(Boolean));
    return [...shows, ...follows.filter((row) => !onDisk.has(row.tmdb_id)).map(followCard)]
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [shows, follows]);
  const visibleShows = useMemo(
    () => allShows.filter((row) => !term || row.title.toLowerCase().includes(term)),
    [allShows, term],
  );

  // The open title, from the address: looked up in the whole library, not
  // only what the search leaves, so typing never closes it.
  const active: Row | null = movieKey
    ? movies.find((row) => row.key === movieKey) ?? null
    : showKey ? allShows.find((row) => row.key === showKey) ?? null : null;

  // The list beside an open title is of its kind.
  useEffect(() => {
    if (movieKey) setTab('movies');
    else if (showKey) setTab('shows');
  }, [movieKey, showKey]);

  useEffect(() => {
    if (!opening) return;
    const row = allShows.find((show) => isShow(show) && show.tmdb_id === opening);
    if (!row) return;
    const next = new URLSearchParams(params);
    next.delete('follow');
    next.delete('movie');
    next.set('show', row.key);
    setParams(next, { replace: true });
  }, [opening, allShows]);

  // A title in the split view that is not in the library (removed, matched to another,
  // remembered from before) is closed rather than left open on nothing -- and so forgotten.
  useEffect(() => {
    if (!split || !fresh || !followsLoaded || !openKey || active) return;
    if (showKey?.startsWith('follow:') && allShows.some((row) => isShow(row) && row.tmdb_id === Number(showKey.slice('follow:'.length)))) return;
    const next = new URLSearchParams(params);
    next.delete('movie');
    next.delete('show');
    setParams(next, { replace: true });
  }, [split, fresh, followsLoaded, openKey, active, allShows]);

  // A followed show without files is the card `follow:<tmdb>`; once its first
  // episode lands it is its folder's card, and the address follows it there.
  useEffect(() => {
    if (!showKey?.startsWith('follow:') || allShows.some((row) => row.key === showKey)) return;
    const tmdb = Number(showKey.slice('follow:'.length));
    const row = allShows.find((show) => isShow(show) && show.tmdb_id === tmdb);
    if (!row) return;
    const next = new URLSearchParams(params);
    next.set('show', row.key);
    setParams(next, { replace: true, state: location.state });
  }, [showKey, allShows]);

  // A plain function, not a component: one defined in here is a new type on every render, and
  // React then rebuilt the table -- scrolled back to the top whenever a dialog opened or closed.
  function panel(rows: Row[], empty: string, table: React.ReactNode) {
    return (
      <LibraryBody
        loading={loading}
        count={rows.length}
        empty={{ title: empty, icon: <span className='font-kanji text-[56px] text-lifted'>空</span> }}
        view={view}
        split={split}
        grid={() => rows.map((row) => <TitleCard key={row.key} row={row} following={isShow(row) && !!row.tmdb_id && followed.has(row.tmdb_id)} onOpen={() => goRow(row)} />)}
        table={() => table}
        detail={showDetail}
        splitId='mas'
        open={Boolean(active)}
        onClose={closeRow}
        splitEmpty={{ title: 'No title open', description: '', icon: <span className='font-kanji text-[56px] text-lifted'>蔵</span> }}
      />
    );
  }

  const isUnmatched = (row: Row) => !row.tmdb_id && !row.key.startsWith('follow:');
  // No clean picture with the title for its poster or thumb (web/artwork_pick.py).
  const isTextless = (row: Row) => missingTextArt(row.artwork_text).length > 0;
  // A followed show keeps German and English apart on purpose: that is not a duplicate.
  const isDuplicate = (row: Row) => copiesText(row) !== null && !(isShow(row) && row.tmdb_id && followed.has(row.tmdb_id));
  const isLow = (row: Row) => !isShow(row) && Boolean(row.low_quality);
  function onlyRows<T extends Row>(rows: T[]): T[] {
    if (only === 'unmatched') return rows.filter(isUnmatched);
    if (only === 'duplicates') return rows.filter(isDuplicate);
    if (only === 'text-art') return rows.filter(isTextless);
    if (only === 'low') return rows.filter(isLow);
    if (only === 'better') return rows.filter((row) => betterOf(row));
    return rows;
  }
  const tabRows: Row[] = tab === 'movies' ? visibleMovies : visibleShows;
  const unmatchedCount = tabRows.filter(isUnmatched).length;
  const duplicateCount = tabRows.filter(isDuplicate).length;
  const textlessCount = tabRows.filter(isTextless).length;
  const lowCount = tabRows.filter(isLow).length;
  const betterCount = tabRows.filter((row) => betterOf(row)).length;
  // A filter with nothing left in it lets go, rather than show an empty list.
  useEffect(() => {
    if ((only === 'unmatched' && unmatchedCount === 0) || (only === 'duplicates' && duplicateCount === 0)
      || (only === 'text-art' && textlessCount === 0) || (only === 'low' && lowCount === 0) || (only === 'better' && betterCount === 0)) setOnly(null);
  }, [only, unmatchedCount, duplicateCount, textlessCount, lowCount, betterCount]);

  function rowProps(row: Row) {
    return {
      tabIndex: 0,
      onClick: () => goRow(row),
      onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); goRow(row); } },
      'aria-current': split && row.key === active?.key ? ('true' as const) : undefined,
      className: 'data-row cursor-pointer items-center aria-current:bg-lifted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-control-focus',
    };
  }

  // In its own container, as the anime library's: plain, across the page's whole width
  // through its gutter (index.css), the header staying put as the rows scroll. Fitted to its
  // width: as it narrows -- the split view's divider -- the lesser columns move in after the
  // title, one by one, and a column is only left out when nothing else is left to move.
  // The tables' scrolling bodies paint the ground (page-ground), as the app's scrolling area: opaque, they scroll on the compositor (App.tsx).
  const tableContainer = { className: split ? 'h-full' : 'min-h-0 flex-1' };
  const movieRows = sorted(onlyRows(visibleMovies), movieSort, movieValue);
  const showRows = sorted(onlyRows(visibleShows as MasShow[]), showSort, showValue);
  const sortMovies = (key: MovieSort) => setMovieSort(nextSort(movieSort, key, MOVIE_FIRST));
  const sortShows = (key: ShowSort) => setShowSort(nextSort(showSort, key, SHOW_FIRST));

  const moviesTable = (
    <Table fit size='sm' variant='plain' className='page-ground' containerProps={tableContainer}>
      <TableHeader className='sticky top-0 z-10 bg-card'>
        <TableRow>
          <SortHeader label='Title' column='title' sort={movieSort} onSort={sortMovies} />
          {/* The title cell names the year under the title already: the first to go, and nothing is lost. */}
          <SortHeader label='Year' column='year' sort={movieSort} onSort={sortMovies} priority={1} />
          <SortHeader label='Quality' column='quality' sort={movieSort} onSort={sortMovies} inline priority={4} />
          <SortHeader label='Audio' column='german' sort={movieSort} onSort={sortMovies} inline priority={3} />
          <SortHeader label='Size' column='size' sort={movieSort} onSort={sortMovies} align='right' inline priority={2} />
        </TableRow>
      </TableHeader>
      <TableBody>
        {movieRows.map((row) => (
          <TableRow key={row.key} {...rowProps(row)}>
            <TitleCell row={row} />
            <TableCell className='font-mono text-[12.5px] text-muted-foreground'>{row.year ?? '–'}</TableCell>
            <TableCell className='align-middle'><Quality value={row.quality} /></TableCell>
            <TableCell className='align-middle'>
              <div className='flex items-center gap-1.5 whitespace-nowrap'>
                <Dub german={row.german} />
                {copiesText(row) && <StatusTag variant='warning'>{copiesText(row)}</StatusTag>}
                <LowTag row={row} />
                <BetterTag row={row} better={betterOf(row)} />
                {!row.tmdb_id && <StatusTag variant='muted'>Not matched</StatusTag>}
                <TextArtTag art={row.artwork_text} />
              </div>
            </TableCell>
            <TableCell numeric className='align-middle text-foreground'>{formatSize(row.size)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );

  const showsTable = (
    <Table fit size='sm' variant='plain' className='page-ground' containerProps={tableContainer}>
      <TableHeader className='sticky top-0 z-10 bg-card'>
        <TableRow>
          <SortHeader label='Series' column='title' sort={showSort} onSort={sortShows} />
          <SortHeader label='Seasons' column='seasons' sort={showSort} onSort={sortShows} inline priority={1} />
          <SortHeader label='Episodes' column='episodes' sort={showSort} onSort={sortShows} inline priority={3} />
          <SortHeader label='Size' column='size' sort={showSort} onSort={sortShows} align='right' inline priority={2} />
          {/* The last resort: its badges are on the title's page too, and the bar shows what is missing. */}
          <SortHeader label='State' column='state' sort={showSort} onSort={sortShows} priority={4} />
        </TableRow>
      </TableHeader>
      <TableBody>
        {showRows.map((row) => {
          const tone = COMPLETION[row.completion_state] ?? COMPLETION.unknown;
          const isFollowed = !!row.tmdb_id && followed.has(row.tmdb_id);
          return (
            <TableRow key={row.key} {...rowProps(row)}>
              <TitleCell row={row} />
              <TableCell className='align-middle font-mono text-[12.5px] text-muted-foreground'>
                {row.season_count ? `${row.season_count} season${row.season_count === 1 ? '' : 's'}` : '–'}
              </TableCell>
              <TableCell className='align-middle'><ShowEpisodes show={row} /></TableCell>
              <TableCell numeric className='align-middle text-foreground'>{row.size ? formatSize(row.size) : '–'}</TableCell>
              <TableCell>
                <div className='flex flex-wrap items-center gap-1.5'>
                  <span className={cn('size-1.5', tone.className)} />
                  <span className='font-mono text-[12.5px] text-muted-foreground'>{tone.label}</span>
                  {isFollowed && <StatusTag variant='torrent'>Following</StatusTag>}
                  {copiesText(row) && !isFollowed && <StatusTag variant='warning'>{copiesText(row)}</StatusTag>}
                  <BetterTag row={row} better={betterOf(row)} />
                  {!row.tmdb_id && !row.key.startsWith('follow:') && <StatusTag variant='muted'>Not matched</StatusTag>}
                  <TextArtTag art={row.artwork_text} />
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );

  const art = useTitleArt();
  useEscape(picked.paths.length > 0, () => setPicked({ key: '', paths: [] }));
  // The film's file whose tracks are shown, and the season open.
  const [tracksOf, setTracksOf] = useState<string | null>(null);
  const [seasonOpen, setSeasonOpen] = useState<{ key: string; season: number | null } | null>(null);
  useEffect(() => setTracksOf(null), [active?.key]);
  const activeShow = active && isShow(active) ? active : null;
  // A film is replaced whole: every file of it.
  const moviePaths = active && !activeShow ? (active as MasMovie).files.map((file) => file.path) : null;
  // Ticked: files by path, and aired episodes with no file as "missing:<season>:<episode>" (added from the torrent).
  const pickedKeys = new Set(active && picked.key === active.key ? picked.paths : []);
  const pickedPaths = new Set([...pickedKeys].filter((key) => !key.startsWith('missing:')));
  const pickedMissing = [...pickedKeys].filter((key) => key.startsWith('missing:')).map((key) => {
    const [, season, episode] = key.split(':');
    return { anilist_id: 0, anilist_episode: 0, season_number: Number(season), episode: Number(episode) };
  });
  const missingKey = (entry: { season_number: number | null; episode: number | null }) => `missing:${entry.season_number ?? 0}:${entry.episode ?? 0}`;
  function pick(paths: string[], on: boolean) {
    if (!active) return;
    setPicked((current) => {
      const base = new Set(current.key === active.key ? current.paths : []);
      for (const path of paths) {
        if (on) base.add(path);
        else base.delete(path);
      }
      return { key: active.key, paths: [...base] };
    });
  }
  // A real button: Base UI's span checkbox lost its click to a drawer's swipe once; kept as a button.
  const tick = (paths: string[], label: string) => (
    <Checkbox
      nativeButton
      render={<button type='button' />}
      className='align-middle'
      aria-label={label}
      checked={paths.length > 0 && paths.every((path) => pickedKeys.has(path))}
      indeterminate={paths.some((path) => pickedKeys.has(path)) && !paths.every((path) => pickedKeys.has(path))}
      onCheckedChange={(on) => pick(paths, on)}
    />
  );
  const seasons = useMemo(() => {
    if (!activeShow) return [];
    return [...new Set(activeShow.episodes.map((entry) => entry.season_number))]
      .sort((a, b) => (a ?? -1) - (b ?? -1));
  }, [activeShow]);

  const totals = {
    movies: visibleMovies.length,
    shows: visibleShows.length,
    size: [...visibleMovies, ...visibleShows].reduce((sum, row) => sum + row.size, 0),
    germanMovies: visibleMovies.filter((row) => row.german).length,
    germanEpisodes: (visibleShows as MasShow[]).reduce((sum, row) => sum + (row.german_count ?? 0), 0),
  };

  const isFollowedShow = Boolean(activeShow?.tmdb_id && followed.has(activeShow.tmdb_id));
  const season = activeShow ? (seasonOpen?.key === activeShow.key && seasons.includes(seasonOpen.season) ? seasonOpen.season
    // The first the library has something of.
    : seasons.find((number) => activeShow.episodes.some((entry) => entry.season_number === number && !entry.missing)) ?? seasons[0] ?? null) : null;
  const inSeason = activeShow ? activeShow.episodes.filter((entry) => entry.season_number === season) : [];
  const seasonFiles = [
    ...new Set(inSeason.filter((entry) => !entry.missing && entry.path).map((entry) => entry.path)),
    ...inSeason.filter((entry) => entry.missing && !entry.tba && entry.episode != null).map(missingKey),
  ];
  const seasonName = (number: number | null) => (number === null ? 'Other files' : number === 0 ? 'Specials' : 'Season ' + number);

  function headActions(row: Row) {
    const film = !isShow(row);
    const hint = activeShow?.tmdb_id && !isFollowedShow ? followHint(activeShow) : null;
    const onDisk = !row.key.startsWith('follow:');
    const canMatch = followsLoaded && !isFollowedShow;
    return (
      <>
        {/* A followed show's own buttons are drawn in here. */}
        <div ref={setHeaderActions} className='contents' />
        {canMatch && !row.tmdb_id && <Button size='sm' onClick={() => setMatching(row)}><Link2 data-icon='inline-start' /> Match</Button>}
        {film && (row as MasMovie).files.length > 0 && (
          <Button variant='secondary' size='sm' onClick={() => setMagnetOpen(true)} title='Replace the film with the torrent of a magnet link or a .torrent file'><Magnet data-icon='inline-start' /> Replace</Button>
        )}
        {followsLoaded && hint && (
          <Button variant='secondary' size='sm' onClick={() => setFollowing(activeShow!.tmdb_id)} title={hint.title}><Magnet data-icon='inline-start' /> {hint.label}</Button>
        )}
        {row.tmdb_id && onDisk && (
          <Button variant='secondary' size='sm' onClick={() => setArtwork({ kind: film ? 'movie' : 'show', key: row.key, title: row.title })}><Image data-icon='inline-start' /> Artwork</Button>
        )}
        <Menu>
          <MenuTrigger render={<Button variant='ghost' size='icon-sm' aria-label='More' title='More' className='bg-background/40' />}><MoreHorizontal /></MenuTrigger>
          <MenuContent align='start'>
            {row.tmdb_id && <MenuItem onClick={() => window.open(`https://www.themoviedb.org/${film ? 'movie' : 'tv'}/${row.tmdb_id}`, '_blank', 'noreferrer')}><ExternalLink /> TMDB</MenuItem>}
            {canMatch && row.tmdb_id && <MenuItem onClick={() => setMatching(row)}><Link2 /> Change match</MenuItem>}
            {/* Several folders taken for one title: one of them matched to another becomes a card of its own. */}
            {row.folders.length > 1 && !isFollowedShow && row.folders.map((folder) => (
              <MenuItem key={folder} onClick={() => setMatching({ ...row, key: folder, folders: [folder], tmdb_id: null, matched_by_hand: false } as Row)}><Link2 /> Match only {folder}</MenuItem>
            ))}
            {onDisk && <MenuItem className='text-destructive' onClick={() => setDeleting(row)}><Trash2 /> Delete from disk</MenuItem>}
          </MenuContent>
        </Menu>
      </>
    );
  }

  const files = active && !activeShow ? (active as MasMovie).files : [];
  // One title: its own page (?movie= / ?show=), or the right half of the split view.
  // relative: a followed show's own selection bar is placed inside it.
  const showDetail = (
    <div className='relative flex min-h-0 flex-1 flex-col gap-4'>
      {active && (
        <>
          <TitleHead
            art={art.tmdb(activeShow ? 'show' : 'movie', active.tmdb_id)}
            title={active.title}
            poster={active.poster_url}
            facts={(
              <>
                {activeShow ? <ShowEpisodes show={activeShow} className='w-24' /> : <Quality value={(active as MasMovie).quality} />}
                {active.size > 0 && <span>{formatSize(active.size)}</span>}
                {!active.tmdb_id && <StatusTag variant='warning' title='The folder name fits more than one title, or none'>Not matched</StatusTag>}
                {isDuplicate(active) && <StatusTag variant='warning'>{copiesText(active)}</StatusTag>}
                <LowTag row={active} />
                <BetterTag row={active} better={betterOf(active)} />
                <TextArtTag art={active.artwork_text} />
              </>
            )}
            actions={headActions(active)}
          />

          {activeShow && isFollowedShow ? (
            <FollowedShowView tmdbId={activeShow.tmdb_id!} onChanged={() => void loadFollows()} actions={headerActions} cardKey={activeShow.key.startsWith('follow:') ? null : activeShow.key} />
          ) : activeShow ? (
            <div className='@container flex flex-col'>
              <div className='flex flex-wrap items-center gap-x-3 gap-y-1 pb-1.5'>
                {seasonFiles.length > 0 && tick(seasonFiles, 'Select every episode of this season')}
                <ToggleGroup aria-label='Season' className='flex-wrap [&>*]:flex-none' value={[String(season)]} onValueChange={(values) => values[0] && setSeasonOpen({ key: activeShow.key, season: values[0] === 'null' ? null : Number(values[0]) })}>
                  {seasons.map((number) => {
                    const lacking = activeShow.episodes.filter((entry) => entry.season_number === number && entry.missing && !entry.tba).length;
                    return (
                      <ToggleGroupItem key={String(number)} value={String(number)} title={lacking ? `${lacking} missing` : undefined}>
                        {seasons.length > 8 && number ? number : seasonName(number)}
                        {lacking > 0 && <span className='font-mono text-[11.5px] text-warning'>{lacking}</span>}
                      </ToggleGroupItem>
                    );
                  })}
                </ToggleGroup>
              </div>
              <ul className='gap-x-12 border-t border-border @5xl:columns-2'>
                {inSeason.map((entry) => {
                  const key = entry.path ? entry.path + ':' + entry.episode : String(entry.season_number) + ':' + entry.episode;
                  const id = entry.missing ? (!entry.tba && entry.episode != null ? missingKey(entry) : null) : entry.path;
                  return (
                    <li key={key} className={cn('grid min-h-8 break-inside-avoid grid-cols-[1.25rem_1.75rem_minmax(0,1fr)_auto] items-center gap-2.5 border-b border-border py-1 text-[13px]', id && pickedKeys.has(id) && 'bg-raised')}>
                      <span>{id && tick([id], entry.missing ? `Select missing episode ${entry.episode}` : 'Select ' + entry.name)}</span>
                      <span className='text-right font-mono text-[13px] text-foreground-soft'>{entry.episode ?? '–'}</span>
                      <span className='flex min-w-0 items-baseline gap-3' title={entry.path || undefined}>
                        <span className={cn('truncate', entry.missing && 'text-muted-foreground')}>{entry.episode_title || entry.name || 'Episode ' + entry.episode}</span>
                        {/* One file can hold several episodes. */}
                        {!entry.missing && (entry.part_of || entry.episode_title) && <span className='hidden min-w-0 truncate font-mono text-[12px] text-muted-foreground @3xl:inline @5xl:hidden @7xl:inline'>{entry.part_of ? 'in ' + entry.part_of : entry.name}</span>}
                      </span>
                      <span className='flex items-center gap-3 font-mono text-[12.5px]'>
                        {entry.missing ? (
                          <span className={entry.tba ? 'text-muted-foreground' : 'text-warning'}>{entry.tba ? 'Not aired' : 'Missing'}{entry.aired ? <span className='ml-2 text-muted-foreground'>{entry.aired}</span> : null}</span>
                        ) : (
                          <>
                            {!entry.german_dub && entry.english_subs === false && <StatusTag variant='warning' title='English audio without English subtitles, in the file or beside it'>No subtitles</StatusTag>}
                            <Dub german={entry.german_dub} short />
                            <span className='w-11 text-right text-muted-foreground max-sm:hidden'>{entry.quality ?? '–'}</span>
                            <span className='w-16 text-right max-sm:hidden'>{entry.part_of ? '' : formatSize(entry.size)}</span>
                          </>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            // Out to the edges in the Now page's modal too.
            <Table variant='plain' size='sm' containerProps={{ className: '-mx-(--page-gutter) w-auto max-w-none' }}>
              <TableHeader>
                <TableRow>
                  <TableHead>File</TableHead>
                  <TableHead>Quality</TableHead>
                  <TableHead className='max-sm:hidden'>Bitrate</TableHead>
                  <TableHead>Audio</TableHead>
                  <TableHead className='max-sm:hidden'>English subtitles</TableHead>
                  <TableHead numeric>Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {files.map((file, index) => {
                  const facts = file as AnimeLibraryEpisode & { german?: boolean | null };
                  // The only file is read at once; of several the one clicked.
                  const open = (tracksOf ?? (files.length === 1 ? file.path : null)) === file.path;
                  return (
                    <Fragment key={file.path}>
                      <TableRow className='data-row cursor-pointer' onClick={() => setTracksOf(open ? '' : file.path)}>
                        <TableCell className='w-full max-w-0'>
                          <button type='button' aria-expanded={open} className='flex max-w-full items-center gap-1.5 focus-ring' title={file.path}>
                            <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
                            <span className='truncate font-mono'>{file.name}</span>
                          </button>
                        </TableCell>
                        <TableCell><Quality value={facts.quality} /></TableCell>
                        <TableCell className='whitespace-nowrap font-mono text-[12.5px] text-muted-foreground max-sm:hidden'>{index === 0 && (active as MasMovie).bitrate ? `${(active as MasMovie).bitrate} Mbit/s` : '–'}</TableCell>
                        <TableCell><Dub german={facts.german} /></TableCell>
                        <TableCell className='font-mono text-[12.5px] text-muted-foreground max-sm:hidden'>{facts.english_subs == null ? '–' : facts.english_subs ? 'yes' : 'no'}</TableCell>
                        <TableCell numeric className='whitespace-nowrap'>{formatSize(file.size)}</TableCell>
                      </TableRow>
                      {open && <TableRow className='hover:bg-transparent'><TableCell colSpan={6} className='whitespace-normal bg-card py-3 pl-9'><FileTracks titleId={art.tmdb('movie', active.tmdb_id)?.id} path={file.path} /></TableCell></TableRow>}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {pickedKeys.size > 0 && (
            <SelectionBar count={pickedKeys.size} noun='episode' onClear={() => setPicked({ key: '', paths: [] })}>
              <Button size='sm' onClick={() => setMagnetOpen(true)} title='From one torrent: replaces the files, adds the missing ones'>
                <Magnet data-icon='inline-start' /> {pickedPaths.size ? 'Replace' : 'Add'}{pickedPaths.size > 0 && pickedMissing.length > 0 ? `, add ${pickedMissing.length} missing` : ''}
              </Button>
            </SelectionBar>
          )}
        </>
      )}
    </div>
  );

  // Every dialog, whichever way the page is laid out.
  const dialogs = (
    <>
      <ArtworkDialog
        mas={artwork}
        title={artwork?.title ?? ''}
        onClose={() => setArtwork(null)}
        onChanged={() => undefined}
      />

      <MagnetReplaceDialog
        open={magnetOpen}
        count={activeShow ? pickedPaths.size : 1}
        what={activeShow ? 'episode' : 'film'}
        paths={moviePaths ?? [...pickedPaths]}
        missing={pickedMissing}
        scope={activeShow ? 'show' : 'movie'}
        onClose={() => setMagnetOpen(false)}
        onSubmit={async (magnet) => {
          if (!active) return { ok: false };
          try {
            await api.masReplaceMagnet(activeShow ? 'show' : 'movie', active.key, moviePaths ?? [...pickedPaths], magnet, pickedMissing);
            toast.success(`${active.title}: the torrent is queued; each file it brings replaces the selected one of its episode, or adds a selected missing one`);
            setPicked({ key: '', paths: [] });
            return { ok: true };
          } catch (error: any) {
            toast.error(error.message);
            return { ok: false };
          }
        }}
      />

      <MatchDialog row={matching} onClose={() => setMatching(null)} onMatched={() => { closeRow(); void load(); }} />

      <AlertDialog open={deleting !== null} onOpenChange={(open) => { if (!open && !deleteBusy) setDeleting(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              {(deleting?.folders ?? []).join(', ') || deleting?.title}, {formatSize(deleting?.size ?? 0)}, with everything in it. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setDeleting(null)} disabled={deleteBusy}>Cancel</Button>
            <Button
              variant='destructive'
              disabled={deleteBusy}
              onClick={async () => {
                if (!deleting) return;
                setDeleteBusy(true);
                try {
                  const done = await api.masLibraryDelete(isShow(deleting) ? 'show' : 'movie', deleting.key);
                  toast.success(`${deleting.title} deleted (${formatSize(done.size)})`);
                  setDeleting(null);
                  closeRow();
                  void load();
                } catch (error: any) {
                  toast.error(error.message);
                } finally {
                  setDeleteBusy(false);
                }
              }}
            >
              {deleteBusy ? <Spinner /> : <Trash2 data-icon='inline-start' />} Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={following !== null} onOpenChange={(open) => { if (!open) setFollowing(null); }}>
        <DialogContent size='lg' className='max-h-[90vh] max-w-3xl overflow-y-auto'>
          <DialogHeader><DialogTitle>Follow {active?.title}</DialogTitle></DialogHeader>
          <DialogBody>
            {following !== null && <FollowPanel tmdbId={following} onChange={() => { void loadFollows(); setFollowing(null); }} />}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );

  // A title opened outside the split view is a page of its own.
  if (openKey && !split) {
    return (
      <TitlePage onBack={closeRow}>
        {active ? showDetail : loading ? (
          <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
        ) : (
          <Empty>
            <span className='font-kanji text-[56px] text-lifted' aria-hidden='true'>無</span>
            <EmptyTitle>Not in the library</EmptyTitle>
          </Empty>
        )}
        {dialogs}
      </TitlePage>
    );
  }

  const lead = (
    <ToggleGroup aria-label='Films or shows' value={[tab]} onValueChange={(values) => { if (values[0]) { setTab(values[0] as 'movies' | 'shows'); setOnly(null); } }}>
      <ToggleGroupItem value='movies'>Films</ToggleGroupItem>
      <ToggleGroupItem value='shows'>Shows</ToggleGroupItem>
    </ToggleGroup>
  );
  const attention = (
    <Attention
      value={only}
      onChange={setOnly}
      items={[
        { value: 'unmatched', label: 'Unmatched', count: unmatchedCount, title: 'Not matched to TMDB' },
        { value: 'duplicates', label: 'Duplicates', count: duplicateCount, title: 'A film, or an episode, stored more than once' },
        { value: 'better', label: 'Better found', count: betterCount, title: 'The review has a better release' },
        { value: 'low', label: 'Low quality', count: lowCount, title: 'Below 1080p, or little bitrate for the picture' },
        { value: 'text-art', label: 'Artwork', count: textlessCount, title: 'No clean poster or landscape thumb with the title on it' },
      ]}
    />
  );
  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <LibraryHeader
        lead={lead}
        search={{ value: query, onChange: setQuery, placeholder: 'Title', label: 'Search the library' }}
        view={view}
        onView={setView}
        wide={wide}
        actions={attention}
        onRescan={() => void load(true)}
        rescanning={loading}
      />
      <div className='flex min-h-0 flex-1 flex-col'>
        {tab === 'movies'
          ? panel(onlyRows(visibleMovies), 'No films', moviesTable)
          : panel(onlyRows(visibleShows), 'No shows', showsTable)}
      </div>

      {!loading && (
        <LibraryFooter>
          <FooterStat value={totals.movies}>films</FooterStat>
          <FooterStat value={totals.shows}>shows</FooterStat>
          <FooterStat value={formatSize(totals.size)}>stored</FooterStat>
          <FooterStat value={totals.germanMovies} dot='bg-transfer'>
            films, <span className='text-foreground'>{totals.germanEpisodes.toLocaleString()}</span> episodes in German
          </FooterStat>
        </LibraryFooter>
      )}

      {dialogs}
    </div>
  );
}

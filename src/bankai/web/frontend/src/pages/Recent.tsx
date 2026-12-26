import { useEffect, useMemo, useState } from 'react';
import { useKept } from '@/lib/kept';
import { ExternalLink, Plus } from '@/icons';
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle, Spinner, Switch, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { GermanRelease } from '@/components/GermanRelease';
import { FindBar, FindGrid, FindPager, FindSkeleton, Quiet, useAskedQuery } from '@/components/find/find-bar';
import { Mark } from '@/components/find/mark';
import { FoundPoster } from '@/components/poster-card';
import { api, type DiscoverItem, type FilmpalastDetails, type FilmpalastFeed, type RecentRelease, type RecentReleasePage } from '@/lib/api';
import { toast } from '@/lib/toast';
import { DialogSearch, TitleAnswer, titleAnswer } from '@/components/find/dialog-search';
import { EmptyList } from '@/components/empty-mark';

const FILMPALAST_HIDE_DOWNLOADED_KEY = 'bankai:filmpalast-hide-downloaded';
const pageCache = new Map<string, RecentReleasePage>();

function pageCacheKey(feed: FilmpalastFeed, page: number) {
  return `${feed}:${page}`;
}

function episodeIdentity(item: RecentRelease) {
  const source = `${item.title} ${item.release_name ?? ''} ${item.url}`;
  const match = source.match(/\bS(\d{1,2})E(\d{1,3})\b/i);
  if (!match) return null;
  const seriesTitle = item.title
    .replace(/\s*S\d{1,2}E\d{1,3}.*$/i, '')
    .replace(/\s*\((?:19|20)\d{2}\)\s*$/, '')
    .trim();
  return {
    seriesTitle: seriesTitle || item.title,
    season: Number(match[1]),
    episode: Number(match[2]),
  };
}

/** "S01E06": what tells six posters of one show apart, and what its name was cut before. */
function episodeCode(item: RecentRelease) {
  return item.kind === 'episode' ? item.title.match(/\bS\d{1,2}E\d{1,3}\b/i)?.[0].toUpperCase() ?? null : null;
}

const FEEDS: Array<[FilmpalastFeed, string]> = [['new', 'New'], ['movies', 'Films'], ['shows', 'Shows'], ['top', 'Top']];
const two = (value: number) => String(value).padStart(2, '0');

export default function Recent() {
  const [page, setPage] = useKept('filmpalast.page', 0);
  const [feed, setFeed] = useKept<FilmpalastFeed>('filmpalast.feed', 'new');
  const [data, setData] = useState<RecentReleasePage | null>(() => pageCache.get(pageCacheKey('new', 0)) ?? null);
  const [loading, setLoading] = useState(!pageCache.has(pageCacheKey('new', 0)));
  const [kind, setKind] = useKept<'all' | 'movie' | 'episode'>('filmpalast.kind', 'all');
  const [selected, setSelected] = useState<RecentRelease | null>(null);
  const [titleQuery, setTitleQuery] = useState('');
  const [matches, setMatches] = useState<DiscoverItem[]>([]);
  // Of the matches, the one it is: the first, unless its year says another.
  const [match, setMatch] = useState<DiscoverItem | null>(null);
  const [matching, setMatching] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const [browseQuery, setBrowseQuery] = useKept('filmpalast.browseQuery', '');
  const [searchResults, setSearchResults] = useKept<RecentRelease[] | null>('filmpalast.searchResults', null);
  const [searching, setSearching] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [viewed, setViewed] = useState<RecentRelease | null>(null);
  const [details, setDetails] = useState<FilmpalastDetails | null>(null);
  const [activeMirror, setActiveMirror] = useState<string | null>(null);
  const [hideDownloaded, setHideDownloaded] = useState(() => {
    try {
      return localStorage.getItem(FILMPALAST_HIDE_DOWNLOADED_KEY) === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let cancelled = false;
    let prefetchTimer: number | undefined;
    const key = pageCacheKey(feed, page);
    const cached = pageCache.get(key);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setData(null);
      setLoading(true);
    }
    api.recentReleases(page, feed)
      .then((result) => {
        if (cancelled) return;
        pageCache.set(key, result);
        setData(result);
        setLoading(false);
        prefetchTimer = window.setTimeout(async () => {
          const neighbours = [page - 1, page + 1].filter((value) => value >= 0 && (value < page || result.has_next));
          for (const neighbour of neighbours) {
            const neighbourKey = pageCacheKey(feed, neighbour);
            if (cancelled || pageCache.has(neighbourKey)) continue;
            try {
              pageCache.set(neighbourKey, await api.recentReleases(neighbour, feed));
            } catch {
              return;
            }
          }
        }, 800);
      })
      .catch((error: any) => {
        if (!cancelled) {
          setLoading(false);
          toast.error(error.message);
        }
      });
    return () => {
      cancelled = true;
      if (prefetchTimer) window.clearTimeout(prefetchTimer);
    };
  }, [feed, page]);

  useEffect(() => {
    try {
      localStorage.setItem(FILMPALAST_HIDE_DOWNLOADED_KEY, String(hideDownloaded));
    } catch {
      /* ignore */
    }
  }, [hideDownloaded]);

  const kindItems = useMemo(
    () => (searchResults ?? data?.items ?? []).filter((item) => kind === 'all' || item.kind === kind),
    [data, kind, searchResults],
  );
  const visibleItems = useMemo(
    () => hideDownloaded ? kindItems.filter((item) => !item.in_library) : kindItems,
    [hideDownloaded, kindItems],
  );

  async function searchFilmpalast(words = browseQuery) {
    const query = words.trim();
    if (!query) return;
    setSearching(true);
    try {
      const result = await api.search(query, 'all', 'filmpalast');
      setSearchResults(result.results.map((item) => ({
        site: item.site,
        title: item.title,
        url: item.url,
        kind: item.kind === 'episode' ? 'episode' : 'movie',
        year: item.year,
        poster_url: item.poster_url ?? null,
        release_name: item.release_name ?? null,
        runtime_minutes: item.runtime_minutes ?? null,
        in_library: item.in_library ?? false,
      })));
      setPage(0);
      setKind('all');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSearching(false);
    }
  }

  useAskedQuery((query) => {
    setBrowseQuery(query);
    void searchFilmpalast(query);
  });

  function chooseFeed(next: FilmpalastFeed) {
    setFeed(next);
    setPage(0);
    setSearchResults(null);
    setBrowseQuery('');
    setKind(next === 'shows' ? 'episode' : next === 'movies' || next === 'top' ? 'movie' : 'all');
  }

  async function openDetails(item: Pick<RecentRelease, 'url' | 'title'>) {
    setDetailOpen(true);
    setDetailLoading(true);
    setDetails(null);
    setActiveMirror(null);
    try {
      const result = await api.filmpalastDetails(item.url);
      setDetails(result);
      setActiveMirror(result.mirrors.find((mirror) => mirror.supported)?.url ?? result.mirrors[0]?.url ?? null);
    } catch (error: any) {
      toast.error(error.message);
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  }

  async function findTitle(item: RecentRelease, query?: string) {
    const identity = item.kind === 'episode' ? episodeIdentity(item) : null;
    const term = query ?? identity?.seriesTitle ?? item.title;
    setSelected(item);
    setTitleQuery(term);
    setMatches([]);
    setMatch(null);
    setMatching(true);
    try {
      const result = await api.discoverSearch(
        term,
        item.kind === 'episode' ? 'show' : 'movie',
        'title',
        0,
        10,
      );
      const known = result.items.filter((one) => one.tmdb_id);
      setMatches(known);
      setMatch((item.year ? known.find((one) => one.year === item.year) : null) ?? known[0] ?? null);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setMatching(false);
    }
  }

  async function queueSelection() {
    if (!selected || !match?.tmdb_id) return;
    setQueueing(true);
    try {
      const details = await api.discoverGerman(
        match.tmdb_id,
        selected.kind === 'episode' ? 'show' : 'movie',
      );
      const canonicalName = details.english || match.name;
      if (selected.kind === 'episode') {
        const identity = episodeIdentity(selected);
        if (!identity) {
          toast.error('Its name says no season and episode');
          return;
        }
        await api.queueShow({
          show: canonicalName,
          season: identity.season,
          site: selected.site,
          custom_episodes: [{
            episode: identity.episode,
            title: selected.title,
            url: selected.url,
          }],
        });
        toast.success(
          `Queued ${canonicalName} S${String(identity.season).padStart(2, '0')}E${String(identity.episode).padStart(2, '0')}`,
        );
        setSelected(null);
        return;
      }
      let year = details.year ?? match.year ?? selected.year ?? undefined;
      if (!year) {
        const entered = window.prompt(`Year of ${match.name}`, '');
        const parsed = entered ? Number.parseInt(entered, 10) : Number.NaN;
        if (!parsed || parsed < 1900 || parsed > 2100) {
          toast.error('Without a year it cannot be queued');
          return;
        }
        year = parsed;
      }
      await api.queueMovie({
        title: canonicalName,
        german: selected.title,
        url: selected.url,
        site: selected.site,
        year,
      });
      toast.success(`Queued ${canonicalName} (${year})`);
      setSelected(null);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setQueueing(false);
    }
  }

  const identity = selected?.kind === 'episode' ? episodeIdentity(selected) : null;
  return (
    <div className='flex min-h-full flex-col'>
      <FindBar
        value={browseQuery}
        onChange={setBrowseQuery}
        onSearch={() => void searchFilmpalast()}
        onClear={() => setSearchResults(null)}
        busy={searching}
        label='Search Filmpalast'
        placeholder='Film or show on Filmpalast'
        scope={(
          <ToggleGroup aria-label='List' value={searchResults ? [] : [feed]} onValueChange={(values) => values[0] && chooseFeed(values[0] as FilmpalastFeed)}>
            {FEEDS.map(([value, label]) => <ToggleGroupItem key={value} value={value}>{label}</ToggleGroupItem>)}
          </ToggleGroup>
        )}
      >
        {(searchResults || feed === 'new') && (
          <ToggleGroup aria-label='Kind' value={[kind]} onValueChange={(values) => values[0] && setKind(values[0] as typeof kind)}>
            <ToggleGroupItem value='all'>All</ToggleGroupItem>
            <ToggleGroupItem value='movie'>Films</ToggleGroupItem>
            <ToggleGroupItem value='episode'>Episodes</ToggleGroupItem>
          </ToggleGroup>
        )}
        <label className='flex cursor-pointer items-center gap-2 whitespace-nowrap py-1 text-13 text-foreground-soft'>
          <Switch checked={hideDownloaded} onCheckedChange={(checked) => setHideDownloaded(checked)} aria-label='Leave out what the library has' />
          Only new to the library
        </label>
        {(searchResults || data) && <span className='ml-auto font-mono text-12 text-muted-foreground'>{visibleItems.length} {searchResults ? 'found' : 'releases'}</span>}
      </FindBar>

      {(loading && !data && !searchResults) || searching ? (
        <FindSkeleton count={24} />
      ) : visibleItems.length === 0 ? (
        <Quiet>{hideDownloaded && kindItems.length > 0 ? `All ${kindItems.length} are in the library.` : 'Nothing found'}</Quiet>
      ) : (
        <FindGrid>
          {visibleItems.map((item, index) => (
            <FoundPoster
              key={item.url}
              title={item.title}
              caption={item.kind === 'episode' ? item.title.replace(/\s*S\d{1,2}E\d{1,3}.*$/i, '') || item.title : item.title}
              poster={item.poster_url}
              kind={item.kind}
              have={item.in_library}
              eager={index < 12}
              facts={episodeCode(item) ? <span className='flex justify-between gap-2'><span className='text-foreground-soft'>{episodeCode(item)}</span>{item.year && <span>{item.year}</span>}</span> : <>{item.year ?? (item.kind === 'movie' ? 'Film' : 'Episode')}{item.runtime_minutes ? <span className='ml-2'>{item.runtime_minutes} min</span> : null}</>}
              onClick={() => { setViewed(item); void openDetails(item); }}
              actions={(
                <button type='button' onClick={() => void findTitle(item)} aria-label={`Add ${item.title}`} title='Add' className='press hit-touch absolute right-1.5 top-1.5 flex size-7 cursor-pointer items-center justify-center rounded-cover bg-card/90 focus-ring hover:bg-foreground hover:text-background [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100'>
                  <Plus className='size-4' />
                </button>
              )}
            />
          ))}
        </FindGrid>
      )}
      {!searchResults && <FindPager page={page} hasNext={Boolean(data?.has_next)} onPage={setPage} disabled={loading} />}

      <Dialog open={detailOpen} onOpenChange={(open) => {
        setDetailOpen(open);
        if (!open) {
          setDetails(null);
          setActiveMirror(null);
        }
      }}>
        <DialogContent size='xl' className='min-h-0 max-h-[88dvh] max-w-[84rem]'>
          <DialogHeader><DialogTitle className='truncate pr-8'>{details?.title ?? viewed?.title}</DialogTitle></DialogHeader>
          {detailLoading || !details ? (
            // As the player will stand, so the dialog does not jump when the mirrors arrive.
            <div className='grid gap-x-6 lg:grid-cols-[15rem_minmax(0,1fr)]'>
              <span className='max-lg:hidden' />
              <div className='flex flex-col gap-3'><span className='h-8' /><div className='flex aspect-video items-center justify-center bg-raised'><Spinner label='Reading the mirrors' /></div></div>
            </div>
          ) : (
            <DialogBody className='grid min-h-0 flex-1 content-start gap-x-6 gap-y-4 overflow-y-auto lg:grid-cols-[15rem_minmax(0,1fr)]'>
              <div className='flex flex-col gap-3 max-lg:order-last'>
                <AnimePoster url={viewed?.poster_url ?? details.poster_url} title={details.title} className='w-full rounded-cover max-lg:hidden' />
                <p className='flex gap-3 font-mono text-13 text-foreground-soft'>
                  <span>{details.kind === 'movie' ? 'Film' : 'Show'}</span>
                  {details.year && <span>{details.year}</span>}
                  {details.runtime_minutes && <span>{details.runtime_minutes} min</span>}
                </p>
                {details.release_name && <p className='font-mono text-12 [overflow-wrap:anywhere] text-muted-foreground'>{details.release_name}</p>}
                {viewed && <Button onClick={() => { setDetailOpen(false); void findTitle(viewed); }}><Plus data-icon='inline-start' /> Add</Button>}
              </div>
              <div className='flex min-w-0 flex-col gap-3'>
                {details.mirrors.length > 0 && (
                  <>
                    <div className='flex flex-wrap items-center gap-2'>
                      <ToggleGroup aria-label='Mirror' className='flex-wrap' value={activeMirror ? [activeMirror] : []} onValueChange={(values) => values[0] && setActiveMirror(values[0])}>
                        {details.mirrors.map((mirror) => (
                          <ToggleGroupItem key={mirror.url} value={mirror.url} className={mirror.supported ? undefined : 'text-muted-foreground'} title={mirror.supported ? undefined : 'bankai cannot download from it'}>{mirror.host}</ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                      {activeMirror && <Button size='icon-sm' variant='ghost' className='ml-auto' aria-label='Open in its own tab' title='Open in its own tab' onClick={() => window.open(activeMirror, '_blank', 'noopener,noreferrer')}><ExternalLink /></Button>}
                    </div>
                    {activeMirror && (
                      <div className='aspect-video overflow-hidden bg-black'>
                        <iframe
                          key={activeMirror}
                          src={activeMirror}
                          title={`${details.title} player`}
                          className='size-full'
                          allow='autoplay; encrypted-media; fullscreen; picture-in-picture'
                          allowFullScreen
                          referrerPolicy='origin'
                          sandbox='allow-scripts allow-same-origin allow-forms allow-presentation'
                        />
                      </div>
                    )}
                  </>
                )}
                {details.episodes.length > 0 && details.mirrors.length === 0 && (
                  <ul className='grid gap-x-6 border-t border-border sm:grid-cols-2'>
                    {details.episodes.map((episode) => (
                      <li key={`${episode.season}-${episode.episode}-${episode.url}`} className='border-b border-border'>
                        <button type='button' className='flex w-full cursor-pointer gap-3 py-1.5 text-left text-13 hover:bg-raised focus-ring' onClick={() => {
                          const title = episode.title ?? `${details.title} S${two(episode.season)}E${two(episode.episode)}`;
                          setViewed({ site: 'filmpalast', title: /S\d{1,2}E\d{1,3}/i.test(title) ? title : `${details.title} S${two(episode.season)}E${two(episode.episode)}`, url: episode.url, kind: 'episode', year: details.year, poster_url: details.poster_url, release_name: null, runtime_minutes: null, in_library: false });
                          void openDetails({ url: episode.url, title });
                        }}>
                          <span className='shrink-0 font-mono text-muted-foreground'>S{two(episode.season)}E{two(episode.episode)}</span>
                          <span className='truncate'>{episode.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {details.mirrors.length === 0 && details.episodes.length === 0 && <Quiet>No mirror plays it at the moment.</Quiet>}
              </div>
            </DialogBody>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!selected} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent size='lg' className='max-w-4xl'>
          <DialogHeader>
            <DialogTitle className='truncate pr-8'>Which {selected?.kind === 'episode' ? 'show' : 'film'} is it?</DialogTitle>
          </DialogHeader>
          {selected && (
            <div className='flex min-w-0 flex-col'>
              <span className='font-semibold'>{selected.title}</span>
              <GermanRelease value={selected.release_name} />
            </div>
          )}
          <div className='flex min-h-0 flex-1 flex-col'>
            <DialogSearch label='Title on TMDB' placeholder='Title' value={titleQuery} onChange={setTitleQuery} busy={matching} onSearch={() => { if (selected && titleQuery.trim()) void findTitle(selected, titleQuery.trim()); }} />
            <DialogBody className='dialog-list min-h-0 flex-1 overflow-y-auto py-0'>
              {!matching && matches.length === 0 && <EmptyList>Nothing by that name</EmptyList>}
              <div role='radiogroup' aria-label='Title'>
                {matches.map((one) => {
                  const on = one.tmdb_id === match?.tmdb_id;
                  return (
                    <button key={one.tmdb_id} type='button' role='radio' aria-checked={on} onClick={() => setMatch(one)} className={cn(titleAnswer, on ? 'bg-lifted' : 'hover:bg-raised')}>
                      <TitleAnswer lead={<Mark on={on} />} poster={one.poster_url} name={one.name} year={one.year} overview={one.overview} />
                    </button>
                  );
                })}
              </div>
            </DialogBody>
            <DialogFooter>
              <Button disabled={!match || queueing || (selected?.kind === 'episode' && !identity)} onClick={() => void queueSelection()}>
                {queueing ? <Spinner /> : <Plus data-icon='inline-start' />} Queue{identity ? ` S${two(identity.season)}E${two(identity.episode)}` : ''}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

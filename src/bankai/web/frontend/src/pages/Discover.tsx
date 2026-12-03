import { useEffect, useMemo, useState } from 'react';
import { Compass, Loader2, Plus, Search as SearchIcon } from 'lucide-react';
import { toast } from '@/lib/toast';
import { api, type DiscoverItem, type PagedDiscover, type SearchResult } from '@/lib/api';
import { Tabs, TabsList, TabsTab, TabsPanel } from '@zonsh/ui';
import { Button } from '@zonsh/ui';
import { StatusTag } from '@/components/status-tag';
import { PosterCard } from '@/components/poster-card';
import { Skeleton } from '@zonsh/ui';
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from '@zonsh/ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@zonsh/ui';
import { linkAsResult, MovieSourceList, OwnMovieSource, queueGermanMovie } from '@/components/german-movie-source';
import { CATALOG_PAGE_SIZES, loadCatalogPageSize, saveCatalogPageSize, type CatalogPageSize } from '@/lib/catalog';

const PAGE_SIZE_ITEMS = CATALOG_PAGE_SIZES.map((size) => ({ value: String(size), label: `${size} per page` }));

const discoverCache = new Map<string, PagedDiscover>();
let discoverView = { kind: 'movie', page: 0 };
let serverNamesCache: Record<string, Set<string>> = {};

function discoverKey(kind: string, page: number, pageSize: number) {
  return `${kind}:${page}:${pageSize}`;
}

// Normalize a title for matching against media-server folder names:
// lowercase, drop a trailing year, strip everything but alphanumerics.
function normalizeTitle(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(?\b(19|20)\d{2}\b\)?/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export default function Discover() {
  const [kind, setKind] = useState(discoverView.kind);
  const [page, setPage] = useState(discoverView.page);
  const [pageSize, setPageSize] = useState<CatalogPageSize>(loadCatalogPageSize);
  const initial = discoverCache.get(discoverKey(discoverView.kind, discoverView.page, pageSize));
  const [items, setItems] = useState<DiscoverItem[]>(initial?.items ?? []);
  const [total, setTotal] = useState<number | null>(initial?.total ?? null);
  const [hasNext, setHasNext] = useState(initial?.has_next ?? false);
  const [loading, setLoading] = useState(!initial);
  const [configured, setConfigured] = useState(true);
  const [selected, setSelected] = useState<DiscoverItem | null>(null);
  const [season, setSeason] = useState('1');
  const [episodes, setEpisodes] = useState('');
  const [busy, setBusy] = useState(false);
  const [serverNames, setServerNames] = useState<Set<string>>(serverNamesCache[kind] ?? new Set());

  // Movie -> resolve German title -> filmpalast picker
  const [german, setGerman] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [filmResults, setFilmResults] = useState<SearchResult[]>([]);
  const [loadingFilm, setLoadingFilm] = useState(false);
  const [busyUrl, setBusyUrl] = useState<string | null>(null);
  const [directMovieUrl, setDirectMovieUrl] = useState('');

  useEffect(() => {
    discoverView = { kind, page };
    const key = discoverKey(kind, page, pageSize);
    const cached = discoverCache.get(key);
    if (cached) {
      setConfigured(cached.configured);
      setItems(cached.items);
      setTotal(cached.total);
      setHasNext(cached.has_next);
      setLoading(false);
    } else {
      setLoading(true);
    }
    let cancelled = false;
    let refreshTimer: number | undefined;
    let prefetchTimer: number | undefined;
    const refresh = () => {
      api
        .discoverTrending(kind, page, pageSize)
        .then((r) => {
          if (cancelled) return;
          discoverCache.set(key, r);
          setConfigured(r.configured);
          setItems(r.items);
          setTotal(r.total);
          setHasNext(r.has_next);
          const neighbours = [page - 1, page + 1].filter((value) => value >= 0 && (value < page || r.has_next));
          prefetchTimer = window.setTimeout(async () => {
            for (const neighbour of neighbours) {
              if (cancelled) return;
              const neighbourKey = discoverKey(kind, neighbour, pageSize);
              if (!discoverCache.has(neighbourKey)) {
                try {
                  discoverCache.set(neighbourKey, await api.discoverTrending(kind, neighbour, pageSize));
                } catch {
                  return;
                }
              }
            }
          }, 1200);
        })
        .catch((e) => toast.error(e.message))
        .finally(() => !cancelled && setLoading(false));
    };
    // Paint an existing page immediately, then refresh lazily.
    refreshTimer = window.setTimeout(refresh, cached ? 600 : 0);
    return () => {
      cancelled = true;
      if (refreshTimer) window.clearTimeout(refreshTimer);
      if (prefetchTimer) window.clearTimeout(prefetchTimer);
    };
  }, [kind, page, pageSize]);

  // Availability (working filmpalast mirror) is checked in the background, so
  // re-fetch a handful of times: verified titles gain a checkmark and ones
  // with no mirror drop out and get backfilled to keep the grid full.
  useEffect(() => {
    if (kind !== 'movie') return;
    let n = 0;
    let stop = false;
    let timer: number | undefined;
    const refreshAvailability = async () => {
      n += 1;
      try {
        const r = await api.discoverTrending(kind, page, pageSize);
        if (stop) return;
        discoverCache.set(discoverKey(kind, page, pageSize), r);
        setItems(r.items);
        const pending = r.items.filter((it) => !it.checked).length;
        if (pending > 0 && n < 3) timer = window.setTimeout(() => void refreshAvailability(), 20000);
      } catch {
        /* ignore transient errors */
      }
    };
    timer = window.setTimeout(() => void refreshAvailability(), 20000);
    return () => {
      stop = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [kind, page, pageSize]);

  // Names already present on the media server, to hide from discovery.
  useEffect(() => {
    api
      .serverContents()
      .then((r) => {
        const present = (kind === 'movie' ? r.movies : r.shows).filter((t) => t.present);
        const names = new Set(present.map((t) => normalizeTitle(t.name)));
        serverNamesCache[kind] = names;
        setServerNames(names);
      })
      .catch(() => setServerNames(new Set()));
  }, [kind]);

  const visibleItems = useMemo(() => items.filter((it) => !serverNames.has(normalizeTitle(it.name))), [items, serverNames]);
  const totalPages = total == null ? null : Math.max(1, Math.ceil(total / pageSize));

  async function openItem(item: DiscoverItem) {
    setSelected(item);
    setGerman(null);
    setDirectMovieUrl('');
    const verifiedResult: SearchResult | null =
      item.available && item.filmpalast_url
        ? {
            site: 'filmpalast',
            title: item.name,
            year: item.year,
            kind: 'movie',
            url: item.filmpalast_url,
          }
        : null;
    setFilmResults(verifiedResult ? [verifiedResult] : []);
    setSeason('1');
    setEpisodes('');
    let canonicalName = item.name;
    let sourceName = item.name;
    if (item.tmdb_id) {
      try {
        const details = await api.discoverGerman(item.tmdb_id, item.kind);
        canonicalName = details.english || canonicalName;
        sourceName = details.german || sourceName;
        setSelected((current) =>
          current
            ? {
                ...current,
                name: canonicalName,
                year: details.year || current.year,
                release_date: details.release_date || current.release_date,
              }
            : current,
        );
        if (details.german) setGerman(details.german);
      } catch (e: any) {
        toast.error(e.message);
      }
    }
    if (item.kind !== 'movie') return;
    // Movies: resolve the German title and search filmpalast so the user
    // picks the actual source (instead of blind-queuing by English name).
    setLoadingFilm(true);
    try {
      setSearchTerm(sourceName);
      const r = await api.search(sourceName, 'movie');
      const verifiedSearchResult = verifiedResult
        ? r.results.find((result) => result.url === verifiedResult.url)
        : undefined;
      const first = verifiedResult
        ? [{ ...verifiedResult, title: sourceName, release_name: verifiedSearchResult?.release_name }]
        : [];
      setFilmResults([
        ...first,
        ...r.results.filter((result) => !first.some((verified) => verified.url === result.url)),
      ]);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setLoadingFilm(false);
    }
  }

  async function reSearchMovie() {
    const term = searchTerm.trim();
    if (!term) return;
    // Accept a pasted stream link directly (no search) — recognise a URL and
    // build a single result the user can queue as-is.
    const link = linkAsResult(term, selected ?? { name: term });
    if (link) {
      setFilmResults([link]);
      return;
    }
    setLoadingFilm(true);
    try {
      const r = await api.search(term, 'movie');
      setFilmResults(r.results);
      if (r.results.length === 0) toast.info('No filmpalast match for that term');
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setLoadingFilm(false);
    }
  }

  async function queueMovie(r: SearchResult) {
    if (!selected) return;
    setBusyUrl(r.url);
    if (await queueGermanMovie(selected, german, r)) setSelected(null);
    setBusyUrl(null);
  }

  async function enqueueShow() {
    if (!selected) return;
    setBusy(true);
    try {
      const eps = episodes
        .split(',')
        .flatMap((p) => {
          const m = p.trim().match(/^(\d+)\s*-\s*(\d+)$/);
          if (m) {
            const out = [];
            for (let i = +m[1]; i <= +m[2]; i++) out.push(i);
            return out;
          }
          return p.trim() ? [Number(p.trim())] : [];
        })
        .filter((n) => !Number.isNaN(n));
      await api.queueShow({
        show: selected.name,
        season: Number(season) || 1,
        episodes: eps.length ? eps : undefined,
      });
      toast.success(`Queued ${selected.name}`);
      setSelected(null);
      setEpisodes('');
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className='space-y-6'>
      <header className='flex items-baseline gap-2'>
        <h1 className='font-heading text-3xl font-light'>Discover</h1>
        <span className='text-sm text-muted-foreground'>— Popular titles from TMDB.</span>
      </header>

      <Tabs
        value={kind}
        onValueChange={(value) => {
          setKind(value);
          setPage(0);
        }}
      >
        <TabsList>
          <TabsTab value='movie'>Movies</TabsTab>
          <TabsTab value='show'>Shows</TabsTab>
        </TabsList>

        <TabsPanel value={kind}>
          {!configured ? (
            <Empty>
              <EmptyMedia><Compass /></EmptyMedia>
              <EmptyTitle>TMDB key not configured</EmptyTitle>
              <EmptyDescription>Add your TMDB API key in Settings to browse trending titles.</EmptyDescription>
            </Empty>
          ) : loading ? (
            <div className='grid grid-cols-2 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10'>
              {Array.from({ length: Math.min(pageSize, 24) }).map((_, i) => (
                <Skeleton key={i} shape='item' className='aspect-[2/3] rounded-control' />
              ))}
            </div>
          ) : visibleItems.length === 0 ? (
            <Empty>
              <EmptyMedia><Compass /></EmptyMedia>
              <EmptyTitle>Nothing to show</EmptyTitle>
            </Empty>
          ) : (
            <div className='grid grid-cols-2 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10'>
              {visibleItems.map((it) => (
                <PosterCard hoverPlus key={`${it.kind}-${it.tmdb_id}-${it.name}`} item={it} onClick={() => openItem(it)} />
              ))}
            </div>
          )}
        </TabsPanel>
      </Tabs>

      {!loading && configured && (
        <div className='flex items-center justify-center gap-3'>
          <Button variant='secondary' disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>
            Previous
          </Button>
          <span className='font-mono text-sm tabular-nums text-foreground'>
            Page {page + 1}{totalPages ? ` of ${totalPages}` : ''}
          </span>
          <Select
            items={PAGE_SIZE_ITEMS}
            value={String(pageSize)}
            onValueChange={(value) => {
              if (!value) return;
              const next = Number(value) as CatalogPageSize;
              setPageSize(next);
              saveCatalogPageSize(next);
              setPage(0);
            }}
          >
            <SelectTrigger className='w-36 min-w-0' aria-label='Entries per page'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CATALOG_PAGE_SIZES.map((size) => (
                <SelectItem key={size} value={String(size)}>{size} per page</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant='secondary' disabled={!hasNext} onClick={() => setPage((value) => value + 1)}>
            Next
          </Button>
        </div>
      )}

      <Dialog open={!!selected} onOpenChange={(o) => !o && setSelected(null)}>
        <DialogContent size={selected?.kind === 'movie' ? 'lg' : 'default'}>
          <DialogHeader>
            <DialogTitle className='flex flex-wrap items-center gap-2'>
              {selected?.name}
              {selected?.year && <span className='font-mono text-sm font-normal tabular-nums text-muted-foreground'>({selected.year})</span>}
              {german && german !== selected?.name && <StatusTag variant='accent'>DE: {german}</StatusTag>}
            </DialogTitle>
            <DialogDescription>
              {selected?.kind === 'movie'
                ? loadingFilm
                  ? 'Searching German sources…'
                  : 'Pick a source result or paste a direct VOE / Vinovo mirror.'
                : 'Pick a season and optional episode list to queue.'}
            </DialogDescription>
          </DialogHeader>

          {selected?.kind === 'show' ? (
            <>
              <div className='grid grid-cols-2 gap-3'>
                <div className='space-y-1'>
                  <label className='text-xs text-muted-foreground'>Season</label>
                  <Input value={season} onChange={(e) => setSeason(e.target.value)} type='number' min={1} />
                </div>
                <div className='space-y-1'>
                  <label className='text-xs text-muted-foreground'>Episodes (e.g. 1-9 or blank=all)</label>
                  <Input value={episodes} onChange={(e) => setEpisodes(e.target.value)} placeholder='all' />
                </div>
              </div>
              <DialogFooter>
                <Button onClick={enqueueShow} disabled={busy}>
                  {busy ? <Loader2 className='h-4 w-4 animate-spin' /> : <Plus className='h-4 w-4' />}
                  Queue
                </Button>
              </DialogFooter>
            </>
          ) : (
            <div className='space-y-3'>
              <div className='flex flex-col gap-1'>
                <label className='text-xs text-muted-foreground'>Search German source title</label>
                <div className='flex gap-2'>
                  <Input
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && reSearchMovie()}
                    placeholder='Search the German movie title…'
                    className='flex-1'
                  />
                  <Button variant='secondary' onClick={reSearchMovie} disabled={loadingFilm || !searchTerm.trim()}>
                    {loadingFilm ? <Loader2 className='h-4 w-4 animate-spin' /> : <SearchIcon className='h-4 w-4' />}
                    Search
                  </Button>
                </div>
              </div>

              {loadingFilm ? (
                <div className='space-y-2'>
                  {Array.from({ length: 3 }).map((_, i) => (
                    <Skeleton key={i} shape='item' className='h-14' />
                  ))}
                </div>
              ) : filmResults.length === 0 ? (
                <Empty className='py-8 md:py-10'>
                  <EmptyMedia><SearchIcon /></EmptyMedia>
                  <EmptyTitle>No German source match</EmptyTitle>
                  <EmptyDescription>Try another title or use the direct German source field below.</EmptyDescription>
                </Empty>
              ) : (
                <MovieSourceList results={filmResults} busyUrl={busyUrl} verifiedUrl={selected?.filmpalast_url} onQueue={queueMovie} />
              )}

              {selected && <OwnMovieSource film={selected} value={directMovieUrl} onChange={setDirectMovieUrl} busyUrl={busyUrl} onQueue={queueMovie} />}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

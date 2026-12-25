import { useEffect, useMemo, useState } from 'react';
import { useKept } from '@/lib/kept';
import { Link } from 'react-router-dom';
import { Skeleton, ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { FindGrid, FindPager, Quiet } from '@/components/find/find-bar';
import { PageSize } from '@/components/find/page-size';
import { TitleDialog } from '@/components/find/title-dialog';
import { PosterCard } from '@/components/poster-card';
import { api, type DiscoverItem, type PagedDiscover } from '@/lib/api';
import { loadCatalogPageSize, saveCatalogPageSize, type CatalogPageSize } from '@/lib/catalog';
import { toast } from '@/lib/toast';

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
  const [kind, setKind] = useKept('discover.kind', discoverView.kind);
  const [page, setPage] = useKept('discover.page', discoverView.page);
  const [pageSize, setPageSize] = useState<CatalogPageSize>(loadCatalogPageSize);
  const initial = discoverCache.get(discoverKey(discoverView.kind, discoverView.page, pageSize));
  const [items, setItems] = useState<DiscoverItem[]>(initial?.items ?? []);
  const [total, setTotal] = useState<number | null>(initial?.total ?? null);
  const [hasNext, setHasNext] = useState(initial?.has_next ?? false);
  const [loading, setLoading] = useState(!initial);
  const [configured, setConfigured] = useState(true);
  const [selected, setSelected] = useState<DiscoverItem | null>(null);
  const [serverNames, setServerNames] = useState<Set<string>>(serverNamesCache[kind] ?? new Set());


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

  const hidden = items.length - visibleItems.length;

  return (
    <div className='flex min-h-full flex-col'>
      <div className='flex items-center gap-3'>
        <ToggleGroup aria-label='Films or shows' value={[kind]} onValueChange={(values) => { if (values[0]) { setKind(values[0]); setPage(0); } }}>
          <ToggleGroupItem value='movie'>Films</ToggleGroupItem>
          <ToggleGroupItem value='show'>Shows</ToggleGroupItem>
        </ToggleGroup>
        {hidden > 0 && <span className='font-mono text-[12.5px] text-muted-foreground'>{hidden} in the library left out</span>}
      </div>

      {!configured ? (
        <Quiet>No TMDB key. <Link to='/settings' className='text-foreground underline underline-offset-4'>Settings</Link></Quiet>
      ) : loading ? (
        <FindGrid>{Array.from({ length: Math.min(pageSize, 30) }, (_, index) => <Skeleton key={index} shape='item' className='aspect-[2/3]' />)}</FindGrid>
      ) : visibleItems.length === 0 ? (
        <Quiet>Nothing here that the library does not have.</Quiet>
      ) : (
        <FindGrid>
          {visibleItems.map((item, index) => <PosterCard key={`${item.kind}-${item.tmdb_id}-${item.name}`} item={item} onClick={() => setSelected(item)} eager={index < 12} priority={index === 0} />)}
        </FindGrid>
      )}

      {!loading && configured && (
        <FindPager page={page} pages={totalPages} hasNext={hasNext} onPage={setPage}>
          <PageSize value={pageSize} onChange={(size) => { setPageSize(size); saveCatalogPageSize(size); setPage(0); }} />
        </FindPager>
      )}
      <TitleDialog item={selected} onClose={() => setSelected(null)} />
    </div>
  );
}

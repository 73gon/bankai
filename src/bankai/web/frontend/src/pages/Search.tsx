import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { useKept } from '@/lib/kept';
import { Link } from 'react-router-dom';
import { NativeSelect, NativeSelectOption, Skeleton, Spinner, Switch, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { FindBar, FindGrid, FindPager, Quiet, useAskedQuery } from '@/components/find/find-bar';
import { PageSize } from '@/components/find/page-size';
import { TitleDialog } from '@/components/find/title-dialog';
import { PosterCard } from '@/components/poster-card';
import { api, type DiscoverItem, type DiscoverSearchBy, type PagedDiscover, type PersonSuggestion } from '@/lib/api';
import { loadCatalogPageSize, saveCatalogPageSize, type CatalogPageSize } from '@/lib/catalog';
import { toast } from '@/lib/toast';

const SEARCH_HIDE_LIBRARY_KEY = 'bankai:search-hide-library';
const searchPageCache = new Map<string, PagedDiscover>();
const FAMOUS_STUDIOS = [
  'Disney',
  'Netflix',
  'Pixar',
  'Marvel Studios',
  'Lucasfilm',
  'Warner Bros.',
  'Universal Pictures',
  'Paramount Pictures',
  'Sony Pictures',
  'Amazon Studios',
  'DreamWorks Animation',
  'A24',
  'Studio Ghibli',
] as const;

function searchCacheKey(query: string, kind: string, by: string, page: number, pageSize: number) {
  return `${kind}:${by}:${query.toLocaleLowerCase()}:${page}:${pageSize}`;
}

export default function Search() {
  // Films and shows together by default; Movie or Show narrows it (Person and Studio search are films only).
  const [kind, setKind] = useKept<'all' | 'movie' | 'show'>('search.kind', 'all');
  const [searchBy, setSearchBy] = useKept<DiscoverSearchBy>('search.searchBy', 'title');
  const [q, setQ] = useKept('search.q', '');
  const [items, setItems] = useState<DiscoverItem[]>([]);
  const [page, setPage] = useKept('search.page', 0);
  const [total, setTotal] = useState<number | null>(null);
  const [hasNext, setHasNext] = useState(false);
  const [pageSize, setPageSize] = useState<CatalogPageSize>(loadCatalogPageSize);
  const [hideLibrary, setHideLibrary] = useState(() => {
    try {
      return localStorage.getItem(SEARCH_HIDE_LIBRARY_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [loading, setLoading] = useState(false);
  const [configured, setConfigured] = useState(true);
  const debounce = useRef<number | undefined>(undefined);
  const personDebounce = useRef<number | undefined>(undefined);
  const [personSuggestions, setPersonSuggestions] = useState<PersonSuggestion[]>([]);
  const [personSuggesting, setPersonSuggesting] = useState(false);
  const [personSuggestionsOpen, setPersonSuggestionsOpen] = useState(false);
  const [personSelection, setPersonSelection] = useKept<string | null>('search.personSelection', null);
  const [activePersonIndex, setActivePersonIndex] = useState(-1);

  const [selected, setSelected] = useState<DiscoverItem | null>(null);

  // Handed over by the palette: a title, wherever the page was left.
  useAskedQuery((query) => {
    setKind('all');
    setSearchBy('title');
    setPage(0);
    setQ(query);
  });

  // Live filter from TMDB as the user types (debounced).
  useEffect(() => {
    window.clearTimeout(debounce.current);
    let cancelled = false;
    let prefetchTimer: number | undefined;
    const raw = q.trim();
    if (raw.length < 2) {
      setItems([]);
      setLoading(false);
      return;
    }
    // A standalone 4-digit number is treated as a year filter (exactly 4
    // digits — 3 or 5 don't count). The rest is the title query.
    const ym = searchBy === 'title' ? raw.match(/(?<!\d)(\d{4})(?!\d)/) : null;
    const year = ym ? parseInt(ym[1], 10) : null;
    const titleQuery = year ? raw.replace(ym![0], '').replace(/\s+/g, ' ').trim() : raw;
    const key = searchCacheKey(titleQuery || raw, kind, searchBy, page, pageSize);
    const cached = searchPageCache.get(key);
    if (cached) {
      setConfigured(cached.configured);
      setItems(year ? cached.items.filter((item) => item.year === year) : cached.items);
      setTotal(cached.total);
      setHasNext(cached.has_next);
      setLoading(false);
    } else {
      setLoading(true);
    }
    debounce.current = window.setTimeout(() => {
      api
        .discoverSearch(titleQuery || raw, kind, searchBy, page, pageSize)
        .then((r) => {
          if (cancelled) return;
          searchPageCache.set(key, r);
          setConfigured(r.configured);
          setItems(year ? r.items.filter((i) => i.year === year) : r.items);
          setTotal(r.total);
          setHasNext(r.has_next);
          const neighbours = [page - 1, page + 1].filter((value) => value >= 0 && (value < page || r.has_next));
          // Keep adjacent navigation warm, but only after the visible results
          // have painted and one request at a time. Parallel prefetch used to
          // triple the load caused by every keystroke.
          prefetchTimer = window.setTimeout(async () => {
            for (const neighbour of neighbours) {
              if (cancelled) return;
              const neighbourKey = searchCacheKey(titleQuery || raw, kind, searchBy, neighbour, pageSize);
              if (!searchPageCache.has(neighbourKey)) {
                try {
                  searchPageCache.set(neighbourKey, await api.discoverSearch(titleQuery || raw, kind, searchBy, neighbour, pageSize));
                } catch {
                  return;
                }
              }
            }
          }, 1200);
        })
        .catch((e) => {
          if (!cancelled) toast.error(e.message);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(debounce.current);
      if (prefetchTimer) window.clearTimeout(prefetchTimer);
    };
  }, [q, kind, searchBy, page, pageSize]);

  useEffect(() => {
    window.clearTimeout(personDebounce.current);
    let cancelled = false;
    const raw = q.trim();
    const selected = personSelection?.localeCompare(raw, undefined, { sensitivity: 'base' }) === 0;
    if (kind !== 'movie' || searchBy !== 'person' || raw.length < 2 || selected) {
      setPersonSuggestions([]);
      setPersonSuggesting(false);
      setPersonSuggestionsOpen(false);
      setActivePersonIndex(-1);
      return;
    }
    setPersonSuggesting(true);
    setPersonSuggestionsOpen(true);
    personDebounce.current = window.setTimeout(() => {
      api.discoverPeopleSuggest(raw)
        .then((result) => {
          if (cancelled) return;
          setPersonSuggestions(result.items);
          setPersonSuggestionsOpen(result.items.length > 0);
          setActivePersonIndex(-1);
        })
        .catch(() => {
          if (!cancelled) {
            setPersonSuggestions([]);
            setPersonSuggestionsOpen(false);
          }
        })
        .finally(() => {
          if (!cancelled) setPersonSuggesting(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(personDebounce.current);
    };
  }, [kind, personSelection, q, searchBy]);

  useEffect(() => {
    try {
      localStorage.setItem(SEARCH_HIDE_LIBRARY_KEY, String(hideLibrary));
    } catch {
      /* ignore */
    }
  }, [hideLibrary]);

  const visibleItems = hideLibrary ? items.filter((item) => !item.in_library) : items;
  const totalPages = total == null ? null : Math.max(1, Math.ceil(total / pageSize));

  function selectPerson(suggestion: PersonSuggestion) {
    setPersonSelection(suggestion.name);
    setQ(suggestion.name);
    setPage(0);
    setPersonSuggestions([]);
    setPersonSuggestionsOpen(false);
    setActivePersonIndex(-1);
  }

  function handlePersonKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (searchBy !== 'person' || personSuggestions.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPersonSuggestionsOpen(true);
      setActivePersonIndex((current) => Math.min(personSuggestions.length - 1, current + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPersonSuggestionsOpen(true);
      setActivePersonIndex((current) => current <= 0 ? personSuggestions.length - 1 : current - 1);
    } else if (event.key === 'Enter' && personSuggestionsOpen && activePersonIndex >= 0) {
      event.preventDefault();
      selectPerson(personSuggestions[activePersonIndex]);
    } else if (event.key === 'Escape') {
      setPersonSuggestionsOpen(false);
      setActivePersonIndex(-1);
    }
  }

  function change(next: { kind?: typeof kind; by?: DiscoverSearchBy }) {
    if (next.kind) {
      setKind(next.kind);
      if (next.kind !== 'movie') setSearchBy('title');
    }
    if (next.by) {
      setSearchBy(next.by);
      setPersonSelection(null);
    }
    setPersonSuggestions([]);
    setPersonSuggestionsOpen(false);
    setItems([]);
    setPage(0);
  }

  const suggesting = searchBy === 'person' && personSuggestionsOpen;
  const typed = q.trim().length >= 2;
  return (
    <div className='flex min-h-full flex-col'>
      <div className='relative z-20'>
        <FindBar
          value={q}
          onChange={(value) => { setQ(value); setPersonSelection(null); setPage(0); }}
          busy={loading}
          label='Search films and shows'
          placeholder={searchBy === 'person' ? 'Actor or director' : searchBy === 'studio' ? 'Studio' : kind === 'movie' ? 'Film, and its year' : kind === 'show' ? 'Show' : 'Film or show'}
          onKeyDown={handlePersonKeyDown}
          input={searchBy === 'person' ? {
            role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': suggesting, 'aria-controls': 'person-suggestions',
            'aria-activedescendant': activePersonIndex >= 0 ? `person-suggestion-${activePersonIndex}` : undefined,
            onBlur: () => setPersonSuggestionsOpen(false),
            onFocus: () => { if (personSuggestions.length > 0) setPersonSuggestionsOpen(true); },
          } : undefined}
          scope={(
            <ToggleGroup aria-label='Films or shows' value={[kind]} onValueChange={(values) => values[0] && change({ kind: values[0] as typeof kind })}>
              <ToggleGroupItem value='all'>All</ToggleGroupItem>
              <ToggleGroupItem value='movie'>Films</ToggleGroupItem>
              <ToggleGroupItem value='show'>Shows</ToggleGroupItem>
            </ToggleGroup>
          )}
        >
          {kind === 'movie' && (
            <ToggleGroup aria-label='Search films by' value={[searchBy]} onValueChange={(values) => values[0] && change({ by: values[0] as DiscoverSearchBy })}>
              <ToggleGroupItem value='title'>Title</ToggleGroupItem>
              <ToggleGroupItem value='person'>Person</ToggleGroupItem>
              <ToggleGroupItem value='studio'>Studio</ToggleGroupItem>
            </ToggleGroup>
          )}
          {kind === 'movie' && searchBy === 'studio' && (
            <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={(FAMOUS_STUDIOS as readonly string[]).includes(q) ? q : ''} onChange={(event) => { if (event.target.value) { setQ(event.target.value); setPage(0); } }} aria-label='A studio'>
              <NativeSelectOption value=''>Studios</NativeSelectOption>
              {FAMOUS_STUDIOS.map((studio) => <NativeSelectOption key={studio} value={studio}>{studio}</NativeSelectOption>)}
            </NativeSelect>
          )}
          <label className='flex cursor-pointer items-center gap-2 whitespace-nowrap py-1 text-[13px] text-foreground-soft'>
            <Switch checked={hideLibrary} onCheckedChange={(checked) => setHideLibrary(checked)} aria-label='Leave out what the library has' />
            Only new to the library
          </label>
          {typed && !loading && total != null && <span className='ml-auto font-mono text-[12.5px] text-muted-foreground'>{total.toLocaleString('en')} found</span>}
        </FindBar>
        {suggesting && (
          <div id='person-suggestions' role='listbox' aria-label='People' className='absolute left-0 top-12 mt-px w-80 rounded-lg border border-field-edge bg-popover py-1 shadow-[0_10px_40px_rgb(0_0_0/0.3)]'>
            {personSuggesting && personSuggestions.length === 0 && <span className='flex px-3 py-1.5'><Spinner className='size-4' /></span>}
            {personSuggestions.map((suggestion, index) => (
              <button
                key={`${suggestion.tmdb_id ?? 'name'}-${suggestion.name}`}
                id={`person-suggestion-${index}`}
                type='button'
                role='option'
                aria-selected={index === activePersonIndex}
                tabIndex={-1}
                // Before the field's blur closes the list.
                onMouseDown={(event) => { event.preventDefault(); selectPerson(suggestion); }}
                onMouseEnter={() => setActivePersonIndex(index)}
                className={cn('block w-full cursor-pointer truncate px-3 py-1.5 text-left', index === activePersonIndex && 'bg-lifted')}
              >
                {suggestion.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {!configured ? (
        <Quiet>No TMDB key. <Link to='/settings' className='text-foreground underline underline-offset-4'>Settings</Link></Quiet>
      ) : !typed ? null : loading && items.length === 0 ? (
        <FindGrid>{Array.from({ length: 20 }, (_, index) => <Skeleton key={index} shape='item' className='aspect-[2/3]' />)}</FindGrid>
      ) : visibleItems.length === 0 ? (
        <Quiet>{hideLibrary && items.length > 0 ? `All ${items.length} are in the library.` : 'Nothing found.'}</Quiet>
      ) : (
        <FindGrid>
          {visibleItems.map((item, index) => (
            <PosterCard key={`${item.kind}-${item.tmdb_id}-${item.name}`} item={item} onClick={() => setSelected(item)} priority={index === 0} eager={index < 12} showKind={kind === 'all'} />
          ))}
        </FindGrid>
      )}

      {typed && !loading && visibleItems.length > 0 && (
        <FindPager page={page} pages={totalPages} hasNext={hasNext} onPage={setPage}>
          <PageSize value={pageSize} onChange={(size) => { setPageSize(size); saveCatalogPageSize(size); setPage(0); }} />
        </FindPager>
      )}
      <TitleDialog item={selected} onClose={() => setSelected(null)} />
    </div>
  );
}

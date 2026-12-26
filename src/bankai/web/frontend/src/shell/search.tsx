import { Suspense, lazy, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Search } from '@/icons';
import { Spinner, cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { api, pagePaths, recall, type AniListAnime, type AnimeLibraryShow, type DiscoverItem, type MangaLibrary, type MasMovie, type MasShow } from '@/lib/api';
import { KIND, NAV, type Icon, type Kind } from '@/shell/places';
const TitleDialog = lazy(() => import('@/components/find/title-dialog').then((module) => ({ default: module.TitleDialog })));

interface Hit {
  id: string;
  group: string;
  name: string;
  note?: string;
  /** Also found by. */
  also?: string;
  to?: string;
  get?: DiscoverItem;
  kind?: Kind;
  poster?: string | null;
  icon?: Icon;
  ink?: string;
}

const plain = (text: string) => text.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const q = encodeURIComponent;

function owned(): Hit[] {
  const anime = recall<{ shows: AnimeLibraryShow[] }>(pagePaths.animeLibrary)?.shows ?? [];
  const mas = recall<{ movies: MasMovie[]; shows: MasShow[] }>(pagePaths.masLibrary);
  const manga = recall<MangaLibrary>(pagePaths.mangaLibrary)?.series ?? [];
  const group = 'In the library';
  return [
    ...(mas?.movies ?? []).map((row): Hit => ({ id: 'f' + row.key, group, kind: 'film', name: row.title, note: row.year ? String(row.year) : undefined, to: '/mas/library?movie=' + q(row.key), poster: row.poster_url })),
    ...(mas?.shows ?? []).map((row): Hit => ({ id: 's' + row.key, group, kind: 'show', name: row.title, note: row.year ? String(row.year) : undefined, to: '/mas/library?show=' + q(row.key), poster: row.poster_url })),
    ...anime.map((row): Hit => ({ id: 'a' + row.key, group, kind: 'anime', name: row.title, also: row.source_title ?? undefined, note: row.year ? String(row.year) : undefined, to: '/a/library?show=' + q(row.key), poster: row.poster_url })),
    ...manga.map((row): Hit => ({ id: 'm' + row.anilist_id, group, kind: 'manga', name: row.name ?? row.romaji ?? '?', also: row.romaji ?? undefined, note: row.owned || undefined, to: '/m/library?series=' + row.anilist_id, poster: row.cover })),
  ];
}

const PAGES: Hit[] = NAV.flatMap((group) => group.entries.flatMap((entry) => (entry.tabs ?? [entry]).map((tab, index): Hit => ({
  id: 'p' + tab.to, group: 'Pages', to: tab.to, icon: entry.icon, ink: entry.ink, also: [group.label, entry.also].filter(Boolean).join(' '),
  name: index === 0 ? entry.label : `${entry.label}: ${tab.label}`, note: group.label,
}))));

/** How well a name answers what was typed: its start, then a word's start, then anywhere; every word has to be in it. */
function score(hit: Hit, words: string[], text: string): number {
  const name = plain(hit.name);
  const all = `${name} ${plain(hit.also ?? '')} ${plain(hit.note ?? '')}`;
  if (!words.every((word) => all.includes(word))) return 0;
  if (name === text) return 100;
  if (name.startsWith(text)) return 80 - Math.min(20, name.length / 10);
  if (name.includes(' ' + text)) return 50;
  return name.includes(text) ? 30 : 10;
}

/** What could be added: TMDB's films and shows, AniList's anime. Asked once typing rests; what is owned already is above. */
function useOutside(text: string, have: Hit[]): { hits: Hit[]; busy: boolean } {
  const [found, setFound] = useState<{ text: string; titles: DiscoverItem[]; anime: AniListAnime[] }>({ text: '', titles: [], anime: [] });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (text.length < 3) { setBusy(false); return; }
    let alive = true;
    setBusy(true);
    const timer = window.setTimeout(() => {
      let open = 2;
      const done = () => { open -= 1; if (alive && open === 0) setBusy(false); };
      const put = (part: Partial<typeof found>) => { if (alive) setFound((old) => ({ ...(old.text === text ? old : { titles: [], anime: [] }), ...part, text })); };
      api.discoverSearch(text, 'all', 'title', 0, 12).then((answer) => put({ titles: answer.items }), () => undefined).finally(done);
      api.anilistSearch(text).then((answer) => put({ anime: answer.items }), () => undefined).finally(done);
    }, 350);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [text]);
  const hits = useMemo(() => {
    if (text.length < 3) return [];
    const names = new Set(have.map((hit) => plain(hit.name) + (hit.kind === 'anime' ? 'a' : '')));
    return [
      ...found.titles.filter((item) => !item.in_library).slice(0, 7).map((item): Hit => ({
        id: `t${item.kind}${item.tmdb_id}`, group: 'Add', kind: item.kind === 'movie' ? 'film' : 'show', name: item.name, note: item.year ? String(item.year) : undefined, poster: item.poster_url, get: item,
      })),
      ...found.anime.filter((item) => !names.has(plain(item.name ?? '') + 'a')).slice(0, 5).map((item): Hit => ({
        id: 'l' + item.anilist_id, group: 'Add', kind: 'anime', name: item.name ?? item.romaji ?? '?', note: [item.year, item.format === 'MOVIE' ? 'film' : null].filter(Boolean).join(' '), poster: item.cover, to: '/a/search?q=' + q(item.romaji ?? item.name ?? ''),
      })),
    ];
  }, [found, have, text]);
  return { hits, busy };
}

/**
 * The one search: what the library has, what could be added, any page, and the same words handed to the release
 * searches. / or Ctrl+K from anywhere. Nothing moves when it opens: it is opened too often to be waited for.
 */
export function SearchAll({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [getting, setGetting] = useState<DiscoverItem | null>(null);
  return (
    <>
      {open && <SearchField onClose={onClose} onGet={(item) => { onClose(); setGetting(item); }} />}
      {getting && <Suspense fallback={null}><TitleDialog item={getting} onClose={() => setGetting(null)} /></Suspense>}
    </>
  );
}

function SearchField({ onClose, onGet }: { onClose: () => void; onGet: (item: DiscoverItem) => void }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const [have, setHave] = useState<Hit[]>(owned);
  const list = useRef<HTMLDivElement>(null);
  const words = text.trim();
  const typed = useDeferredValue(plain(words));
  const outside = useOutside(words, have);

  // A library this browser has not seen yet is asked for once.
  useEffect(() => {
    let alive = true;
    const asks: Array<() => Promise<unknown>> = [];
    if (!recall(pagePaths.masLibrary)) asks.push(() => api.masLibrary(true));
    if (!recall(pagePaths.animeLibrary)) asks.push(() => api.animeLibrary());
    if (!recall(pagePaths.mangaLibrary)) asks.push(() => api.mangaLibrary());
    for (const ask of asks) void ask().then(() => { if (alive) setHave(owned()); }, () => undefined);
    return () => { alive = false; };
  }, []);

  const hits = useMemo<Hit[]>(() => {
    if (!typed) return PAGES;
    const parts = typed.split(/\s+/);
    const best = (from: Hit[], most: number) => from
      .map((hit) => [score(hit, parts, typed), hit] as const)
      .filter(([points]) => points > 0)
      .sort((a, b) => b[0] - a[0])
      .slice(0, most)
      .map(([, hit]) => hit);
    const releases = 'Releases';
    return [
      ...best(have, 8),
      ...outside.hits,
      ...best(PAGES, 4),
      { id: 'r1', group: releases, name: `Torrents for “${words}”`, icon: KIND.film.icon, ink: KIND.film.ink, to: '/mas/torrents?q=' + q(words) },
      { id: 'r2', group: releases, name: `Anime releases for “${words}”`, icon: KIND.anime.icon, ink: KIND.anime.ink, to: '/a/search?q=' + q(words) },
      { id: 'r3', group: releases, name: `Manga releases for “${words}”`, icon: KIND.manga.icon, ink: KIND.manga.ink, to: '/m/search?q=' + q(words) },
      { id: 'r4', group: releases, name: `“${words}” in the films & shows inbox`, icon: KIND.film.icon, ink: KIND.film.ink, to: '/mas/review?q=' + q(words) },
    ];
  }, [typed, words, have, outside.hits]);

  const chosen = Math.min(at, hits.length - 1);
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [chosen]);

  function go(hit: Hit | undefined) {
    if (!hit) return;
    if (hit.get) { onGet(hit.get); return; }
    onClose();
    if (hit.to) navigate(hit.to);
  }
  function key(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') setAt(Math.min(hits.length - 1, chosen + 1));
    else if (event.key === 'ArrowUp') setAt(Math.max(0, chosen - 1));
    else if (event.key === 'Enter') go(hits[chosen]);
    else if (event.key === 'Escape') onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className='fixed inset-0 z-[100] flex justify-center bg-[oklch(0_0_0/45%)] px-3 pt-[9vh]' onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div role='dialog' aria-modal='true' aria-label='Search' onKeyDown={key} className='flex h-fit max-h-[76vh] w-full max-w-[44rem] flex-col overflow-hidden rounded-sheet border border-field-edge bg-popover shadow-overlay'>
        <div className='flex items-center gap-3 border-b border-border px-4 has-[input:focus]:border-mark'>
          <span className='flex w-7 shrink-0 justify-center'>{outside.busy ? <Spinner className='size-5' /> : <Search className='size-5 text-muted-foreground' />}</span>
          <input
            autoFocus
            value={text}
            onChange={(event) => { setText(event.target.value); setAt(0); }}
            placeholder='Find or add anything'
            aria-label='Find or add anything'
            role='combobox'
            aria-expanded='true'
            aria-controls='search-list'
            aria-activedescendant={hits[chosen] ? 'hit-' + chosen : undefined}
            autoComplete='off'
            spellCheck={false}
            className='h-14 w-full bg-transparent text-17 outline-none placeholder:text-muted-foreground'
          />
        </div>
        <div ref={list} id='search-list' role='listbox' className='min-h-0 overflow-y-auto p-1.5'>
          {hits.map((hit, index) => {
            const Glyph = hit.kind ? KIND[hit.kind].icon : hit.icon;
            return (
              <div key={hit.id}>
                {hit.group !== hits[index - 1]?.group && <p className='eyebrow px-2.5 pb-1 pt-2.5'>{hit.group}</p>}
                <button
                  id={'hit-' + index}
                  type='button'
                  role='option'
                  aria-selected={index === chosen}
                  tabIndex={-1}
                  onPointerMove={() => { if (index !== chosen) setAt(index); }}
                  onClick={() => go(hit)}
                  className={cn('flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 text-left', hit.kind ? 'py-1' : 'py-1.5', index === chosen && 'bg-lifted')}
                >
                  {hit.kind && <AnimePoster url={hit.poster} title={hit.name} className='w-7 shrink-0 rounded-cover' />}
                  {!hit.kind && Glyph && <span className='flex w-7 shrink-0 justify-center'><Glyph className={cn('size-[18px]', hit.ink ?? 'text-muted-foreground')} /></span>}
                  <span className='min-w-0 truncate'>{hit.name}</span>
                  {hit.note && <span className='shrink-0 text-12 text-muted-foreground'>{hit.note}</span>}
                  <span className='ml-auto flex shrink-0 items-center gap-3 text-12 text-muted-foreground'>
                    {hit.kind && Glyph && <span className='flex items-center gap-1.5'><Glyph className={cn('size-4', KIND[hit.kind].ink)} /><span className='w-10'>{KIND[hit.kind].label}</span></span>}
                    {hit.group === 'Add' && <Plus className='size-4 text-foreground' />}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

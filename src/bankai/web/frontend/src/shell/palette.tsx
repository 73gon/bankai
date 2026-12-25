import { useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { CornerDownLeft, Search } from 'lucide-react';
import { cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { api, pagePaths, recall, type AnimeLibraryShow, type MangaLibrary, type MasMovie, type MasShow } from '@/lib/api';
import { PLACES } from '@/shell/places';

interface Entry {
  id: string;
  group: string;
  name: string;
  /** Beside the name: the year, the place a page is in. */
  note?: string;
  /** Also found by. */
  also?: string;
  to: string;
  poster?: string | null;
  kanji?: string;
}

const plain = (text: string) => text.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

function libraryEntries(): Entry[] {
  const anime = recall<{ shows: AnimeLibraryShow[] }>(pagePaths.animeLibrary)?.shows ?? [];
  const mas = recall<{ movies: MasMovie[]; shows: MasShow[] }>(pagePaths.masLibrary);
  const manga = recall<MangaLibrary>(pagePaths.mangaLibrary)?.series ?? [];
  const q = encodeURIComponent;
  return [
    ...(mas?.movies ?? []).map((row) => ({ id: 'f:' + row.key, group: 'Films', name: row.title, note: row.year ? String(row.year) : undefined, to: '/mas/library?movie=' + q(row.key), poster: row.poster_url })),
    ...(mas?.shows ?? []).map((row) => ({ id: 's:' + row.key, group: 'Shows', name: row.title, note: row.year ? String(row.year) : undefined, to: '/mas/library?show=' + q(row.key), poster: row.poster_url })),
    ...anime.map((row) => ({ id: 'a:' + row.key, group: 'Anime', name: row.title, also: row.source_title ?? undefined, note: row.year ? String(row.year) : undefined, to: '/a/library?show=' + q(row.key), poster: row.poster_url })),
    ...manga.map((row) => ({ id: 'm:' + row.anilist_id, group: 'Manga', name: row.name ?? row.romaji ?? '?', also: row.romaji ?? undefined, note: row.owned || undefined, to: '/m/library?series=' + row.anilist_id, poster: row.cover })),
  ];
}

const PAGE_ENTRIES: Entry[] = PLACES.flatMap((place) => place.pages.map((page) => ({
  id: 'p:' + page.to, group: 'Go to', name: place.pages.length > 1 ? `${place.label} · ${page.label}` : page.label, to: page.to, kanji: place.kanji,
})));

/** How well a name answers what was typed: its start first, then the start of a word, then anywhere; every word must be in it. */
function score(entry: Entry, words: string[], text: string): number {
  const name = plain(entry.name);
  const all = name + ' ' + plain(entry.also ?? '') + ' ' + (entry.note ?? '');
  if (!words.every((word) => all.includes(word))) return 0;
  if (name === text) return 100;
  if (name.startsWith(text)) return 80 - Math.min(20, name.length / 10);
  if (name.includes(' ' + text)) return 50;
  return name.includes(text) ? 30 : 10;
}

/**
 * Everything by typing: any page, any title of the three libraries, and the same words handed to a search outside.
 * Opened with / or Ctrl+K from anywhere. No animation: it is opened too often to be waited for.
 */
export function Palette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const [titles, setTitles] = useState<Entry[]>(libraryEntries);
  const list = useRef<HTMLDivElement>(null);
  const typed = useDeferredValue(plain(text.trim()));

  // A library this browser has not seen yet is asked for once.
  useEffect(() => {
    let alive = true;
    const missing = [
      recall(pagePaths.masLibrary) ? null : () => api.masLibrary(true),
      recall(pagePaths.animeLibrary) ? null : () => api.animeLibrary(),
      recall(pagePaths.mangaLibrary) ? null : () => api.mangaLibrary(),
    ].filter((ask) => ask !== null);
    for (const ask of missing) void ask().then(() => { if (alive) setTitles(libraryEntries()); }, () => undefined);
    return () => { alive = false; };
  }, []);

  const shown = useMemo<Entry[]>(() => {
    if (!typed) return PAGE_ENTRIES;
    const words = typed.split(/\s+/);
    const best = (from: Entry[], most: number) => from
      .map((entry) => [score(entry, words, typed), entry] as const)
      .filter(([points]) => points > 0)
      .sort((a, b) => b[0] - a[0])
      .slice(0, most)
      .map(([, entry]) => entry);
    const found = best(titles, 24);
    const q = encodeURIComponent(text.trim());
    const outside: Entry[] = [
      { id: 'o:mas', group: 'Search outside', name: 'Films & Shows', to: '/mas/search?q=' + q, kanji: '探' },
      { id: 'o:tor', group: 'Search outside', name: 'Torrents', to: '/mas/torrents?q=' + q, kanji: '探' },
      { id: 'o:ani', group: 'Search outside', name: 'Anime releases', to: '/a/search?q=' + q, kanji: '探' },
      { id: 'o:man', group: 'Search outside', name: 'Manga releases', to: '/m/search?q=' + q, kanji: '探' },
      { id: 'o:rev', group: 'Search outside', name: 'Waiting films & shows', to: '/mas/review?q=' + q, kanji: '審' },
    ];
    // Grouped, the group with the best answer first.
    const groups = [...new Set(found.map((entry) => entry.group))];
    return [...groups.flatMap((group) => found.filter((entry) => entry.group === group).slice(0, 8)), ...best(PAGE_ENTRIES, 4), ...outside];
  }, [typed, titles, text]);

  const chosen = Math.min(at, shown.length - 1);
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [chosen]);

  function go(entry: Entry | undefined) {
    if (!entry) return;
    onClose();
    navigate(entry.to);
  }
  function key(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') setAt(Math.min(shown.length - 1, chosen + 1));
    else if (event.key === 'ArrowUp') setAt(Math.max(0, chosen - 1));
    else if (event.key === 'Enter') go(shown[chosen]);
    else if (event.key === 'Escape') onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className='fixed inset-0 z-[100] flex justify-center bg-background/75 px-3 pt-[11vh]' onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div role='dialog' aria-modal='true' aria-label='Go anywhere' onKeyDown={key} className='flex h-fit max-h-[72vh] w-full max-w-2xl flex-col overflow-hidden rounded-[4px] border border-field-edge bg-popover shadow-[0_24px_70px_rgb(0_0_0/0.6)]'>
        <div className='flex items-center gap-3 border-b border-border px-4'>
          <Search className='size-4 shrink-0 text-muted-foreground' aria-hidden='true' />
          <input
            autoFocus
            value={text}
            onChange={(event) => { setText(event.target.value); setAt(0); }}
            placeholder='Title or page'
            aria-label='Title or page'
            role='combobox'
            aria-expanded='true'
            aria-controls='palette-list'
            aria-activedescendant={shown[chosen] ? 'palette-' + chosen : undefined}
            className='h-13 w-full bg-transparent text-[17px] outline-none placeholder:text-muted-foreground'
          />
        </div>
        <div ref={list} id='palette-list' role='listbox' className='min-h-0 overflow-y-auto pb-2'>
          {shown.map((entry, index) => (
            <div key={entry.id}>
              {entry.group !== shown[index - 1]?.group && <p className='eyebrow px-4 pb-1 pt-3'>{entry.group === 'Search outside' ? `Search for “${text.trim()}”` : entry.group}</p>}
              <button
                id={'palette-' + index}
                type='button'
                role='option'
                aria-selected={index === chosen}
                tabIndex={-1}
                onPointerMove={() => { if (index !== chosen) setAt(index); }}
                onClick={() => go(entry)}
                className={cn('flex w-full cursor-pointer items-center gap-3 px-4 py-1.5 text-left', index === chosen && 'bg-lifted')}
              >
                {entry.kanji
                  ? <span className='font-kanji w-6 shrink-0 text-center text-[15px] text-muted-foreground' aria-hidden='true'>{entry.kanji}</span>
                  : <AnimePoster url={entry.poster} title={entry.name} className='w-6 shrink-0 rounded-[1px]' />}
                <span className='min-w-0 truncate'>{entry.name}</span>
                {entry.note && <span className='shrink-0 truncate font-mono text-[12px] text-muted-foreground'>{entry.note}</span>}
                {index === chosen && <CornerDownLeft className='ml-auto size-3.5 shrink-0 text-muted-foreground' aria-hidden='true' />}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

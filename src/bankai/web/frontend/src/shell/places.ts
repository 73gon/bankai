/**
 * Where everything is: six places, each a question, and the pages under it. The first page of a place is where it
 * leads until another of its pages was open last. Addresses never change (bookmarks, links in jobs and notes).
 */
export interface PlacePage {
  to: string;
  label: string;
  /** A key of /api/sidebar/counts. */
  count?: string;
  /** Starts a new group in the row of pages. */
  apart?: boolean;
}

export interface Place {
  id: string;
  kanji: string;
  label: string;
  pages: PlacePage[];
  /** The counts that wait for a decision, summed at the place itself. */
  waits?: string[];
}

export const PLACES: Place[] = [
  { id: 'now', kanji: '今', label: 'Now', pages: [{ to: '/dashboard', label: 'Now' }] },
  {
    id: 'decide', kanji: '審', label: 'Decide', waits: ['mas_review', 'anime_german', 'anime_review', 'manga_review'],
    pages: [
      { to: '/mas/review', label: 'Films & Shows', count: 'mas_review' },
      { to: '/a/german', label: 'German dubs', count: 'anime_german' },
      { to: '/a/review', label: 'Anime', count: 'anime_review' },
      { to: '/m/review', label: 'Manga', count: 'manga_review' },
      { to: '/a/blacklist', label: 'Anime blacklist', count: 'anime_blacklist', apart: true },
      { to: '/m/blacklist', label: 'Manga blacklist' },
    ],
  },
  {
    id: 'library', kanji: '蔵', label: 'Library',
    pages: [
      { to: '/mas/library', label: 'Films & Shows' },
      { to: '/a/library', label: 'Anime' },
      { to: '/m/library', label: 'Manga' },
      { to: '/archive', label: 'Archive', apart: true },
    ],
  },
  {
    id: 'find', kanji: '探', label: 'Find',
    pages: [
      { to: '/mas/discover', label: 'Discover' },
      { to: '/mas/search', label: 'Films & Shows' },
      { to: '/mas/torrents', label: 'Torrents' },
      { to: '/mas/filmpalast', label: 'Filmpalast' },
      { to: '/a/search', label: 'Anime', apart: true },
      { to: '/m/search', label: 'Manga' },
    ],
  },
  {
    id: 'queue', kanji: '列', label: 'Queue', waits: [],
    pages: [
      { to: '/mas/queue', label: 'Films & Shows', count: 'mas_queue' },
      { to: '/a/queue', label: 'Anime', count: 'anime_queue' },
      { to: '/qbittorrent', label: 'qBittorrent', count: 'qbittorrent' },
    ],
  },
  {
    id: 'machine', kanji: '機', label: 'Machine',
    pages: [
      { to: '/doctor', label: 'Doctor' },
      { to: '/encode', label: 'Encode' },
      { to: '/tracks', label: 'Tracks' },
      { to: '/genres', label: 'Genres' },
      { to: '/artwork-lab', label: 'Artwork' },
      { to: '/library', label: 'Folders' },
      { to: '/settings', label: 'Settings', apart: true },
      { to: '/mas/settings', label: 'Films & Shows' },
      { to: '/a/settings', label: 'Anime' },
      { to: '/m/settings', label: 'Manga' },
    ],
  },
];

export function placeOf(pathname: string): Place {
  return PLACES.find((place) => place.pages.some(({ to }) => pathname === to || pathname.startsWith(to + '/'))) ?? PLACES[0];
}

const LAST = 'bankai:place:';

/** The page of a place that was open last, or its first. */
export function lastPage(place: Place): string {
  try {
    const kept = sessionStorage.getItem(LAST + place.id);
    if (kept && place.pages.some(({ to }) => to === kept)) return kept;
  } catch { /* storage blocked: the first page */ }
  return place.pages[0].to;
}

export function keepPage(pathname: string): void {
  const place = placeOf(pathname);
  if (!place.pages.some(({ to }) => to === pathname)) return;
  try { sessionStorage.setItem(LAST + place.id, pathname); } catch { /* see lastPage */ }
}

export type Counts = Record<string, number | null | undefined>;

/** The number a place wears: what waits in it, or what its queue holds. */
export function placeCount(place: Place, counts: Counts): number {
  const keys = place.id === 'queue' ? ['mas_queue', 'anime_queue'] : place.waits ?? [];
  return keys.reduce((sum, key) => sum + (counts[key] ?? 0), 0);
}

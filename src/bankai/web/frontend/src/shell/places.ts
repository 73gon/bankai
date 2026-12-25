import type { ComponentType, SVGProps } from 'react';
import { Archive, Book, Compass, Film, Folder, Home, Images, Magnet, Scissors, Search, Settings, Shrink, Sparkles, Stethoscope, Tag, Tv, Waveform } from '@/icons';

export type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number | string }>;

/** The four kinds of thing the library holds, each with its icon and its colour everywhere. */
export type Kind = 'film' | 'show' | 'anime' | 'manga';
export const KIND: Record<Kind, { icon: Icon; ink: string; label: string }> = {
  film: { icon: Film, ink: 'text-film', label: 'Film' },
  show: { icon: Tv, ink: 'text-show', label: 'Show' },
  anime: { icon: Sparkles, ink: 'text-anime', label: 'Anime' },
  manga: { icon: Book, ink: 'text-manga', label: 'Manga' },
};

/**
 * Every page, by what one wants of it. The sidebar shows all of it at once; pages that belong to one entry are tabs
 * over the page. Addresses never change (bookmarks, links in jobs and notes).
 */
export interface NavTab {
  to: string;
  label: string;
  count?: string;
}
export interface NavEntry extends NavTab {
  icon: Icon;
  ink?: string;
  tabs?: NavTab[];
  /** Of two entries at one address, which this is (the address's own words). */
  at?: (search: URLSearchParams) => boolean;
  /** Its link goes back to the tab last open. */
  resumes?: boolean;
  /** A search finds it by these too. */
  also?: string;
}
export interface NavGroup {
  id: string;
  label?: string;
  entries: NavEntry[];
  /** Can be folded away. */
  folds?: boolean;
}

export const isShows = (search: URLSearchParams) => search.has('show') || search.has('follow') || (search.get('kind') === 'shows' && !search.has('movie'));

export const NAV: NavGroup[] = [
  { id: 'home', entries: [{ to: '/dashboard', label: 'Home', icon: Home, also: 'dashboard now start' }] },
  {
    id: 'inbox', label: 'Inbox',
    entries: [
      { to: '/mas/review', label: 'Films & shows', icon: Film, ink: 'text-film', count: 'mas_review', also: 'review' },
      { to: '/a/german', label: 'German dubs', icon: Waveform, ink: 'text-anime', count: 'anime_german', also: 'review deutsch' },
      {
        to: '/a/review', label: 'Anime', icon: Sparkles, ink: 'text-anime', count: 'anime_review', also: 'review blacklist',
        tabs: [{ to: '/a/review', label: 'Inbox', count: 'anime_review' }, { to: '/a/blacklist', label: 'Blacklist', count: 'anime_blacklist' }],
      },
      {
        to: '/m/review', label: 'Manga', icon: Book, ink: 'text-manga', count: 'manga_review', also: 'review blacklist',
        tabs: [{ to: '/m/review', label: 'Inbox', count: 'manga_review' }, { to: '/m/blacklist', label: 'Blacklist' }],
      },
    ],
  },
  {
    id: 'library', label: 'Library',
    entries: [
      { to: '/mas/library?kind=movies', label: 'Films', icon: Film, ink: 'text-film', at: (search) => !isShows(search) },
      { to: '/mas/library?kind=shows', label: 'Shows', icon: Tv, ink: 'text-show', at: isShows },
      { to: '/a/library', label: 'Anime', icon: Sparkles, ink: 'text-anime' },
      { to: '/m/library', label: 'Manga', icon: Book, ink: 'text-manga' },
      { to: '/archive', label: 'Archive', icon: Archive, also: 'torrents backup' },
    ],
  },
  {
    id: 'add', label: 'Add',
    entries: [
      { to: '/mas/discover', label: 'Discover', icon: Compass, also: 'popular trending' },
      {
        to: '/mas/search', label: 'Films & shows', icon: Search, ink: 'text-film', also: 'search torrents filmpalast', resumes: true,
        tabs: [{ to: '/mas/search', label: 'Titles' }, { to: '/mas/torrents', label: 'Torrents' }, { to: '/mas/filmpalast', label: 'Filmpalast' }],
      },
      { to: '/a/search', label: 'Anime', icon: Search, ink: 'text-anime', also: 'search nyaa erai releases' },
      { to: '/m/search', label: 'Manga', icon: Search, ink: 'text-manga', also: 'search nyaa' },
    ],
  },
  {
    id: 'downloads', label: 'Downloads',
    entries: [
      { to: '/mas/queue', label: 'Films & shows', icon: Film, ink: 'text-film', count: 'mas_queue', also: 'queue' },
      { to: '/a/queue', label: 'Anime', icon: Sparkles, ink: 'text-anime', count: 'anime_queue', also: 'queue' },
      { to: '/qbittorrent', label: 'qBittorrent', icon: Magnet, count: 'qbittorrent', also: 'torrents seeding' },
    ],
  },
  {
    id: 'upkeep', label: 'Upkeep', folds: true,
    entries: [
      { to: '/doctor', label: 'Doctor', icon: Stethoscope, also: 'problems wrong episodes duplicates' },
      { to: '/encode', label: 'Encode', icon: Shrink, also: 'hevc space' },
      { to: '/tracks', label: 'Tracks', icon: Scissors, also: 'audio subtitles languages' },
      { to: '/genres', label: 'Genres', icon: Tag, also: 'age ratings fsk' },
      { to: '/artwork-lab', label: 'Artwork', icon: Images, also: 'posters logos' },
      { to: '/library', label: 'Folders', icon: Folder, also: 'files unsorted' },
    ],
  },
  {
    id: 'settings',
    entries: [{
      to: '/settings', label: 'Settings', icon: Settings, also: 'keys password', resumes: true,
      tabs: [{ to: '/settings', label: 'General' }, { to: '/mas/settings', label: 'Films & shows' }, { to: '/a/settings', label: 'Anime' }, { to: '/m/settings', label: 'Manga' }],
    }],
  },
];

/** Which page an address is: Films and Shows share one, and are two. */
export const pageKey = (pathname: string, search: URLSearchParams): string =>
  pathname === '/mas/library' ? pathname + (isShows(search) ? '?kind=shows' : '?kind=movies') : pathname;
/** A page's address with nothing chosen on it, as the sidebar links to it. */
export const plainSearch = (key: string): string => (key.includes('?') ? key.slice(key.indexOf('?')) : '');

const path = (to: string) => to.split('?')[0];

/** The entry an address belongs to. */
export function entryOf(pathname: string, search: URLSearchParams): NavEntry | undefined {
  for (const { entries } of NAV) {
    for (const entry of entries) {
      if ((entry.tabs ?? [entry]).some((tab) => path(tab.to) === pathname) && (entry.at?.(search) ?? true)) return entry;
    }
  }
  return undefined;
}

export type Counts = Record<string, number | null | undefined>;
export const INBOX = ['mas_review', 'anime_german', 'anime_review', 'manga_review'];
export const sumOf = (counts: Counts, keys: string[]) => keys.reduce((sum, key) => sum + (counts[key] ?? 0), 0);

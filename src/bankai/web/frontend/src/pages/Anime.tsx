import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useKept } from '@/lib/kept';
import { Link, useSearchParams } from 'react-router-dom';
import { Captions, Download, ExternalLink, Link2, Magnet, Search, Volume2 } from '@/icons';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle, Drawer, DrawerContent, DrawerHeader, DrawerTitle,
  Input, Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue, Skeleton, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem,
  cn,
} from '@zonsh/ui';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { AnimePoster } from '@/components/AnimePoster';
import { FindBar, FindPager, Quiet, Seeds, useAskedQuery } from '@/components/find/find-bar';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { StatusTag } from '@/components/status-tag';
import { anilistName, anilistUrl, formatLabel } from '@/lib/anilist';
import { api, type AniListAnime, type AnimeAniListMatch, type AnimeEntry, type AnimeSearchPage, type AnimeSource } from '@/lib/api';
import { copyText } from '@/lib/clipboard';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';
import AnimeErai from '@/pages/AnimeErai';
import { Pick } from '@/components/pick';

/** What both sources filter on. Every term is matched ignoring case. */
type Common = {
  quality: string;
  publisher: string;
  titleFilters: string;
  descriptionFilters: string;
  /** As typed; empty for none. */
  minSeeders: string;
};
type NyaaFilters = Common & { category: string };
type NekobtFilters = Common & { subtitles: string[]; audio: string[]; batch: string };
/** nekobt's filters, and AnimeZ's own: its format, freeleech alone. */
type AnimezFilters = NekobtFilters & { format: string; freeleech: boolean };
type SourceView<F> = { query: string; filters: F };
/** Search's sources: the three of release rows, and Erai-raws' own listing (its own filters). */
type SearchSource = AnimeSource | 'erai';
type Saved = {
  source: SearchSource;
  nyaa: SourceView<NyaaFilters>;
  nekobt: SourceView<NekobtFilters>;
  animez: SourceView<AnimezFilters>;
  anirena: SourceView<Common>;
};

const COMMON: Common = { quality: 'all', publisher: '', titleFilters: '', descriptionFilters: '', minSeeders: '' };
const DEFAULT_SAVED: Saved = {
  source: 'nyaa',
  nyaa: { query: '', filters: { ...COMMON, category: '1_0' } },
  nekobt: { query: '', filters: { ...COMMON, subtitles: [], audio: [], batch: 'any' } },
  animez: { query: '', filters: { ...COMMON, subtitles: [], audio: [], batch: 'any', format: 'all', freeleech: false } },
  anirena: { query: '', filters: { ...COMMON } },
};
// The source, each source's search and filters: the tab opens where it was left.
const SAVED_KEY = 'bankai:anime-discover';
const OLD_FILTERS_KEY = 'bankai:anime-filters';

const CATEGORY_ITEMS = [
  { value: '1_0', label: 'All anime' },
  { value: '1_2', label: 'English-translated' },
  { value: '1_3', label: 'Non-English' },
  { value: '1_4', label: 'Raw' },
  { value: '1_1', label: 'Music video' },
];
const QUALITY_ITEMS = [
  { value: 'all', label: 'Any quality' },
  { value: '2160p', label: '2160p' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '480p', label: '480p' },
];
const BATCH_ITEMS = [
  { value: 'any', label: 'Batches and episodes' },
  { value: 'batch', label: 'Batches only' },
  { value: 'single', label: 'Single episodes' },
];
// AnimeZ's formats; all of them is every anime one (its manga and novels left out).
const FORMAT_ITEMS = [
  { value: 'all', label: 'Any format' },
  { value: 'TV', label: 'TV' },
  { value: 'TV_SHORT', label: 'TV short' },
  { value: 'MOVIE', label: 'Movie' },
  { value: 'OVA', label: 'OVA' },
  { value: 'ONA', label: 'ONA' },
  { value: 'SPECIAL', label: 'Special' },
];
const SOURCE_LABEL: Record<SearchSource, string> = { nyaa: 'Nyaa', nekobt: 'nekobt', animez: 'AnimeZ', anirena: 'AniRena', erai: 'Erai-raws' };
const SOURCES: SearchSource[] = ['nyaa', 'nekobt', 'anirena', 'animez', 'erai'];
const rowSource = (source: SearchSource): AnimeSource => (source === 'erai' ? 'nyaa' : source);

function strings(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function loadSaved(): Saved {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED_KEY) || 'null') as Partial<Saved> | null;
    // Before the two sources: Nyaa's filters alone, under their own key.
    const old = raw ? null : (JSON.parse(localStorage.getItem(OLD_FILTERS_KEY) || '{}') as Record<string, unknown>);
    const nyaa = (raw?.nyaa?.filters ?? old ?? {}) as Record<string, unknown>;
    const nekobt = (raw?.nekobt?.filters ?? {}) as Record<string, unknown>;
    const animez = (raw?.animez?.filters ?? {}) as Record<string, unknown>;
    const anirena = (raw?.anirena?.filters ?? {}) as Record<string, unknown>;
    const common = (from: Record<string, unknown>): Common => ({
      quality: text(from.quality, COMMON.quality),
      publisher: text(from.publisher, ''),
      titleFilters: text(from.titleFilters, ''),
      descriptionFilters: text(from.descriptionFilters, ''),
      minSeeders: text(from.minSeeders, ''),
    });
    return {
      source: SOURCES.includes(raw?.source as SearchSource) ? (raw!.source as SearchSource) : 'nyaa',
      nyaa: { query: text(raw?.nyaa?.query, ''), filters: { ...common(nyaa), category: text(nyaa.category, '1_0') } },
      nekobt: {
        query: text(raw?.nekobt?.query, ''),
        filters: {
          ...common(nekobt),
          subtitles: strings(nekobt.subtitles, []),
          audio: strings(nekobt.audio, []),
          batch: BATCH_ITEMS.some((item) => item.value === nekobt.batch) ? (nekobt.batch as string) : 'any',
        },
      },
      animez: {
        query: text(raw?.animez?.query, ''),
        filters: {
          ...common(animez),
          subtitles: strings(animez.subtitles, []),
          audio: strings(animez.audio, []),
          batch: BATCH_ITEMS.some((item) => item.value === animez.batch) ? (animez.batch as string) : 'any',
          format: FORMAT_ITEMS.some((item) => item.value === animez.format) ? (animez.format as string) : 'all',
          freeleech: animez.freeleech === true,
        },
      },
      anirena: { query: text(raw?.anirena?.query, ''), filters: common(anirena) },
    };
  } catch {
    return structuredClone(DEFAULT_SAVED);
  }
}

const COMMON_KEYS = Object.keys(COMMON) as (keyof Common)[];

/** ``into`` with ``from``'s search and the filters both sources have; its own filters kept. */
function shared<V extends SourceView<Common>>(from: SourceView<Common>, into: V): V {
  const filters: Common = { ...into.filters };
  for (const key of COMMON_KEYS) filters[key] = from.filters[key];
  return { ...into, query: from.query, filters };
}

function store(saved: Saved) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(saved));
  } catch {
    /* localStorage can be unavailable in locked-down browsers. */
  }
}

// Kept while the app runs: the searched view and its page, per source, and what came back.
let discoverView: Saved = loadSaved();
const pages: Record<AnimeSource, number> = { nyaa: 0, nekobt: 0, animez: 0, anirena: 0 };
const resultCache = new Map<string, AnimeSearchPage>();

type AnyFilters = NyaaFilters | NekobtFilters | AnimezFilters | Common;

function cacheKey(source: AnimeSource, view: SourceView<AnyFilters>, page: number) {
  return JSON.stringify([source, view, page]);
}

function fetchPage(source: AnimeSource, view: SourceView<AnyFilters>, page: number) {
  const f = view.filters;
  const common = {
    page,
    quality: f.quality,
    publisher: f.publisher.trim(),
    titleFilters: f.titleFilters.trim(),
    descriptionFilters: f.descriptionFilters.trim(),
    minSeeders: Math.max(0, Number.parseInt(f.minSeeders, 10) || 0) || undefined,
  };
  if (source === 'animez') {
    const z = f as AnimezFilters;
    const batch = z.batch === 'batch' ? true : z.batch === 'single' ? false : undefined;
    return api.animeSearchAnimez(view.query, {
      ...common, subtitles: z.subtitles, audio: z.audio, batch,
      formats: z.format === 'all' ? undefined : [z.format], freeleech: z.freeleech,
    });
  }
  if (source === 'anirena') {
    const { descriptionFilters: _unused, ...rest } = common;
    return api.animeSearchAnirena(view.query, rest);
  }
  if (source === 'nekobt') {
    const n = f as NekobtFilters;
    const batch = n.batch === 'batch' ? true : n.batch === 'single' ? false : undefined;
    return api.animeSearchNekobt(view.query, { ...common, subtitles: n.subtitles, audio: n.audio, batch });
  }
  return api.animeSearch(view.query, { ...common, category: (f as NyaaFilters).category });
}

// A language code as nekobt writes it (de, pt-br, es-419), in words.
const languageNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

function languageName(code: string): string {
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Episode numbers as runs: [1, 2, 3, 5] -> "E01–E03, E05". */
function episodeRuns(numbers: number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const runs: string[] = [];
  const label = (n: number) => 'E' + String(n).padStart(2, '0');
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    runs.push(j > i ? `${label(sorted[i])}–${label(sorted[j])}` : label(sorted[i]));
    i = j;
  }
  return runs.join(', ');
}

// Matroska's language codes as the two-letter ones shown (and named by Intl).
const TWO_LETTER: Record<string, string> = {
  ger: 'de', eng: 'en', jpn: 'ja', fre: 'fr', spa: 'es', ita: 'it', por: 'pt', rus: 'ru', ara: 'ar', chi: 'zh',
  kor: 'ko', pol: 'pl', tur: 'tr', dut: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', cze: 'cs', hun: 'hu',
  gre: 'el', heb: 'he', hin: 'hi', tha: 'th', vie: 'vi', ind: 'id', may: 'ms', ukr: 'uk', rum: 'ro',
};
// Shown first and always by name; the rest of a long subtitle list is counted.
const FIRST_LANGUAGES = ['ger', 'eng', 'jpn'];

function shortLanguage(code: string): string {
  return (TWO_LETTER[code] ?? code).toUpperCase();
}

function longLanguage(code: string): string {
  return languageName(TWO_LETTER[code] ?? code);
}

/** "JA", "EN DE 12/28 +13": a language short, with how many episodes have it when not all do. */
function languageList(counts: Record<string, number>, read: number, limit: number) {
  const codes = Object.keys(counts).sort((a, b) => {
    const rank = (code: string) => (FIRST_LANGUAGES.includes(code) ? FIRST_LANGUAGES.indexOf(code) : 99);
    return rank(a) - rank(b) || counts[b] - counts[a];
  });
  const shown = codes.slice(0, limit).map((code) => (counts[code] < read ? `${shortLanguage(code)} ${counts[code]}/${read}` : shortLanguage(code)));
  const rest = codes.length - limit;
  return { text: shown.join(' ') + (rest > 0 ? ` +${rest}` : ''), title: codes.map((code) => `${longLanguage(code)} ${counts[code]}/${read}`).join(', ') };
}

/** What the library has of a row's release (its one episode, or of a batch its entry's episodes),
 *  those episodes' audio and subtitle languages, and the German the release would add to them. */
function LibraryTags({ match, column = false }: { match: AnimeAniListMatch | null; column?: boolean }) {
  const owned = match?.owned ?? [];
  if (!match || !owned.length) return null;
  if (match.episode != null && !owned.includes(match.episode)) return null;
  const single = match.episode != null;
  const all = !single && match.episodes != null && owned.length >= match.episodes;
  const title = single
    ? 'In the library: a download leaves it out'
    : `In the library: ${episodeRuns(owned)}. A download leaves them out`;
  const langs = match.languages;
  const audio = langs?.read ? languageList(langs.audio, langs.read, 3) : null;
  const subtitles = langs?.read ? languageList(langs.subtitles, langs.read, 2) : null;
  const gainTitle = (gain: NonNullable<AnimeAniListMatch['gains']>[number]) =>
    `This release has ${longLanguage(gain.language)} ${gain.kind === 'audio' ? 'audio' : 'subtitles'}; ${gain.episodes} of your ${gain.of} episode${gain.of === 1 ? '' : 's'} have none. Swap them with Replace in the library`;
  // Under 96rem a column of them left a release's name 0px: the languages are then said by the tag.
  const roomy = column ? 'max-2xl:hidden' : undefined;
  const said = [title, audio?.text && 'Audio: ' + audio.title, subtitles?.text && 'Subtitles: ' + subtitles.title].filter(Boolean).join('. ');
  return (
    <span className='flex items-center gap-1'>
      <StatusTag variant={single || all ? 'success' : 'secondary'} title={said}>
        {single || all ? 'Have it' : `Have ${owned.length}${match.episodes ? `/${match.episodes}` : ''}`}
      </StatusTag>
      {audio?.text && <StatusTag variant='muted' className={roomy} title={`Audio in your episodes: ${audio.title}`}><Volume2 />{audio.text}</StatusTag>}
      {subtitles?.text && <StatusTag variant='muted' className={roomy} title={`Subtitles in your episodes: ${subtitles.title}`}><Captions />{subtitles.text}</StatusTag>}
      {(match.gains ?? []).map((gain) => (
        <StatusTag key={gain.kind + gain.language} variant='warning' title={gainTitle(gain)}>
          + {longLanguage(gain.language)} {gain.kind === 'audio' ? 'audio' : 'subs'}
        </StatusTag>
      ))}
    </span>
  );
}

/** The AniList entry a download is filed under, however it was chosen. */
type Chosen = {
  anilist_id: number;
  /** How it is shown: English, else romaji. */
  name: string;
  /** The romanised title, as releases are named. */
  romaji: string | null;
  year: number | null;
  /** AniList's format: TV, MOVIE, OVA, ... */
  format: string | null;
  cover: string | null;
};

/** The entry told from a release's title. */
function fromMatch(match: AnimeAniListMatch): Chosen {
  return {
    anilist_id: match.anilist_id,
    name: match.name || match.title,
    romaji: match.title,
    year: match.year ?? null,
    format: match.format ?? null,
    cover: match.cover,
  };
}

/** The entry picked by hand. */
function fromPick(anime: AniListAnime): Chosen {
  return {
    anilist_id: anime.anilist_id,
    name: anilistName(anime),
    romaji: anime.romaji,
    year: anime.year,
    format: anime.format,
    cover: anime.cover,
  };
}

function isMovie(format: string | null | undefined) {
  return (format ?? '').toUpperCase() === 'MOVIE';
}

type SortKey = 'quality' | 'seeders' | 'leechers' | 'size' | 'uploaded';
// The first click already gives the answer wanted most: the best, most, largest, newest.
const FIRST_DIR: Record<SortKey, SortDir> = { quality: 'desc', seeders: 'desc', leechers: 'desc', size: 'desc', uploaded: 'desc' };
const QUALITY_RANK: Record<string, number> = { '2160p': 4, '1080p': 3, '720p': 2, '480p': 1 };

function uploadedAt(entry: AnimeEntry): number {
  return entry.published_at ? Date.parse(entry.published_at) || 0 : 0;
}

function sorted(items: AnimeEntry[], sort: SortState<SortKey>): AnimeEntry[] {
  const value = (entry: AnimeEntry): number => {
    switch (sort.key) {
      case 'quality': return (QUALITY_RANK[entry.quality ?? ''] ?? 0) * 1e7 + entry.seeders;
      case 'leechers': return entry.leechers;
      case 'size': return entry.size_bytes;
      case 'uploaded': return uploadedAt(entry);
      default: return entry.seeders;
    }
  };
  const factor = sort.dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => (value(a) - value(b)) * factor);
}

/** The release groups from the anime settings, or any name typed by hand. */
function PublisherField({ value, onChange, publishers }: { value: string; onChange: (value: string, now: boolean) => void; publishers: string[] }) {
  // "Other…" chosen: a name typed by hand, not one of the saved groups.
  const [other, setOther] = useState(false);
  const typed = value.trim();
  const saved = publishers.find((name) => name.toLowerCase() === typed.toLowerCase());
  const choice = other ? '__other' : !typed ? '__any' : saved ?? '__other';
  const items = [
    { value: '__any', label: 'Any publisher' },
    ...publishers.map((name) => ({ value: name, label: name })),
    { value: '__other', label: 'Other…' },
  ];
  return (
    <span className='flex gap-1.5'>
      <SimpleSelect label='Publisher' items={items} value={choice} onChange={(next) => {
        setOther(next === '__other');
        onChange(next === '__any' || next === '__other' ? '' : next, next !== '__other');
      }} />
      {choice === '__other' && (
        <Input
          autoFocus={other}
          value={value}
          onChange={(event) => onChange(event.target.value, false)}
          onKeyDown={(event) => { if (event.key === 'Enter') onChange(value, true); }}
          placeholder='Release group'
          aria-label='Publisher by name'
          size='sm'
          className='w-36'
        />
      )}
    </span>
  );
}

/** Several languages, any of which will do. */
function LanguagesField({ label, value, onChange, languages }: { label: string; value: string[]; onChange: (value: string[]) => void; languages: string[] }) {
  // A language kept from an earlier search stays choosable after Settings dropped it.
  const codes = [...new Set([...languages, ...value])];
  const items = codes.map((code) => ({ value: code, label: languageName(code) }));
  return (
    <Select multiple items={items} value={value} onValueChange={(next) => onChange((next as string[] | null) ?? [])}>
      <SelectTrigger size='sm' aria-label={label} className='w-auto min-w-0'>
        <SelectValue>
          {(chosen: string[]) => chosen?.length ? `${chosen.map(languageName).join(', ')} ${label}` : `Any ${label}`}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label} <span className='font-mono text-12 text-muted-foreground'>{item.value}</span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function SimpleSelect({ label, items, value, onChange }: { label: string; items: { value: string; label: string }[]; value: string; onChange: (value: string) => void }) {
  return (
    <Pick label={label} value={value} items={items.map((item) => [item.value, item.label] as const)} onChange={onChange} />
  );
}

const MARKDOWN = {
  h1: (props: any) => <h1 className='text-14' {...props} />,
  h2: (props: any) => <h2 className='text-14' {...props} />,
  h3: (props: any) => <h3 className='text-14' {...props} />,
  p: (props: any) => <p className='whitespace-pre-wrap' {...props} />,
  a: (props: any) => <a className='text-info underline underline-offset-4' target='_blank' rel='noreferrer' {...props} />,
  ul: (props: any) => <ul className='list-disc pl-5' {...props} />,
  ol: (props: any) => <ol className='list-decimal pl-5' {...props} />,
  img: (props: any) => <img className='inline-block max-h-64 max-w-full' loading='lazy' {...props} />,
  table: (props: any) => <table className='w-full border-collapse text-left text-12' {...props} />,
  th: (props: any) => <th className='border border-border bg-control-surface px-3 py-2 font-medium' {...props} />,
  td: (props: any) => <td className='border border-border px-3 py-2 align-top' {...props} />,
};

/** A release's description, from the bottom: loaded when opened. */
function DescriptionDrawer({ entry, onClose }: { entry: AnimeEntry | null; onClose: () => void }) {
  const [body, setBody] = useState<string | null>(null);
  useEffect(() => {
    if (!entry) return;
    setBody(null);
    let cancelled = false;
    const load = entry.source === 'nekobt'
      ? api.nekobtDescription(String(entry.id)).then((result) => result.description)
      : entry.source === 'animez'
        ? api.animezDescription(String(entry.id)).then((result) => result.description)
      : entry.source === 'anirena'
        ? api.anirenaDescription(String(entry.id)).then((result) => result.description)
        : api.animeDetail(entry.detail_url).then((result) => result.description);
    load
      .then((value) => !cancelled && setBody(value || 'No description.'))
      .catch((error: any) => {
        if (cancelled) return;
        toast.error(error.message);
        onClose();
      });
    return () => {
      cancelled = true;
    };
  }, [entry]);
  return (
    <Drawer side='bottom' open={entry !== null} onOpenChange={(open) => !open && onClose()}>
      <DrawerContent size='full' className='max-h-[85vh] bg-card! bg-none!'>
        <DrawerHeader>
          <DrawerTitle><span className='block break-words font-mono text-14 font-semibold'>{entry?.title}</span></DrawerTitle>
        </DrawerHeader>
        <div className='flex w-full max-w-5xl min-h-0 flex-col gap-3 overflow-auto px-6 pb-4 text-13 leading-relaxed'>
          {body === null ? (
            <Spinner label='Loading the description' />
          ) : (
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN}>{body}</ReactMarkdown>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export default function Anime() {
  const [source, setSource] = useState<SearchSource>(discoverView.source);
  // The release rows' source; Erai-raws shows its own listing in their place.
  const rows_ = rowSource(source);
  // What the fields hold, per source, and what was last searched (the results' view).
  const [drafts, setDrafts] = useState<Saved>(() => structuredClone(discoverView));
  const [searched, setSearched] = useState<Saved>(() => structuredClone(discoverView));
  const [page, setPage] = useState(pages[rowSource(discoverView.source)]);
  // The release groups and the nekobt languages set in the anime settings.
  const [publishers, setPublishers] = useState<string[]>([]);
  const [languages, setLanguages] = useState<string[]>([]);
  // Whether AnimeZ's login is in the anime settings: without it the source says so.
  const [animezReady, setAnimezReady] = useState<boolean | null>(null);
  const [params, setParams] = useSearchParams();
  const [sort, setSort] = useKept<SortState<SortKey>>('anime.search.sort', { key: 'seeders', dir: 'desc' });
  const view = searched[rows_];
  const initial = resultCache.get(cacheKey(rows_, view, page));
  const [result, setResult] = useState<AnimeSearchPage | null>(initial ?? null);
  const [loading, setLoading] = useState(!initial);
  const [described, setDescribed] = useState<AnimeEntry | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<AnimeEntry | null>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  // The chosen entry's episodes in the library, for the dialog to say what a download leaves out.
  const [library, setLibrary] = useState<{ anilistId: number; owned: number[]; episodes: number | null } | null>(null);
  const [kind, setKind] = useState<'show' | 'movie'>('show');
  // The AniList picker, opened with what to search for first.
  const [pickFor, setPickFor] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [manualEpisode, setManualEpisode] = useState('');

  useEffect(() => {
    api.animePublishers().then((settings) => {
      setPublishers(settings.publishers);
      setLanguages(settings.nekobt_languages ?? []);
      setAnimezReady(settings.animez ?? false);
    }).catch(() => undefined);
  }, []);

  // /a/erai (the tab it was) and links naming a source open Search on it.
  useEffect(() => {
    const asked = params.get('source') as SearchSource | null;
    if (!asked) return;
    if (SOURCES.includes(asked)) switchSource(asked);
    setParams((old) => {
      const next = new URLSearchParams(old);
      next.delete('source');
      return next;
    }, { replace: true });
  }, [params]);

  // The fields as typed are kept too: back on the tab, nothing has to be typed again.
  useEffect(() => store({ ...drafts, source }), [drafts, source]);

  // AnimeZ's login answer only matters to AnimeZ: as a dependency for every source it fetched nyaa's listing
  // a second time when it arrived (two 1 s requests on opening the page).
  const animezGate = source === 'animez' ? animezReady : true;
  useEffect(() => {
    discoverView = { ...searched, source };
    if (source === 'erai' || (source === 'animez' && animezReady === false)) return;
    pages[rows_] = page;
    const key = cacheKey(rows_, view, page);
    const cached = resultCache.get(key);
    setResult(cached ?? null);
    setLoading(!cached);
    let cancelled = false;
    fetchPage(rows_, view, page)
      .then((response) => {
        if (cancelled) return;
        resultCache.set(key, response);
        setResult(response);
        if (response.has_next) {
          const next = cacheKey(rows_, view, page + 1);
          if (!resultCache.has(next)) fetchPage(rows_, view, page + 1).then((more) => resultCache.set(next, more)).catch(() => undefined);
        }
      })
      .catch((error) => !cancelled && toast.error(error.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [source, view, page, animezGate]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => (result ? sorted(result.items, sort) : []), [result, sort]);
  const aliases = useMemo(
    () => result?.aliases.filter((alias) => alias.toLocaleLowerCase() !== view.query.toLocaleLowerCase()) ?? [],
    [view.query, result],
  );
  const draft = drafts[rows_];

  function switchSource(next: SearchSource) {
    if (next === source) return;
    setSource(next);
    // Erai-raws keeps its own search and filters; the row sources keep theirs for coming back.
    if (next === 'erai' || source === 'erai') {
      if (next !== 'erai') setPage(pages[next]);
      return;
    }
    // The search and the filters both sources have go along: the other source shows the same search.
    const sameSearch = shared(searched[source], searched[next]);
    const changed = JSON.stringify(sameSearch) !== JSON.stringify(searched[next]);
    setDrafts((old) => ({ ...old, [next]: shared(old[rowSource(source)], old[next]) }));
    setSearched((old) => ({ ...old, [next]: sameSearch }));
    setPage(changed ? 0 : pages[next]);
  }

  const [eraiAsked, setEraiAsked] = useState<{ query: string } | null>(null);
  useAskedQuery((query) => {
    if (source === 'erai') {
      setEraiAsked({ query });
      return;
    }
    setDrafts((old) => ({ ...old, [rows_]: { ...old[rows_], query } }));
    setSearched((old) => ({ ...old, [rows_]: { ...old[rows_], query } }));
    setPage(0);
  });

  function setQuery(query: string) {
    setDrafts((old) => ({ ...old, [rows_]: { ...old[rows_], query } }));
  }

  /** ``now``: a choice made filters what is shown at once; typed words wait for Enter. */
  function setFilter<K extends keyof NyaaFilters | keyof AnimezFilters>(key: K, value: unknown, now = true) {
    const filtered = (old: Saved) => ({ ...old, [rows_]: { ...old[rows_], filters: { ...old[rows_].filters, [key]: value } } });
    setDrafts(filtered);
    if (!now) return;
    setSearched(filtered);
    setPage(0);
  }

  function applySearch() {
    const next = { ...drafts[rows_], query: drafts[rows_].query.trim() };
    setDrafts((old) => ({ ...old, [rows_]: next }));
    setSearched((old) => ({ ...old, [rows_]: structuredClone(next) }));
    setPage(0);
  }

  function choose(anime: Chosen) {
    setChosen(anime);
    setKind(isMovie(anime.format) ? 'movie' : 'show');
  }

  function openDownload(entry: AnimeEntry) {
    setSelectedEntry(entry);
    setChosen(null);
    setManualEpisode(entry.anilist?.episode == null ? '' : String(entry.anilist.episode));
    if (entry.anilist) {
      choose(fromMatch(entry.anilist));
    } else {
      // Nothing told from the title: the AniList entry is picked first.
      setPickFor(entry.title.replace(/^(\s*\[[^\]]+\])+\s*/, '').replace(/\s+-\s+\d+.*$/, ''));
    }
  }

  async function pickAnime(anime: AniListAnime) {
    choose(fromPick(anime));
    setPickFor(null);
  }

  async function copyMagnet(entry: AnimeEntry) {
    try {
      await copyText(entry.magnet_uri);
      toast.success('Magnet link copied');
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  useEffect(() => {
    const anilistId = chosen?.anilist_id;
    if (!selectedEntry || anilistId == null) return;
    let live = true;
    api.animeOwned(anilistId).then(
      (answer) => live && setLibrary({ anilistId, ...answer }),
      () => live && setLibrary(null),
    );
    return () => {
      live = false;
    };
  }, [selectedEntry, chosen?.anilist_id]);

  /** What the download leaves out because the library has it, said before it is queued. */
  function ownedNotice(): { text: string; nothing: boolean } | null {
    if (!chosen || kind !== 'show' || library?.anilistId !== chosen.anilist_id || !library.owned.length) return null;
    const episode = manualEpisode.trim() ? Number.parseInt(manualEpisode, 10) : null;
    if (episode != null) {
      return library.owned.includes(episode)
        ? { text: `Episode ${episode} is in the library: nothing would be downloaded. Replace, in the library, swaps it.`, nothing: true }
        : null;
    }
    if (library.episodes != null && library.owned.length >= library.episodes) {
      return { text: 'Every episode is in the library: nothing would be downloaded. Replace, in the library, swaps them.', nothing: true };
    }
    const count = library.episodes ? ` (${library.owned.length} of ${library.episodes})` : '';
    return { text: `${episodeRuns(library.owned)}${count} in the library, left out.`, nothing: false };
  }

  async function downloadSelected() {
    if (!selectedEntry || !chosen) return;
    const episode = kind === 'show' && manualEpisode.trim() ? Number.parseInt(manualEpisode, 10) : null;
    if (episode != null && !(episode >= 1)) {
      toast.error('Not an episode number');
      return;
    }
    setDownloading(true);
    try {
      // A show goes on into the library, as every other anime download does; staged, it waited
      // for a Transfer click per episode (Fullmetal Alchemist: Brotherhood, 64 of them).
      // Everything goes on into its library: a show the anime library, a film its show's Season 00 or,
      // standing alone, Movies & Shows (Anime -> Review when bankai cannot tell).
      await api.animeDownload(selectedEntry, chosen.anilist_id, kind, episode, true);
      toast.success(`Queued ${chosen.name}`);
      setSelectedEntry(null);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setDownloading(false);
    }
  }

  const notice = ownedNotice();
  const nekobt = source === 'nekobt';
  const animez = source === 'animez';
  const anirena = source === 'anirena';
  // Both say per release what audio and subtitles it has: filtered by them.
  const languaged = nekobt || animez;
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST_DIR));

  const enter = (event: KeyboardEvent) => { if (event.key === 'Enter') applySearch(); };
  const sources: ReactNode = (
    <ToggleGroup aria-label='Source' value={[source]} onValueChange={(values) => { if (values[0]) switchSource(values[0] as SearchSource); }}>
      {SOURCES.map((value) => <ToggleGroupItem key={value} value={value}>{SOURCE_LABEL[value]}</ToggleGroupItem>)}
    </ToggleGroup>
  );

  const found = result && (
    <>
      <span title={aliases.length ? 'Also searched: ' + aliases.join(', ') : undefined}><span className='text-foreground'>{rows.length}</span> releases{aliases.length > 0 && <span className='max-2xl:hidden'>, {aliases.length + 1} names</span>}</span>
      {result.sent?.map((url) => (
        <Button key={url} size='icon-sm' variant='ghost' aria-label={`This search on ${SOURCE_LABEL[source]}`} title={decodeURIComponent(url.replace(/^https:\/\//, ''))} nativeButton={false} render={<a href={url} target='_blank' rel='noreferrer' />}><ExternalLink /></Button>
      ))}
    </>
  );

  return (
    <div className='flex flex-col'>
      {source === 'erai' ? <AnimeErai scope={sources} asked={eraiAsked} /> : (
        <>
          <FindBar
            value={draft.query}
            onChange={setQuery}
            onSearch={applySearch}
            busy={loading}
            label={`Search ${SOURCE_LABEL[source]}`}
            placeholder={anirena ? 'Anime, "exact phrase", !without, group:name' : 'Anime, in English or Japanese'}
            scope={sources}
            fields
          >
            <SimpleSelect label='Quality' items={QUALITY_ITEMS} value={draft.filters.quality} onChange={(value) => setFilter('quality', value)} />
            {languaged ? (
              <>
                <LanguagesField label='subtitles' languages={languages} value={(draft.filters as NekobtFilters).subtitles} onChange={(value) => setFilter('subtitles', value)} />
                <LanguagesField label='audio' languages={languages} value={(draft.filters as NekobtFilters).audio} onChange={(value) => setFilter('audio', value)} />
                {animez && <SimpleSelect label='Format' items={FORMAT_ITEMS} value={(draft.filters as AnimezFilters).format} onChange={(value) => setFilter('format', value)} />}
                <SimpleSelect label='Batches' items={BATCH_ITEMS} value={(draft.filters as NekobtFilters).batch} onChange={(value) => setFilter('batch', value)} />
              </>
            ) : anirena ? null : (
              <SimpleSelect label='Category' items={CATEGORY_ITEMS} value={(draft.filters as NyaaFilters).category} onChange={(value) => setFilter('category', value)} />
            )}
            <PublisherField publishers={publishers} value={draft.filters.publisher} onChange={(value, now) => setFilter('publisher', value, now)} />
            {animez && (
              <ToggleGroup aria-label='Freeleech only' value={(draft.filters as AnimezFilters).freeleech ? ['free'] : []} onValueChange={(values) => setFilter('freeleech', values.includes('free'))}>
                <ToggleGroupItem value='free' title='Not counted against the ratio'>Freeleech</ToggleGroupItem>
              </ToggleGroup>
            )}
            <Input size='sm' type='number' min={0} inputMode='numeric' value={draft.filters.minSeeders} onChange={(event) => setFilter('minSeeders', event.target.value, false)} onKeyDown={enter} placeholder='Seeds from' aria-label='Least seeds' className='w-28' />
            <Input size='sm' value={draft.filters.titleFilters} onChange={(event) => setFilter('titleFilters', event.target.value, false)} onKeyDown={enter} placeholder='Name: GER, !720p' aria-label='Name has one of these' title='One of these in its name, commas between; !word leaves out' className='w-40' />
            {!animez && !anirena && <Input size='sm' value={draft.filters.descriptionFilters} onChange={(event) => setFilter('descriptionFilters', event.target.value, false)} onKeyDown={enter} placeholder='Description' aria-label='Description has one of these' title='One of these in its description, commas between' className='w-44' />}
            {found && <span className='ml-auto flex items-center gap-1 font-mono text-12 text-muted-foreground max-sm:hidden'>{found}</span>}
          </FindBar>

          {animez && animezReady === false ? (
            <Quiet>AnimeZ needs its login: name, password and PID, in <Link to='/a/settings' className='text-foreground underline underline-offset-4'>Settings</Link>.</Quiet>
          ) : loading && !result ? (
            // The table's own lines, a head of 28 and rows of 44, so nothing moves when it comes.
            <div className='bleed pt-[28px]' aria-label='Loading releases'>
              {Array.from({ length: 16 }, (_, index) => (
                <div key={index} className='bleed flex h-[44px] items-center gap-2.5 shadow-line'>
                  <Skeleton shape='item' className='h-[36px] w-[24px] shrink-0 rounded-cover' />
                  <Skeleton className='h-3 w-2/5' />
                </div>
              ))}
            </div>
          ) : !rows.length ? <Quiet>{loading ? '' : 'Nothing found'}</Quiet> : (
            <Table variant='plain' size='sm' className={loading ? 'opacity-60' : undefined}>
              <TableHeader>
                <TableRow>
                  {/* On a phone the count is the heading: beside the filters it took a line of its own. */}
                  <TableHead className='w-full'><span className='max-sm:hidden'>Release</span><span className='flex items-center gap-1 sm:hidden'>{found}</span></TableHead>
                  <TableHead className='max-lg:hidden'>Library</TableHead>
                  {languaged && <TableHead className='max-lg:hidden'>Languages</TableHead>}
                  <TableHead className='max-2xl:hidden'>Publisher</TableHead>
                  <SortHeader label='Picture' column='quality' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' />
                  <SortHeader label='Peers' column='leechers' sort={sort} onSort={toggleSort} align='right' className='max-2xl:hidden' />
                  <SortHeader label='Age' column='uploaded' sort={sort} onSort={toggleSort} align='right' className='max-sm:hidden' />
                  <TableHead><span className='sr-only'>Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((entry) => {
                  const match = entry.anilist;
                  const name = match ? match.name || match.title : null;
                  const picture = [entry.quality, entry.video_type, nekobt ? entry.codec : null].filter(Boolean).join(' ');
                  const languages_ = (codes: string[] | undefined) => codes?.map((code) => code.toUpperCase()).join(' ');
                  return (
                    <TableRow
                      key={entry.info_hash || String(entry.id)}
                      className='data-row cursor-pointer'
                      tabIndex={0}
                      aria-label={`${entry.title}: its description`}
                      onClick={() => setDescribed(entry)}
                      onKeyDown={(event) => event.key === 'Enter' && event.target === event.currentTarget && setDescribed(entry)}
                    >
                      <TableCell className='max-w-0 py-1'>
                        <span className='flex items-center gap-2.5'>
                          <AnimePoster url={match?.cover} title={name ?? entry.title} className='w-7 shrink-0 rounded-cover [&_svg]:size-4' />
                          <span className='min-w-0'>
                            <span className='flex items-baseline gap-2'>
                              <span className='truncate row-name' title={name ?? entry.title}>{name ?? entry.title}</span>
                              {match?.year ? <span className='shrink-0 font-mono text-12 text-muted-foreground'>{match.year}</span> : null}
                            </span>
                            {name && <span className='block truncate font-mono text-12 text-muted-foreground' title={entry.title}>{entry.title}</span>}
                            <span className='block truncate font-mono text-12 text-muted-foreground md:hidden'>{[picture, entry.size].filter(Boolean).join(', ')}</span>
                            <span className='lg:hidden'><LibraryTags match={match} /></span>
                          </span>
                        </span>
                      </TableCell>
                      <TableCell className='whitespace-nowrap py-1 max-lg:hidden'><LibraryTags match={match} column /></TableCell>
                      {languaged && (
                        <TableCell className='max-w-44 py-1 font-mono text-13 text-muted-foreground max-lg:hidden'>
                          {entry.audio_langs?.length ? <span className='block truncate' title={'Audio: ' + entry.audio_langs.map(languageName).join(', ')}><Volume2 className='mr-1 inline size-3' />{languages_(entry.audio_langs)}</span> : null}
                          {entry.sub_langs?.length ? <span className='block truncate' title={'Subtitles: ' + entry.sub_langs.map(languageName).join(', ')}><Captions className='mr-1 inline size-3' />{languages_(entry.sub_langs)}</span> : null}
                        </TableCell>
                      )}
                      <TableCell className='max-w-32 truncate py-1 text-13 text-muted-foreground max-2xl:hidden' title={entry.publisher ?? undefined}>{entry.publisher ?? '–'}</TableCell>
                      <TableCell className='whitespace-nowrap py-1 font-mono text-13 max-md:hidden'>{picture || <span className='text-muted-foreground'>–</span>}{entry.freeleech && <span className='ml-2 text-success'>free</span>}</TableCell>
                      <TableCell numeric className='whitespace-nowrap py-1 max-md:hidden'>{entry.size}</TableCell>
                      <TableCell numeric className='py-1'><Seeds count={entry.seeders} /></TableCell>
                      <TableCell numeric className='py-1 text-muted-foreground max-2xl:hidden'>{entry.leechers}</TableCell>
                      <TableCell numeric className='py-1 text-muted-foreground max-sm:hidden' title={entry.published_at ?? undefined}>{uploadedAt(entry) ? ago(uploadedAt(entry) / 1000) : '–'}</TableCell>
                      <TableCell className='py-1'>
                        {/* The row opens the description; its buttons do only what they say. */}
                        <div className='flex justify-end gap-0.5' onClick={(event) => event.stopPropagation()}>
                          <Button size='icon-sm' variant='ghost' aria-label={'Download ' + entry.title} title='Download' onClick={() => openDownload(entry)}><Download /></Button>
                          <Button size='icon-sm' variant='ghost' className='max-sm:hidden' disabled={!entry.magnet_uri} aria-label='Copy magnet link' title='Copy magnet link' onClick={() => void copyMagnet(entry)}><Magnet /></Button>
                          <Button size='icon-sm' variant='ghost' className='max-sm:hidden' aria-label={`On ${SOURCE_LABEL[entry.source ?? 'nyaa']}`} title={`On ${SOURCE_LABEL[entry.source ?? 'nyaa']}`} nativeButton={false} render={<a href={entry.detail_url} target='_blank' rel='noreferrer' />}><ExternalLink /></Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          <FindPager page={page} hasNext={Boolean(result?.has_next)} onPage={setPage} disabled={loading} />
        </>
      )}

      <DescriptionDrawer entry={described} onClose={() => setDescribed(null)} />

      <Dialog open={selectedEntry !== null && pickFor === null} onOpenChange={(open) => !open && setSelectedEntry(null)}>
        <DialogContent size='lg' data-confirm='' className='max-w-2xl'>
          <DialogHeader>
            <DialogTitle className='pr-8'><span className='block break-words font-mono text-14 font-semibold'>{selectedEntry?.title}</span></DialogTitle>
          </DialogHeader>
          <DialogBody className='flex flex-col gap-4'>
            {chosen ? (
              <div className='flex gap-4 border-y border-border py-3'>
                <AnimePoster url={chosen.cover} title={chosen.name} className='w-24 shrink-0 rounded-cover' />
                <div className='flex min-w-0 flex-1 flex-col gap-1'>
                  <span className='font-display text-20'>{chosen.name}</span>
                  {chosen.romaji && chosen.romaji !== chosen.name && <span className='text-13 text-muted-foreground'>{chosen.romaji}</span>}
                  <span className='flex gap-3 font-mono text-13 text-foreground-soft'><span>{formatLabel(chosen.format)}</span><span>{chosen.year}</span></span>
                  <div className='-ml-2 mt-auto flex flex-wrap items-center gap-1 pt-2'>
                    <Button variant='ghost' size='sm' onClick={() => setPickFor(chosen.romaji || chosen.name)}><Link2 data-icon='inline-start' /> Another entry</Button>
                    <Button variant='ghost' size='sm' nativeButton={false} render={<a href={anilistUrl(chosen.anilist_id)} target='_blank' rel='noreferrer' />}><ExternalLink data-icon='inline-start' /> AniList</Button>
                  </div>
                </div>
              </div>
            ) : (
              <Button variant='secondary' className='self-start' onClick={() => selectedEntry && setPickFor(selectedEntry.title)}><Search data-icon='inline-start' /> Find it on AniList</Button>
            )}
            {chosen && (
              <div className='flex flex-wrap items-center gap-x-6 gap-y-3'>
                <ToggleGroup aria-label='Download as' value={[kind]} onValueChange={(values) => values[0] && setKind(values[0] as 'show' | 'movie')}>
                  <ToggleGroupItem value='show'>Episodes</ToggleGroupItem>
                  <ToggleGroupItem value='movie'>Film</ToggleGroupItem>
                </ToggleGroup>
                {kind === 'show' && (
                  <label className='flex items-center gap-2 text-13' title='Only for a torrent with one file; empty, each file by its own name'>
                    Episode
                    <Input type='number' min='1' value={manualEpisode} onChange={(event) => setManualEpisode(event.target.value)} placeholder='By name' className='w-28' />
                  </label>
                )}
                {notice && <p className={cn('basis-full text-13', notice.nothing ? 'text-warning' : 'text-foreground-soft')}>{notice.text}</p>}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant={notice?.nothing ? 'secondary' : 'primary'} onClick={() => void downloadSelected()} disabled={!chosen || downloading}>
              {downloading ? <Spinner label='Downloading' /> : <Download data-icon='inline-start' />} Download
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AniListPickDialog
        query={pickFor}
        onClose={() => setPickFor(null)}
        onPick={pickAnime}
        title='Which anime is it?'
        action='Choose'
      />
    </div>
  );
}

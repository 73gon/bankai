import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowDown, ArrowLeft, ArrowUp, LayoutGrid, RefreshCw, Rows3, Search } from '@/icons';
import { LibrarySplit } from '@/components/library-split';
import { AnimePoster } from '@/components/AnimePoster';
import { stayPut, type Laid } from '@/components/library/stay-put';
import { cn } from '@zonsh/ui';
import { Button } from '@zonsh/ui';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';
import type { SortState } from '@/components/sort-header';
import { ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { Pick } from '@/components/pick';
import { EmptyList } from '@/components/empty-mark';

/*
 * The parts the anime, Movies & Shows and manga libraries share: how the page is viewed, the title
 * open in the address, the header, the body that switches between grid, table and split, the poster
 * card, the title's own page and the counts at the bottom. Each library brings its own rows,
 * columns, cards' contents and title page; written three times, they had drifted apart (Movies &
 * Shows' view switch was three icon buttons, the others a segmented control) (Nov 2026).
 */

export type LibraryView = 'grid' | 'table';
export type LibraryScope = 'anime' | 'mas' | 'manga';

/** "3.67 TiB", "1.24 GiB", or MiB under one. */
export function formatSize(bytes: number): string {
  const tib = bytes / 1024 ** 4;
  if (tib >= 1) return tib.toFixed(2) + ' TiB';
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? gib.toFixed(2) + ' GiB' : (bytes / 1024 ** 2).toFixed(0) + ' MiB';
}

/** A size on a poster card, where there is little room: one decimal, "29.6 GiB". */
export function shortSize(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1024 ? (gib / 1024).toFixed(1) + ' TiB' : gib >= 100 ? gib.toFixed(0) + ' GiB' : gib >= 1 ? gib.toFixed(1) + ' GiB' : formatSize(bytes);
}

// The split view needs the room; narrower, a title opens as its page.
const WIDE_QUERY = '(min-width: 64rem)';
function subscribeWide(onChange: () => void) {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/** Whether the window has room for the split view. */
export function useWide(): boolean {
  return useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => true);
}

function storedView(scope: LibraryScope): LibraryView {
  try {
    const saved = localStorage.getItem(`bankai.${scope}.library.view`);
    return saved === 'table' ? saved : 'grid';
  } catch {
    return 'grid';
  }
}

/** The library's view, kept in the browser; ``split`` only while the window has room for it. */
/**
 * A library page shown somewhere else than at its address -- the Dashboard's Recently added opens a title's
 * page in a modal: the open title is read from and written to this instead of the browser's address, the
 * title page's back button closes the modal, and the split view is off.
 */
export interface LibraryAddressOverride {
  search: URLSearchParams;
  setSearch: (next: URLSearchParams) => void;
  close: () => void;
}

export const LibraryAddressContext = createContext<LibraryAddressOverride | null>(null);

export function useLibraryView(scope: LibraryScope) {
  const [view, setView] = useState<LibraryView>(() => storedView(scope));
  const embedded = useContext(LibraryAddressContext) !== null;
  const wide = useWide() && !embedded;
  useEffect(() => {
    try {
      localStorage.setItem(`bankai.${scope}.library.view`, view);
    } catch {
      /* a remembered view is a convenience, not state worth failing over */
    }
  }, [scope, view]);
  return { view, setView, wide, split: wide };
}

/**
 * The title open in the library, in the address (``?show=<key>``, ``?movie=``, ``?series=``): Back
 * closes it, a title can be linked to. Opened from the list it is pushed, and closing it goes back
 * there; clicking through titles in the split view replaces it instead (no trail to walk back).
 * Opened by a link, closing replaces it with the list.
 */
export function useLibraryAddress(params: string[], { split }: { split: boolean }) {
  const [routedSearch, setRoutedSearch] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  // In a modal (the Dashboard's Recently added): the modal's own address, not the browser's.
  const override = useContext(LibraryAddressContext);
  const search = override ? override.search : routedSearch;
  const setSearch: typeof setRoutedSearch = override
    ? ((next: URLSearchParams) => override.setSearch(new URLSearchParams(next))) as typeof setRoutedSearch
    : setRoutedSearch;
  const found = params.map((param) => [param, search.get(param)] as const).find(([, key]) => key !== null);
  const current = found ? { param: found[0], key: found[1] as string } : null;

  function open(param: string, key: string) {
    if (current?.param === param && current.key === key) return;
    const next = new URLSearchParams(search);
    for (const other of params) next.delete(other);
    next.set(param, key);
    setSearch(next, { replace: split && current !== null, state: { fromList: true } });
  }

  function close() {
    if (override) {
      override.close();
      return;
    }
    if ((location.state as { fromList?: boolean } | null)?.fromList) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(search);
    for (const other of params) next.delete(other);
    setSearch(next, { replace: true });
  }

  return { current, open, close, search, setSearch, location };
}

/** The library's title, a line under it, the search field, the page's own actions and the view switch. */
export function LibraryHeader({
  lead,
  search,
  view,
  onView,
  actions,
  order,
  onRescan,
  rescanning = false,
}: {
  /** Before the search: which of the library's lists is shown. */
  lead?: ReactNode;
  search: { value: string; onChange: (value: string) => void; placeholder: string; label: string };
  view: LibraryView;
  onView: (view: LibraryView) => void;
  /** Buttons of the library's own, before the view switch. */
  actions?: ReactNode;
  /** What the posters are ordered by; the list has its columns for that. */
  order?: ReactNode;
  onRescan?: () => void;
  rescanning?: boolean;
}) {
  return (
    <div className='control-line flex flex-wrap items-center justify-between gap-2'>
      <div className='flex flex-wrap items-center gap-2 max-sm:w-full'>
        {lead}
        <InputGroup className='w-56 max-2xl:w-40 max-sm:w-full'>
          <InputGroupAddon align='inline-start'><Search /></InputGroupAddon>
          <InputGroupInput aria-label={search.label} placeholder={search.placeholder} value={search.value} onChange={(event) => search.onChange(event.target.value)} />
        </InputGroup>
        {actions}
      </div>
      <div className='ml-auto flex flex-wrap items-center gap-2'>
        {view === 'grid' && order}
        <ViewSwitch view={view} onView={onView} />
        {onRescan && (
          <Button size='icon-sm' variant='ghost' onClick={onRescan} disabled={rescanning} aria-label='Rescan' title='Rescan the folders'>
            <RefreshCw className={rescanning ? 'animate-spin' : ''} />
          </Button>
        )}
      </div>
    </div>
  );
}

/** The order of the posters: a library's sort columns in a menu, and which way round. */
export function PosterOrder<K extends string>({ sort, options, onSort }: {
  /** null: by title. */
  sort: SortState<K> | null;
  options: Array<[K, string]>;
  /** A column chosen, or the one in use again to turn it round. */
  onSort: (key: K) => void;
}) {
  const key = sort?.key ?? options[0][0];
  const dir = sort?.dir ?? 'asc';
  return (
    <span className='flex items-center'>
      <Pick label='Order' value={key} items={options} onChange={onSort} />
      <Button size='icon-sm' variant='ghost' aria-label='Turn the order round' title='Turn the order round' onClick={() => onSort(key)}>
        {dir === 'asc' ? <ArrowUp /> : <ArrowDown />}
      </Button>
    </span>
  );
}

/** Posters or a list; what is open stands beside either. */
export function ViewSwitch({ view, onView }: { view: LibraryView; onView: (view: LibraryView) => void }) {
  const items = [['grid', LayoutGrid, 'Posters'], ['table', Rows3, 'List']] as const;
  return (
    <ToggleGroup aria-label='Library view' value={[view]} onValueChange={(values) => { if (values[0]) onView(values[0] as LibraryView); }}>
      {items.map(([value, Icon, label]) => (
        <ToggleGroupItem key={value} value={value} icon={<Icon />} aria-label={label} title={label} />
      ))}
    </ToggleGroup>
  );
}

/**
 * What the library shows under its header: a spinner while loading, an empty state, else the grid,
 * the table, or the table beside the open title (split). ``table`` is the same in the table and the
 * split view.
 */
export function LibraryBody({
  loading,
  count,
  empty,
  view,
  split,
  grid,
  table,
  detail,
  open,
  of,
  onClose,
}: {
  loading: boolean;
  /** Rows shown: none gives the empty state. */
  count: number;
  /** What it says then. */
  empty: string;
  view: LibraryView;
  split: boolean;
  grid: () => ReactNode;
  table: () => ReactNode;
  detail: ReactNode;
  open: boolean;
  /** Which title is open. */
  of?: string | null;
  onClose: () => void;
}) {
  if (loading) return <div className='flex min-h-40 items-center justify-center'><Spinner /></div>;
  if (count === 0) {
    return <EmptyList>{empty}</EmptyList>;
  }
  const list = view === 'grid' ? <PosterGrid>{grid()}</PosterGrid> : table();
  // Beside the open title, never instead of it: the list keeps its place while one title after another is opened.
  if (split) return <LibrarySplit list={list} open={open} of={of} onClose={onClose}>{detail}</LibrarySplit>;
  return <>{list}</>;
}

/** The posters, as many to a row as there is room for. Paints the ground: opaque, it scrolls on the compositor (App.tsx). */
export function PosterGrid({ children }: { children: ReactNode }) {
  const pane = useRef<HTMLDivElement>(null);
  const laid = useRef<(Laid & { width: number }) | null>(null);
  const top = useRef(0);
  const last = useRef<Element | null>(null);
  useEffect(() => { last.current = pane.current?.querySelector('[aria-current]') ?? last.current; });
  useLayoutEffect(() => {
    const element = pane.current;
    const grid = element?.firstElementChild as HTMLElement | null | undefined;
    if (!element || !grid) return;
    const place = () => {
      const card = grid.firstElementChild;
      const cover = card?.firstElementChild;
      if (!element.clientWidth || !card || !cover) return;
      const style = getComputedStyle(grid);
      const tracks = style.gridTemplateColumns.split(' ');
      // A card's height is its cover's and its caption's. Said to those not drawn yet too, so a row's place is known before it shows.
      const caption = [...card.children].slice(1).reduce((sum, line) => sum + line.getBoundingClientRect().height + parseFloat(getComputedStyle(line).marginTop), 0);
      const tall = parseFloat(tracks[0]) * 1.5 + caption;
      const now = { cols: tracks.length, pitch: tall + parseFloat(style.rowGap), width: element.clientWidth };
      const before = laid.current;
      laid.current = now;
      grid.style.setProperty('--poster-tall', `${tall}px`);
      const cards = [...grid.children];
      const at = last.current ? cards.indexOf(last.current) : -1;
      const view = element.clientHeight;
      if (before) {
        if (before.width === now.width) return;
        element.scrollTop = stayPut({ top: top.current, at, from: before, to: now, view, edge: 8 });
      } else if (at >= 0 && !element.scrollTop) {
        // The title open on arriving is in view.
        element.scrollTop = Math.floor(at / now.cols) * now.pitch - (view - now.pitch) / 2;
      }
      top.current = element.scrollTop;
    };
    last.current = grid.querySelector('[aria-current]');
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    // Narrower or wider, the browser may have scrolled it before it is laid out anew: that is not where the user left it.
    <div ref={pane} onScroll={(event) => { if (event.currentTarget.clientWidth === laid.current?.width) top.current = event.currentTarget.scrollTop; }} data-keep-scroll='posters' className='page-ground h-full min-h-0 flex-1 overflow-y-auto px-(--row-pad,0px) pb-4 pt-1 -mt-1'>
      <div className='grid grid-cols-[repeat(auto-fill,minmax(max(8.25rem,28%),1fr))] gap-x-2.5 max-sm:gap-x-4 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(9rem,1fr))]'>{children}</div>
    </div>
  );
}

export { CORNER_TAG } from '@/components/status-tag';

/**
 * A title as a poster card: its cover, tags in its corners, the title and year under it, an
 * optional coloured rule along the cover's foot (how complete it is), and a line of what it holds.
 */
export function PosterCard({
  cover,
  title,
  year,
  topLeft,
  topRight,
  bottomLeft,
  rule,
  children,
  current = false,
  onOpen,
  onIntent,
  onLeave,
}: {
  cover: string | null | undefined;
  title: string;
  year?: ReactNode;
  topLeft?: ReactNode;
  topRight?: ReactNode;
  bottomLeft?: ReactNode;
  /** The rule's colour class and what it means. */
  rule?: { className: string; label: string } | null;
  children?: ReactNode;
  /** It is the title open beside the posters. */
  current?: boolean;
  onOpen: () => void;
  /** Pointer or focus on it: what will be opened can be fetched ahead. */
  onIntent?: () => void;
  onLeave?: () => void;
}) {
  return (
    <button
      type='button'
      onClick={onOpen}
      onPointerEnter={onIntent}
      onPointerLeave={onLeave}
      onFocus={onIntent}
      aria-label={'View ' + title}
      aria-current={current || undefined}
      className='poster-card group block w-full self-start cursor-pointer text-left poster-focus'
    >
      <span className={cn('relative block w-full overflow-hidden rounded-cover', current && 'outline-2 outline-offset-1 outline-mark')}>
        <AnimePoster url={cover} title={title} className='rounded-cover' />
        {topLeft && <span className='absolute left-1.5 top-1.5 flex'>{topLeft}</span>}
        {topRight && <span className='absolute right-1.5 top-1.5 flex'>{topRight}</span>}
        {bottomLeft && <span className='absolute bottom-1.5 left-1.5 flex'>{bottomLeft}</span>}
        {rule && <span className={cn('absolute inset-x-0 bottom-0 h-[3px] shadow-[0_-1px_0_var(--card)]', rule.className)} title={rule.label} aria-hidden='true' />}
      </span>
      <span className='mt-1.5 flex items-baseline gap-1.5'>
        <span className='min-w-0 flex-1 truncate text-13 font-semibold' title={title}>{title}</span>
        {year ? <span className='shrink-0 font-mono text-12 text-muted-foreground'>{year}</span> : null}
      </span>
      {children && <span className='mt-1 flex flex-col gap-1 font-mono text-12'>{children}</span>}
    </button>
  );
}

/** A title opened outside the split view: a page of its own, "← Library" over its head (components/title-head.tsx). */
export function TitlePage({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  // In a modal the dialog's own close button is the way out.
  const embedded = useContext(LibraryAddressContext) !== null;
  return (
    <div className='relative -mt-(--page-top) flex min-h-0 flex-1 flex-col gap-4'>
      {!embedded && (
        <Button variant='ghost' size='sm' onClick={onBack} className='absolute left-0 top-3 z-10 -ml-2 bg-card/60'><ArrowLeft data-icon='inline-start' /> Library</Button>
      )}
      {children}
    </div>
  );
}

/** The counts under a library: "245 series · 5,484 episodes · 3.67 TiB stored". */
export function LibraryFooter({ children }: { children: ReactNode }) {
  return (
    <footer className='flex shrink-0 flex-wrap items-center gap-x-6 gap-y-1 border-t border-border pt-2 font-mono text-12 text-muted-foreground'>
      {children}
    </footer>
  );
}

/** One count of the footer: the number in mono, then what it counts. A dot class colours it. */
export function FooterStat({ value, children, dot }: { value: ReactNode; children: ReactNode; dot?: string }) {
  return (
    <span className='flex items-center gap-1.5'>
      {dot && <span className={cn('state-dot', dot)} />}
      <span className='font-mono tabular-nums text-foreground'>{typeof value === 'number' ? value.toLocaleString('en') : value}</span> {children}
    </span>
  );
}

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Columns2, HardDrive, LayoutGrid, RefreshCw, Rows3, Search } from 'lucide-react';
import { LibrarySplit } from '@/components/library-split';
import { AnimePoster } from '@/components/AnimePoster';
import { useRememberedOpen } from '@/lib/prefs';
import { cn } from '@zonsh/ui';
import { Button } from '@zonsh/ui';
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from '@zonsh/ui';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';
import { ToggleGroup, ToggleGroupItem } from '@zonsh/ui';

/*
 * The parts the anime, Movies & Shows and manga libraries share: how the page is viewed, the title
 * open in the address, the header, the body that switches between grid, table and split, the poster
 * card, the title's own page and the counts at the bottom. Each library brings its own rows,
 * columns, cards' contents and title page; written three times, they had drifted apart (Movies &
 * Shows' view switch was three icon buttons, the others a segmented control) (Nov 2026).
 */

export type LibraryView = 'grid' | 'table' | 'split';
export type LibraryScope = 'anime' | 'mas' | 'manga';

/** "3.67 TiB", "1.24 GiB", or MiB under one. */
export function formatSize(bytes: number): string {
  const tib = bytes / 1024 ** 4;
  if (tib >= 1) return tib.toFixed(2) + ' TiB';
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? gib.toFixed(2) + ' GiB' : (bytes / 1024 ** 2).toFixed(0) + ' MiB';
}

/** A size on a poster card, where there is little room: "29.6 GB" would round what formatSize says, so "29.6 GiB". */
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
    return saved === 'table' || saved === 'split' ? saved : 'grid';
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
  return { view, setView, wide, split: view === 'split' && wide };
}

/**
 * The title open in the library, in the address (``?show=<key>``, ``?movie=``, ``?series=``): Back
 * closes it, a title can be linked to. Opened from the list it is pushed, and closing it goes back
 * there; clicking through titles in the split view replaces it instead (no trail to walk back).
 * Opened by a link, closing replaces it with the list. The one open in the split view is opened
 * again on coming back to the page (``useRememberedOpen``).
 */
export function useLibraryAddress(scope: LibraryScope, params: string[], { split, ready = true }: { split: boolean; ready?: boolean }) {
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

  // One parameter: the key alone is kept (what was kept before); several: "param:key".
  const remembered = current ? (params.length > 1 ? `${current.param}:${current.key}` : current.key) : null;
  useRememberedOpen(scope, remembered, split && ready && !override, (value) => {
    const at = params.length > 1 ? value.indexOf(':') : -1;
    const param = at > 0 ? value.slice(0, at) : params[0];
    if (!params.includes(param)) return;
    const next = new URLSearchParams(search);
    next.set(param, at > 0 ? value.slice(at + 1) : value);
    setSearch(next, { replace: true });
  });

  return { current, open, close, search, setSearch, location };
}

/** The library's title, a line under it, the search field, the page's own actions and the view switch. */
export function LibraryHeader({
  lead,
  search,
  view,
  onView,
  wide,
  actions,
  onRescan,
  rescanning = false,
}: {
  /** Before the search: which of the library's lists is shown. */
  lead?: ReactNode;
  search: { value: string; onChange: (value: string) => void; placeholder: string; label: string };
  view: LibraryView;
  onView: (view: LibraryView) => void;
  wide: boolean;
  /** Buttons of the library's own, before the view switch. */
  actions?: ReactNode;
  onRescan?: () => void;
  rescanning?: boolean;
}) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-2'>
      <div className='flex flex-wrap items-center gap-2 max-sm:w-full'>
        {lead}
        <InputGroup className='w-56 max-sm:w-full'>
          <InputGroupAddon align='inline-start'><Search /></InputGroupAddon>
          <InputGroupInput aria-label={search.label} placeholder={search.placeholder} value={search.value} onChange={(event) => search.onChange(event.target.value)} />
        </InputGroup>
        {actions}
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <ViewSwitch view={view} onView={onView} wide={wide} />
        {onRescan && (
          <Button size='icon-sm' variant='ghost' onClick={onRescan} disabled={rescanning} aria-label='Rescan' title='Rescan the folders'>
            <RefreshCw className={rescanning ? 'animate-spin' : ''} />
          </Button>
        )}
      </div>
    </div>
  );
}

/** Grid, Table and (where there is room) Split. */
export function ViewSwitch({ view, onView, wide }: { view: LibraryView; onView: (view: LibraryView) => void; wide: boolean }) {
  const items = [['grid', LayoutGrid, 'Grid'], ['table', Rows3, 'Table'], ...(wide ? [['split', Columns2, 'Split']] as const : [])] as const;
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
  splitId,
  open,
  onClose,
  splitEmpty,
}: {
  loading: boolean;
  /** Rows shown: none gives the empty state. */
  count: number;
  empty: { title: string; description?: ReactNode; icon?: ReactNode };
  view: LibraryView;
  split: boolean;
  grid: () => ReactNode;
  table: () => ReactNode;
  detail: ReactNode;
  splitId: LibraryScope;
  open: boolean;
  onClose: () => void;
  splitEmpty: { title: string; description: string; icon?: ReactNode };
}) {
  if (loading) return <div className='flex min-h-40 items-center justify-center'><Spinner /></div>;
  if (count === 0) {
    return (
      <Empty>
        <EmptyMedia>{empty.icon ?? <HardDrive />}</EmptyMedia>
        <EmptyTitle>{empty.title}</EmptyTitle>
        {empty.description && <EmptyDescription>{empty.description}</EmptyDescription>}
      </Empty>
    );
  }
  if (view === 'grid') return <PosterGrid>{grid()}</PosterGrid>;
  if (split) {
    // The page's whole width, the open title beside the table; the divider is dragged, and where it
    // sits is kept for every device.
    return (
      <LibrarySplit id={splitId} list={table()} open={open} onClose={onClose} empty={splitEmpty}>
        {detail}
      </LibrarySplit>
    );
  }
  return <>{table()}</>;
}

/** The posters, as many to a row as there is room for. Paints the ground: opaque, it scrolls on the compositor (App.tsx). */
export function PosterGrid({ children }: { children: ReactNode }) {
  return (
    <div className='page-ground min-h-0 flex-1 overflow-y-auto'>
      <div className='grid grid-cols-[repeat(auto-fill,minmax(max(8.25rem,28%),1fr))] gap-x-2.5 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(9rem,1fr))]'>{children}</div>
    </div>
  );
}

/** A tag in a poster's corner: readable over any cover. */
export const CORNER_TAG = 'bg-background/90';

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
      className='poster-card group block w-full cursor-pointer text-left focus-ring'
    >
      <span className='relative block w-full overflow-hidden rounded-[2px]'>
        <AnimePoster url={cover} title={title} className='rounded-none' />
        {topLeft && <span className='absolute left-1.5 top-1.5'>{topLeft}</span>}
        {topRight && <span className='absolute right-1.5 top-1.5'>{topRight}</span>}
        {bottomLeft && <span className='absolute bottom-1.5 left-1.5'>{bottomLeft}</span>}
        {rule && <span className={cn('absolute inset-x-0 bottom-0 h-[3px]', rule.className)} title={rule.label} aria-hidden='true' />}
      </span>
      <span className='mt-1.5 flex items-baseline gap-1.5 leading-tight'>
        <span className='min-w-0 flex-1 truncate text-[13px] font-[600] group-hover:text-brand' title={title}>{title}</span>
        {year ? <span className='shrink-0 font-mono text-[12px] text-muted-foreground'>{year}</span> : null}
      </span>
      {children && <span className='mt-1 flex flex-col gap-1 font-mono text-[12px]'>{children}</span>}
    </button>
  );
}

/** A title opened outside the split view: a page of its own, "← Library" over its head (components/title-head.tsx). */
export function TitlePage({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  // In a modal the dialog's own close button is the way out.
  const embedded = useContext(LibraryAddressContext) !== null;
  return (
    <div className='relative -mt-3.5 flex min-h-0 flex-1 flex-col gap-4'>
      {!embedded && (
        <Button variant='ghost' size='sm' onClick={onBack} className='absolute left-0 top-3 z-10 -ml-2 bg-background/60'><ArrowLeft data-icon='inline-start' /> Library</Button>
      )}
      {children}
    </div>
  );
}

/** The counts under a library: "245 series · 5,484 episodes · 3.67 TiB stored". */
export function LibraryFooter({ children }: { children: ReactNode }) {
  return (
    <footer className='flex shrink-0 flex-wrap items-center gap-x-6 gap-y-1 border-t border-border pt-2 font-mono text-[12.5px] text-muted-foreground'>
      {children}
    </footer>
  );
}

/** One count of the footer: the number in mono, then what it counts. A dot class colours it. */
export function FooterStat({ value, children, dot }: { value: ReactNode; children: ReactNode; dot?: string }) {
  return (
    <span className='flex items-center gap-1.5'>
      {dot && <span className={cn('size-1.5', dot)} />}
      <span className='font-mono tabular-nums text-foreground'>{value}</span> {children}
    </span>
  );
}

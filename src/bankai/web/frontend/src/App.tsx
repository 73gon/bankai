import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Search } from 'lucide-react';
import { cn } from '@zonsh/ui';
import { api, pagePaths, recall } from '@/lib/api';
import { BankaiMark } from '@/components/bankai-mark';
import { KeptPages } from '@/shell/kept-pages';
import { Palette } from '@/shell/palette';
import { PLACES, keepPage, lastPage, placeCount, placeOf, type Counts, type Place } from '@/shell/places';
import { Vitals } from '@/shell/vitals';

/**
 * Fetch each main page's answer once, a few seconds after the app opens, so the first visit to a page is as quick
 * as a return to it. One at a time and only once: the server keeps these ready, so each is a cheap read.
 */
function usePrefetch(): void {
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(async () => {
      const asks: Array<() => Promise<unknown>> = [
        () => api.masLibrary(true),
        () => api.animeLibrary(),
        () => api.mangaLibrary(),
        () => api.animeQueue(0, 100, false, { q: '', status: 'all' }),
        () => api.animeReview(),
        () => api.qbittorrentTorrents(),
        () => api.titles(),
      ];
      for (const ask of asks) {
        if (!alive) return;
        await ask().catch(() => undefined);
      }
    }, 3_000);
    return () => { alive = false; window.clearTimeout(timer); };
  }, []);
}

/** The counts places and pages wear, from one endpoint; the next ask waits for the last answer. */
function useCounts(): Counts {
  const [counts, setCounts] = useState<Counts>(() => recall<{ counts: Counts }>(pagePaths.sidebarCounts)?.counts ?? {});
  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function tick() {
      try {
        const result = await api.sidebarCounts();
        if (alive) setCounts(result.counts);
      } catch { /* no numbers for now */ }
      if (alive) timer = window.setTimeout(() => void tick(), 15_000);
    }
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, []);
  return counts;
}

const short = (count: number) => (count > 9999 ? '9999+' : String(count));

function PlaceLink({ place, current, count, index }: { place: Place; current: boolean; count: number; index: number }) {
  return (
    <Link
      // The place you are in leads to its first page, another one to where it was left.
      to={current ? place.pages[0].to : lastPage(place)}
      aria-current={current ? 'page' : undefined}
      title={String(index + 1)}
      className={cn(
        'press relative flex h-full items-center gap-2 px-4 text-[14px] font-[620] outline-none focus-visible:bg-lifted',
        current ? 'cut bg-brand text-brand-ink' : 'text-foreground-soft hover:bg-raised hover:text-foreground',
      )}
    >
      <span className='font-kanji text-[17px]' aria-hidden='true'>{place.kanji}</span>
      <span className='max-lg:sr-only'>{place.label}</span>
      {count > 0 && <span className={cn('font-mono text-[12px] font-[640]', current ? 'text-brand-ink/80' : place.id === 'decide' ? 'text-brand' : 'text-muted-foreground')}>{short(count)}</span>}
    </Link>
  );
}

const NOW_PARTS = [['moving', 'Moving'], ['new', 'New'], ['next', 'Next'], ['machine', 'Machine'], ['storage', 'Storage'], ['indexers', 'Indexers']] as const;

/** The pages of the place you are in; the row scrolls sideways where they do not fit. */
function PlacePages({ place, pathname, counts }: { place: Place; pathname: string; counts: Counts }) {
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    row.current?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [pathname]);
  return (
    <nav ref={row} aria-label={place.label} className='no-bar flex h-full min-w-0 flex-1 items-center overflow-x-auto'>
      {/* Now is one page: its parts instead. */}
      {place.id === 'now' && NOW_PARTS.map(([id, label]) => (
        <a key={id} href={'#' + id} onClick={(event) => { event.preventDefault(); document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }} className='flex h-full shrink-0 items-center px-3 text-[13px] text-muted-foreground outline-none first:pl-0 hover:text-foreground focus-visible:bg-lifted'>{label}</a>
      ))}
      {place.pages.length > 1 && place.pages.map((page) => {
        const current = pathname === page.to || pathname.startsWith(page.to + '/');
        const count = page.count ? counts[page.count] ?? 0 : 0;
        return (
          <Link
            key={page.to}
            to={page.to}
            aria-current={current ? 'page' : undefined}
            className={cn(
              'relative flex h-full shrink-0 items-center gap-1.5 px-3 text-[13px] outline-none first:pl-0 focus-visible:bg-lifted',
              page.apart && 'ml-3 before:absolute before:-left-1.5 before:h-3.5 before:w-px before:rotate-[18deg] before:bg-field-edge',
              current ? 'font-[640] text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {page.label}
            {count > 0 && <span className={cn('font-mono text-[11px]', current ? 'text-brand' : 'text-muted-foreground')}>{short(count)}</span>}
          </Link>
        );
      })}
    </nav>
  );
}

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export default function App() {
  const counts = useCounts();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const place = placeOf(pathname);
  usePrefetch();
  useEffect(() => keepPage(pathname), [pathname]);

  // 1-6 a place, [ and ] the page beside, / or Ctrl+K anything. Not while typing or in a dialog.
  useEffect(() => {
    function key(event: globalThis.KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setAsking((on) => !on);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || typing(event.target)) return;
      if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) return;
      if (event.key === '/') { event.preventDefault(); setAsking(true); return; }
      const to = PLACES[Number(event.key) - 1];
      if (to && to !== place) { navigate(lastPage(to)); return; }
      if (event.key === '[' || event.key === ']') {
        const at = place.pages.findIndex((page) => page.to === pathname);
        const next = place.pages[at + (event.key === ']' ? 1 : -1)];
        if (at >= 0 && next) navigate(next.to);
      }
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [navigate, pathname, place]);

  return (
    <div className='flex h-svh flex-col overflow-hidden'>
      <header className='z-40 shrink-0 bg-card'>
        <div className='flex h-11 items-stretch gap-1 pl-(--page-gutter) max-md:justify-between'>
          <Link to='/dashboard' aria-label='bankai' className='mr-3 flex items-center gap-2 focus-ring'>
            <BankaiMark className='size-5 text-brand' aria-hidden='true' />
            <span className='wide text-[15px] font-[780] tracking-[-0.02em]'>bankai</span>
          </Link>
          <nav aria-label='Places' className='flex items-stretch max-md:hidden'>
            {PLACES.map((item, index) => <PlaceLink key={item.id} place={item} index={index} current={item === place} count={placeCount(item, counts)} />)}
          </nav>
          <button
            type='button'
            onClick={() => setAsking(true)}
            className='press group ml-auto flex cursor-pointer items-center gap-2.5 px-(--page-gutter) text-[13px] text-muted-foreground outline-none hover:bg-raised hover:text-foreground focus-visible:bg-lifted md:w-64 md:bg-field-surface/60'
          >
            <Search className='size-4' aria-hidden='true' />
            <span className='max-md:sr-only'>Find any title or page</span>
            <kbd className='ml-auto font-mono text-[12px] max-md:hidden'>/</kbd>
          </button>
        </div>
        <div className='flex h-9 items-center gap-4 border-y border-border px-(--page-gutter) max-md:h-10'>
          <PlacePages place={place} pathname={pathname} counts={counts} />
          <div className={cn(place.pages.length > 1 && 'max-md:hidden')}><Vitals /></div>
        </div>
      </header>

      {/* The page scrolls in here, not the window: the pages' sticky bars are sticky to it. */}
      <main data-slot='sidebar-inset' className='page-ground relative flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden'>
        <div className='flex min-h-0 w-full flex-1 flex-col px-(--page-gutter) py-3.5'>
          <div className='min-h-0 w-full flex-1'><KeptPages /></div>
        </div>
      </main>

      <nav aria-label='Places' className='z-40 grid shrink-0 grid-cols-6 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] md:hidden'>
        {PLACES.map((item) => {
          const count = placeCount(item, counts);
          const current = item === place;
          return (
            <Link key={item.id} to={current ? item.pages[0].to : lastPage(item)} aria-current={current ? 'page' : undefined} className={cn('relative flex h-14 flex-col items-center justify-center gap-1 text-[11px]', current ? 'text-foreground' : 'text-muted-foreground')}>
              <span className={cn('font-kanji flex h-6 w-11 items-center justify-center text-[16px]', current && 'cut bg-brand text-brand-ink')} aria-hidden='true'>{item.kanji}</span>
              {item.label}
              {count > 0 && !current && <span className={cn('absolute right-1 top-1 font-mono text-[10px] font-[640]', item.id === 'decide' ? 'text-brand' : 'text-muted-foreground')}>{short(count)}</span>}
            </Link>
          );
        })}
      </nav>

      {asking && <Palette onClose={() => setAsking(false)} />}
    </div>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ChevronDown, Home, Inbox, Layers, Download, Menu, Search } from '@/icons';
import { cn } from '@zonsh/ui';
import { api, pagePaths, recall } from '@/lib/api';
import { BankaiMark } from '@/components/bankai-mark';
import { KeptPages } from '@/shell/kept-pages';
import { INBOX, NAV, entryOf, sumOf, type Counts, type NavEntry, type NavGroup } from '@/shell/places';
import { scrollToTop } from '@/shell/scroll-memory';
import { readKept, writeKept } from '@/lib/kept';
import { SearchAll } from '@/shell/search';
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

/** The counts the entries wear, from one endpoint; the next ask waits for the last answer. */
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

function Entry({ entry, current, counts }: { entry: NavEntry; current: boolean; counts: Counts }) {
  // Back to the tab it was left on, where the tabs are one thing's parts; clicked while on it, to the first.
  const to = entry.resumes && !current ? readKept<Record<string, string>>('tabs')?.[entry.to] ?? entry.to : entry.to;
  const { icon: Icon } = entry;
  const count = entry.count ? counts[entry.count] ?? 0 : 0;
  return (
    <Link
      to={to}
      onClick={current ? scrollToTop : undefined}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative flex h-6 items-center gap-2.5 rounded-item px-2.5 text-13 focus-inset focus-visible:z-10 aria-[current]:[--ring-at:0px] max-lg:h-9 max-lg:text-[15px]',
        current ? 'bg-nav-current font-medium text-foreground before:absolute before:inset-y-[6px] before:left-0 before:w-[3px] before:rounded-full before:bg-mark' : 'text-foreground-soft hover:bg-nav-hover hover:text-foreground',
      )}
    >
      <Icon className={cn('size-4 shrink-0', entry.ink ?? (current ? 'text-foreground' : 'text-muted-foreground'))} />
      <span className='truncate'>{entry.label}</span>
      {count > 0 && <span className={cn('ml-auto text-13', current ? 'text-foreground' : 'text-muted-foreground')}>{count.toLocaleString('en')}</span>}
    </Link>
  );
}

function Group({ group, current, counts }: { group: NavGroup; current?: NavEntry; counts: Counts }) {
  const key = 'bankai:nav:' + group.id;
  const [shut, setShut] = useState(() => { try { return localStorage.getItem(key) === 'shut'; } catch { return false; } });
  const folded = Boolean(group.folds) && shut;
  function toggle() {
    setShut(!shut);
    try { localStorage.setItem(key, shut ? 'open' : 'shut'); } catch { /* not kept */ }
  }
  return (
    <div className='flex flex-col'>
      {group.label && (group.folds
        ? <button type='button' onClick={toggle} aria-expanded={!folded} className='eyebrow flex h-6 cursor-pointer items-center gap-1 px-2.5 text-left hover:text-foreground focus-ring'>{group.label}<ChevronDown className={cn('size-3.5 transition-transform', folded && '-rotate-90')} /></button>
        : <p className='eyebrow flex h-6 items-center px-2.5'>{group.label}</p>)}
      {/* Folded, the page one is on still shows. */}
      {group.entries.filter((entry) => !folded || entry === current).map((entry) => <Entry key={entry.to + entry.label} entry={entry} current={entry === current} counts={counts} />)}
    </div>
  );
}

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export default function App() {
  const counts = useCounts();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  // Narrow windows: the sidebar over the page.
  const [menu, setMenu] = useState(false);
  const current = entryOf(pathname, new URLSearchParams(search));
  usePrefetch();
  useEffect(() => setMenu(false), [pathname, search]);

  // / or Ctrl+K searches from anywhere, [ and ] go to the tab beside. Not while typing or in a dialog.
  useEffect(() => {
    function key(event: globalThis.KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setAsking((on) => !on);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || typing(event.target)) return;
      if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu]')) return;
      if (event.key === '/') { event.preventDefault(); setAsking(true); }
      if ((event.key === '[' || event.key === ']') && current?.tabs) {
        const at = current.tabs.findIndex((tab) => tab.to === pathname);
        const next = current.tabs[at + (event.key === ']' ? 1 : -1)];
        if (at >= 0 && next) navigate(next.to);
      }
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [navigate, pathname, current]);

  // Where one is stays in view in a low window, however one got there.
  const pages = useRef<HTMLElement>(null);
  useLayoutEffect(() => { pages.current?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest' }); }, [pathname, menu]);

  const inbox = sumOf(counts, INBOX);
  const resumes = current?.resumes ? current.to : null;
  useEffect(() => {
    if (resumes) writeKept('tabs', { ...readKept<Record<string, string>>('tabs'), [resumes]: pathname });
  }, [resumes, pathname]);
  // The browser's own tab says which page this is, and what waits.
  const name = current ? (NAV.find((group) => group.entries.includes(current))?.label ?? '') : '';
  useEffect(() => {
    document.title = `${inbox ? `(${inbox}) ` : ''}${current?.label ?? 'bankai'}${name ? ` · ${name}` : ''}`;
  }, [inbox, current, name]);
  const bar = [
    { label: 'Home', icon: Home, to: '/dashboard', on: pathname === '/dashboard' },
    { label: 'Inbox', icon: Inbox, to: '/mas/review', on: pathname.endsWith('/review') || pathname.endsWith('/blacklist') || pathname === '/a/german', count: inbox },
    { label: 'Library', icon: Layers, to: '/mas/library?kind=movies', on: /^\/(mas|a|m)\/library$/.test(pathname) },
    { label: 'Downloads', icon: Download, to: '/mas/queue', on: pathname.endsWith('/queue') || pathname === '/qbittorrent', count: sumOf(counts, ['mas_queue', 'anime_queue']) },
  ];

  return (
    <div className='flex h-svh overflow-hidden max-lg:flex-col'>
      {menu && <button type='button' aria-label='Close the menu' onClick={() => setMenu(false)} className='fixed inset-0 z-50 bg-[oklch(0_0_0/45%)] lg:hidden' />}
      <aside className={cn('flex w-[14.25rem] shrink-0 flex-col max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-50 max-lg:w-72 max-lg:bg-background', !menu && 'max-lg:hidden')}>
        <Link to='/dashboard' className='mx-2.5 flex h-12 shrink-0 items-center gap-2 px-2.5 focus-inset'>
          <BankaiMark className='size-5 text-mark' aria-hidden='true' />
          <span className='font-display text-20 leading-none'>bankai</span>
        </Link>
        <button
          type='button'
          onClick={() => { setMenu(false); setAsking(true); }}
          className='mx-2.5 mb-1.5 flex h-8 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg border border-field-edge bg-field-surface px-[9px] text-13 text-muted-foreground hover:border-input hover:text-foreground focus-ring max-lg:h-10'
        >
          <Search className='size-4' /> Find or add
          <kbd className='ml-auto font-[inherit] text-12 max-lg:hidden'>/</kbd>
        </button>
        <nav ref={pages} aria-label='Pages' className='no-bar fade-foot scroll-pb-5 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2.5 pb-2'>
          {NAV.filter((group) => group.id !== 'settings').map((group) => <Group key={group.id} group={group} current={current} counts={counts} />)}
        </nav>
        {/* Always in view, however low the window. */}
        <div className='shrink-0 px-2.5 pt-1.5 shadow-[0_-1px_0_var(--border)]'>
          {NAV.filter((group) => group.id === 'settings').map((group) => <Group key={group.id} group={group} current={current} counts={counts} />)}
        </div>
        <Vitals />
      </aside>

      <header className='flex h-12 shrink-0 items-center gap-2 px-3 lg:hidden'>
        <button type='button' aria-label='Menu' onClick={() => setMenu(true)} className='flex size-9 items-center justify-center focus-ring'><Menu className='size-5' /></button>
        <span className='truncate text-[15px] font-medium'>{current?.label}</span>
        <button type='button' aria-label='Search' onClick={() => setAsking(true)} className='ml-auto flex size-9 items-center justify-center focus-ring'><Search className='size-5' /></button>
      </header>

      {/* The page scrolls in here, not the window: the pages' sticky bars are sticky to it. */}
      <div className='flex min-h-0 min-w-0 flex-1 flex-col lg:py-2 lg:pr-2'>
        <div className='flex min-h-0 flex-1 flex-col overflow-hidden bg-card lg:rounded-sheet lg:border lg:border-border'>
          {current?.tabs && (
            <nav aria-label={current.label} className='no-bar flex h-10 shrink-0 items-stretch gap-2 overflow-x-auto border-b border-border px-[calc(var(--page-gutter)-0.375rem)]'>
              {current.tabs.map((tab) => {
                const count = tab.count ? counts[tab.count] ?? 0 : 0;
                const on = tab.to === pathname;
                return (
                  <Link key={tab.to} to={tab.to} aria-current={on ? 'page' : undefined} className={cn('relative flex items-center gap-1.5 whitespace-nowrap rounded-item px-1.5 text-13 focus-inset [--ring-at:-4px]', on ? 'font-medium text-foreground after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-mark' : 'text-muted-foreground hover:text-foreground')}>
                    {/* As wide as when chosen, so choosing moves no other. */}
                    <span className='grid'><span className='[grid-area:1/1]'>{tab.label}</span><span aria-hidden='true' className='invisible font-medium [grid-area:1/1]'>{tab.label}</span></span>
                    {count > 0 && <span className='font-medium text-muted-foreground'>{count.toLocaleString('en')}</span>}
                  </Link>
                );
              })}
            </nav>
          )}
          <main data-slot='sidebar-inset' style={{ '--sheet-h': `calc(100svh - 1rem - 2px${current?.tabs ? ' - 2.5rem' : ''})` } as CSSProperties} className='page-ground relative flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden'>
            <div className='flex min-h-0 w-full flex-1 flex-col px-(--page-gutter) pb-(--page-bottom) pt-(--page-top)'>
              <div className='min-h-0 w-full flex-1'><KeptPages /></div>
            </div>
          </main>
        </div>
      </div>

      <nav aria-label='Main' className='grid shrink-0 grid-cols-4 pb-[env(safe-area-inset-bottom)] lg:hidden'>
        {bar.map(({ label, icon: Icon, to, on, count }) => (
          <Link key={label} to={to} aria-current={on ? 'page' : undefined} className={cn('relative flex h-14 flex-col items-center justify-center gap-1 text-12', on ? 'font-medium text-foreground' : 'text-muted-foreground')}>
            <Icon className='size-[22px]' />{label}
            {!!count && <span className='absolute left-1/2 top-1 ml-3 rounded-full bg-foreground px-1.5 text-12 font-medium leading-4 text-primary-foreground'>{count.toLocaleString('en')}</span>}
          </Link>
        ))}
      </nav>

      <SearchAll open={asking} onClose={() => setAsking(false)} />
    </div>
  );
}

import { Activity, Component, Suspense, lazy, memo, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, type Location } from 'react-router-dom';
import { Button, Spinner } from '@zonsh/ui';
import HomePage from '@/pages/Home';
// Every other page is its own chunk, loaded on its first visit; Home, the landing page, is in the main bundle.
const Discover = lazy(() => import('@/pages/Discover'));
const Search = lazy(() => import('@/pages/Search'));
const Library = lazy(() => import('@/pages/Library'));
const Server = lazy(() => import('@/pages/Server'));
const MasLibrary = lazy(() => import('@/pages/MasLibrary'));
const Torrents = lazy(() => import('@/pages/Torrents'));
const Settings = lazy(() => import('@/pages/Settings'));
const Anime = lazy(() => import('@/pages/Anime'));
const AnimeQueue = lazy(() => import('@/pages/AnimeQueue'));
const AnimeLibrary = lazy(() => import('@/pages/AnimeLibrary'));
const AnimeSettings = lazy(() => import('@/pages/AnimeSettings'));
const AnimeReview = lazy(() => import('@/pages/AnimeReview'));
const Recent = lazy(() => import('@/pages/Recent'));
const QBittorrent = lazy(() => import('@/pages/QBittorrent'));
const Tracks = lazy(() => import('@/pages/Tracks'));
const Encode = lazy(() => import('@/pages/Encode'));
const Genres = lazy(() => import('@/pages/Genres'));
const Doctor = lazy(() => import('@/pages/Doctor'));
const ArtworkLab = lazy(() => import('@/pages/ArtworkLab'));
const MangaLibrary = lazy(() => import('@/pages/MangaLibrary'));
const MangaReview = lazy(() => import('@/pages/MangaReview'));
const Archive = lazy(() => import('@/pages/Archive'));
const MasReview = lazy(() => import('@/pages/MasReview'));
const AnimeGerman = lazy(() => import('@/pages/AnimeGerman'));
const MangaSearch = lazy(() => import('@/pages/MangaSearch'));
const MangaSettings = lazy(() => import('@/pages/MangaSettings'));

// Every page, by its address. Two addresses can show one component (a review and its blacklist): keyed apart,
// each keeps its own state.
const PAGES: Record<string, ReactNode> = {
  '/dashboard': <HomePage />,
  '/mas/discover': <Discover />,
  '/mas/search': <Search />,
  '/mas/filmpalast': <Recent />,
  '/mas/torrents': <Torrents />,
  '/mas/queue': <Library />,
  '/mas/library': <MasLibrary />,
  '/archive': <Archive />,
  '/mas/review': <MasReview />,
  '/a/german': <AnimeGerman />,
  '/mas/settings': <Settings scope='mas' />,
  '/a/search': <Anime />,
  '/a/queue': <AnimeQueue />,
  '/a/library': <AnimeLibrary />,
  '/a/review': <AnimeReview key='review' />,
  '/a/blacklist': <AnimeReview key='blacklist' blacklist />,
  '/a/settings': <AnimeSettings />,
  '/m/search': <MangaSearch />,
  '/m/library': <MangaLibrary />,
  '/m/review': <MangaReview key='review' />,
  '/m/blacklist': <MangaReview key='blacklist' blacklist />,
  '/m/settings': <MangaSettings />,
  '/qbittorrent': <QBittorrent />,
  '/tracks': <Tracks />,
  '/encode': <Encode />,
  '/genres': <Genres />,
  '/doctor': <Doctor />,
  '/artwork-lab': <ArtworkLab />,
  '/library': <Server />,
  '/settings': <Settings scope='global' />,
};

// Old addresses still arrive somewhere: a bookmark, an open tab, a link in a note.
const REDIRECTS: Record<string, string> = {
  '/': '/dashboard',
  '/mas': '/mas/library',
  '/a': '/a/library',
  '/a/discover': '/a/search',
  // Erai-raws is one of Search's sources since Nov 2026.
  '/a/erai': '/a/search?source=erai',
  '/m': '/m/library',
  '/discover': '/mas/discover',
  '/search': '/mas/search',
  '/filmpalast': '/mas/filmpalast',
  '/recent': '/mas/filmpalast',
  '/queue': '/mas/queue',
  '/server': '/library',
  '/anime': '/a/search',
  '/anime/discover': '/a/search',
  '/anime/queue': '/a/queue',
  '/anime/library': '/a/library',
  '/anime/review': '/a/review',
  '/anime/blacklist': '/a/blacklist',
  '/anime/settings': '/a/settings',
};

/** A page that fails takes down itself, not the places around it. After a deploy its chunk may be gone: reloading gets the new one. */
class PageBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className='flex flex-col items-start gap-3 py-10'>
        <p className='text-destructive'>This page broke: {this.state.error.message}</p>
        <Button size='sm' onClick={() => window.location.reload()}>Reload</Button>
      </div>
    );
  }
}

/** One kept page. Memoised: a hidden page renders again only when its own address or visibility changes. */
const KeptPage = memo(function KeptPage({ path, at, visible }: { path: string; at: Location; visible: boolean }) {
  return (
    <Activity mode={visible ? 'visible' : 'hidden'}>
      <PageBoundary>
        <Suspense fallback={<div className='flex min-h-40 items-center justify-center'><Spinner /></div>}>
          <KeptRoutes path={path} at={at} />
        </Suspense>
      </PageBoundary>
    </Activity>
  );
});

/** Its router, apart from the Activity: showing or hiding a page leaves the page as it is
 *  (`<Routes location>` hands the page a new context object whenever it renders). */
const KeptRoutes = memo(function KeptRoutes({ path, at }: { path: string; at: Location }) {
  return (
    <Routes location={at}>
      <Route path={path} element={PAGES[path]} />
    </Routes>
  );
});

/**
 * The pages, each kept once visited: leaving one hides it (React's Activity) instead of taking it down, so coming
 * back is instant -- its state, data and scroll position as they were -- while its effects (timers, polling,
 * fetches) rest until it shows again, when they run and refresh it.
 *
 * A hidden page reads the address it was last shown at, not the one shown now: the anime library must not see the
 * Movies & Shows library's ?show=.
 */
export function KeptPages() {
  const location = useLocation();
  const navigate = useNavigate();
  const active = location.pathname in PAGES ? location.pathname : null;
  // Each visited page and the address it was last shown at, in the order first visited.
  const shown = useRef(new Map<string, Location>());
  // Each page's own scroll position: the pages share one scrolling area.
  const scrolls = useRef(new Map<string, number>());
  const previous = useRef<string | null>(null);
  // Come back to a page by a plain link ("/a/library"): it is shown as it was left, and the address follows.
  // Handed the bare address, a library closed the title open in its split view, and forgot it (Nov 2026).
  let returning: Location | null = null;
  if (active) {
    const before = shown.current.get(active);
    const arriving = previous.current !== null && previous.current !== active;
    if (arriving && before && before.search && !location.search && !location.hash && location.state == null) {
      returning = before;
    } else if (!before || before.search !== location.search || before.hash !== location.hash || before.state !== location.state) {
      // Back at the same address, the page keeps the location it had: nothing of it renders again.
      shown.current.set(active, location);
    }
  }
  useEffect(() => {
    // Without the state it was shown with: "opened from the list" there would make the title's close go
    // Back -- to the page just left, not to the list (Nov 2026).
    if (returning) navigate({ pathname: returning.pathname, search: returning.search, hash: returning.hash }, { replace: true });
  });
  useLayoutEffect(() => {
    const area = document.querySelector<HTMLElement>('[data-slot=sidebar-inset]');
    if (!area || previous.current === active) return;
    if (previous.current) scrolls.current.set(previous.current, area.scrollTop);
    area.scrollTop = active ? scrolls.current.get(active) ?? 0 : 0;
    previous.current = active;
  }, [active]);

  // How many pages are built, for a look from the browser's console.
  useEffect(() => {
    const count = String(shown.current.size);
    if (document.documentElement.dataset.keptPages !== count) document.documentElement.dataset.keptPages = count;
  });

  return (
    <>
      {[...shown.current].map(([path, at]) => (
        <KeptPage key={path} path={path} at={at} visible={path === active} />
      ))}
      {!active && (
        <Routes>
          {Object.entries(REDIRECTS).map(([from, to]) => <Route key={from} path={from} element={<Navigate to={to} replace />} />)}
          <Route path='*' element={<Navigate to='/dashboard' replace />} />
        </Routes>
      )}
    </>
  );
}

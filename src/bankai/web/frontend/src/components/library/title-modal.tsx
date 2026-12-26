import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink } from '@/icons';
import { Button, Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle, Spinner } from '@zonsh/ui';
import { LibraryAddressContext } from '@/components/library/library-page';
// Loaded when a modal first opens: imported directly, the three library pages rode in the main bundle.
const AnimeLibrary = lazy(() => import('@/pages/AnimeLibrary'));
const MasLibrary = lazy(() => import('@/pages/MasLibrary'));
const MangaLibrary = lazy(() => import('@/pages/MangaLibrary'));

/** The library page a title's address leads to ("/a/library?show=…", "/mas/library?movie=…", "/m/library?series=…"). */
const LIBRARIES: Record<string, React.ComponentType> = {
  '/a/library': AnimeLibrary,
  '/mas/library': MasLibrary,
  '/m/library': MangaLibrary,
};

/** Whether an address is a library title this modal can show. */
export function opensInModal(href: string): boolean {
  const url = new URL(href, window.location.origin);
  return url.pathname in LIBRARIES && url.searchParams.size > 0;
}

/**
 * A library title's own page in a modal -- an anime, a film or show, a manga series -- opened where it was
 * clicked (the Now page's posters) instead of leaving for the library. It is the library page itself,
 * reading the open title from the modal (``LibraryAddressContext``), so everything on it works as there;
 * "In the library" goes to it at its own address.
 */
export function TitleModal({ href, title, onClose }: { href: string | null; title?: string; onClose: () => void }) {
  const url = useMemo(() => (href ? new URL(href, window.location.origin) : null), [href]);
  const [search, setSearch] = useState<URLSearchParams>(() => new URLSearchParams(url?.search ?? ''));
  useEffect(() => setSearch(new URLSearchParams(url?.search ?? '')), [url]);
  // Gone to another page from inside it (a link on the title page): the modal goes with it.
  const location = useLocation();
  const [at] = useState(location.pathname);
  useEffect(() => {
    if (href && location.pathname !== at) onClose();
  }, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  const Library = url ? LIBRARIES[url.pathname] : undefined;
  const override = useMemo(() => ({ search, setSearch, close: onClose }), [search, onClose]);
  return (
    <Dialog open={Boolean(href && Library)} onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* The title's own head is the dialog's: its picture runs to the edges, the way to the library over it. */}
      <DialogContent size='xl' className='h-[90dvh] w-[92vw] max-w-none gap-0 overflow-hidden p-0 sm:p-0'>
        <DialogHeader className='sr-only'><DialogTitle>{title ?? 'Library'}</DialogTitle></DialogHeader>
        {url && (
          <Button size='sm' variant='secondary' className='absolute left-3 top-3 z-20' render={<Link to={url.pathname + '?' + search.toString()} onClick={onClose} />} nativeButton={false}>
            <ExternalLink data-icon='inline-start' /> In the library
          </Button>
        )}
        <DialogBody className='page-ground m-0 flex min-h-0 flex-1 flex-col px-(--page-gutter) pb-(--page-bottom) pt-(--page-top) sm:mx-0 sm:px-(--page-gutter)'>
          {Library && (
            <LibraryAddressContext.Provider value={override}>
              <Suspense fallback={<div className='flex min-h-40 items-center justify-center'><Spinner /></div>}>
                <Library />
              </Suspense>
            </LibraryAddressContext.Provider>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { Button, Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@zonsh/ui';
import AnimeLibrary from '@/pages/AnimeLibrary';
import MasLibrary from '@/pages/MasLibrary';
import MangaLibrary from '@/pages/MangaLibrary';
import { LibraryAddressContext } from '@/components/library/library-page';

/** The library page a title's address leads to ("/a/library?show=…", "/mas/library?movie=…", "/m/library?series=…"). */
const LIBRARIES: Record<string, () => React.JSX.Element> = {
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
 * clicked (the Dashboard's Recently added) instead of leaving for the library. It is the library page itself,
 * reading the open title from the modal (``LibraryAddressContext``), so everything on it works as there;
 * "Open in library" goes to it at its own address.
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
      <DialogContent size='xl' className='h-[90dvh] w-[92vw] max-w-none'>
        <DialogHeader className='flex-row items-center justify-between gap-3'>
          <DialogTitle className='truncate'>{title ?? 'Library'}</DialogTitle>
          {url && (
            <Button size='sm' variant='ghost' render={<Link to={url.pathname + '?' + search.toString()} onClick={onClose} />} nativeButton={false}>
              <ExternalLink data-icon='inline-start' /> Open in library
            </Button>
          )}
        </DialogHeader>
        <DialogBody className='flex min-h-0 flex-col'>
          {Library && (
            <LibraryAddressContext.Provider value={override}>
              <Library />
            </LibraryAddressContext.Provider>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

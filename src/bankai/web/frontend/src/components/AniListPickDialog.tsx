import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ExternalLink, Search } from 'lucide-react';
import { toast } from '@/lib/toast';
import { api, type AniListAnime } from '@/lib/api';
import { anilistName, anilistUrl, formatLabel } from '@/lib/anilist';
import { AnimePoster } from '@/components/AnimePoster';
import { Button } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';

/** How long typing pauses before the search runs. */
const DEBOUNCE_MS = 400;

/** What every AniList entry a picker shows has. */
type Entry = { anilist_id: number; romaji?: string | null; english?: string | null; cover?: string | null };

/**
 * Pick an AniList entry: searched by title, or found from a pasted anilist.co link or id. One dialog for anime
 * and manga (each had its own copy): ``search`` asks AniList, ``facts`` is the line under a title, ``url`` its
 * page; ``controls`` sit beside the search field, and a new ``searchKey`` searches again (the manga kind).
 */
export function AniListPicker<T extends Entry>({
  query,
  onClose,
  onPick,
  title,
  description,
  action,
  search: ask,
  facts,
  url,
  linkHint = 'anilist.co',
  controls,
  searchKey,
}: {
  /** What to search for first; null closes the dialog. */
  query: string | null;
  onClose: () => void;
  onPick: (entry: T) => Promise<void>;
  title: string;
  description?: string;
  /** What picking does, on hover. */
  action: string;
  search: (query: string) => Promise<T[]>;
  facts: (entry: T) => string;
  url: (anilistId: number) => string;
  linkHint?: string;
  controls?: ReactNode;
  searchKey?: string;
}) {
  const [input, setInput] = useState('');
  const [results, setResults] = useState<T[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [picking, setPicking] = useState<number | null>(null);
  // Only the newest search may answer: an older one finishing late is dropped.
  const latest = useRef(0);
  const lastQuery = useRef('');
  const asker = useRef(ask);
  asker.current = ask;

  async function search(value: string) {
    const q = value.trim();
    if (!q) return;
    lastQuery.current = q;
    const mine = ++latest.current;
    setSearching(true);
    try {
      const found = await asker.current(q);
      if (mine === latest.current) setResults(found);
    } catch (error: any) {
      if (mine === latest.current) {
        toast.error(error.message);
        setResults([]);
      }
    } finally {
      if (mine === latest.current) {
        setSearching(false);
        setSearched(true);
      }
    }
  }

  // Opened: the given name is searched at once. Asked otherwise while open (``searchKey``, the manga kind):
  // what is typed is searched again. One effect, so a re-open that also resets the kind searches once.
  const opened = useRef<string | null>(null);
  const typed = useRef(input);
  typed.current = input;
  useEffect(() => {
    if (query === null) {
      opened.current = null;
      return;
    }
    if (opened.current !== query) {
      opened.current = query;
      setInput(query);
      setResults([]);
      setSearched(false);
      void search(query);
    } else {
      void search(typed.current);
    }
  }, [query, searchKey]);

  // Typed: searched once typing pauses.
  useEffect(() => {
    if (query === null) return;
    const q = input.trim();
    if (!q || q === lastQuery.current) return;
    const timer = window.setTimeout(() => void search(q), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [input]);

  async function pick(entry: T) {
    setPicking(entry.anilist_id);
    try {
      await onPick(entry);
    } finally {
      setPicking(null);
    }
  }

  return (
    <Dialog open={query !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* Wide: titles run long, and the whole of one is often what tells two entries apart. */}
      <DialogContent size='xl' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          className='flex flex-wrap items-center gap-2'
          onSubmit={(event) => { event.preventDefault(); void search(input); }}
        >
          <Input
            aria-label='Search AniList'
            placeholder={`Title, id or ${linkHint} link`}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            className='min-w-48 flex-1'
          />
          {controls}
          <Button type='submit' variant='secondary' size='icon' aria-label='Search AniList' disabled={searching}>
            {searching ? <Spinner label='Searching AniList' /> : <Search />}
          </Button>
        </form>
        <DialogBody>
          {searching && results.length === 0 ? (
            <div className='flex justify-center py-10'><Spinner label='Searching AniList' /></div>
          ) : results.length === 0 ? (
            searched && <p className='py-10 text-center text-muted-foreground'>Nothing on AniList</p>
          ) : (
            <ul className='grid gap-x-8 lg:grid-cols-2'>
              {results.map((entry) => {
                const shown = anilistName(entry);
                const romaji = entry.romaji && entry.romaji.toLocaleLowerCase() !== shown.toLocaleLowerCase() ? entry.romaji : null;
                return (
                  <li key={entry.anilist_id} className='group flex items-center border-b border-border'>
                    <button type='button' disabled={picking !== null} title={action} onClick={() => void pick(entry)} className='flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-1.5 text-left focus-ring disabled:opacity-50'>
                      <AnimePoster url={entry.cover} title={shown} className='w-10 shrink-0 rounded-[1px]' />
                      <span className='min-w-0 flex-1'>
                        {/* Two lines before they are cut: the whole of a title is often what tells two entries apart. */}
                        <span className='line-clamp-2 text-[13.5px] font-[600] leading-tight group-hover:text-brand' title={shown}>{shown}</span>
                        {romaji && <span className='line-clamp-1 text-[12.5px] text-muted-foreground' title={romaji}>{romaji}</span>}
                        <span className='block font-mono text-[12.5px] text-muted-foreground'>{facts(entry)}</span>
                      </span>
                      {picking === entry.anilist_id && <Spinner className='size-4' />}
                    </button>
                    <a href={url(entry.anilist_id)} target='_blank' rel='noreferrer' title='On AniList' aria-label={shown + ' on AniList'} className='shrink-0 p-2 text-muted-foreground hover:text-foreground focus-ring'><ExternalLink className='size-3.5' /></a>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** Pick an anime on AniList. */
export function AniListPickDialog({
  query,
  onClose,
  onPick,
  title = 'Link to AniList',
  description = '',
  action = 'Link',
}: {
  /** What to search for first; null closes the dialog. */
  query: string | null;
  onClose: () => void;
  onPick: (anime: AniListAnime) => Promise<void>;
  title?: string;
  description?: string;
  /** The pick button's label. */
  action?: string;
}) {
  return (
    <AniListPicker<AniListAnime>
      query={query}
      onClose={onClose}
      onPick={onPick}
      title={title}
      description={description}
      action={action}
      search={async (q) => (await api.anilistSearch(q)).items}
      facts={(anime) => [formatLabel(anime.format), anime.episodes ? anime.episodes + ' eps' : null, anime.year, 'id ' + anime.anilist_id].filter(Boolean).join(', ')}
      url={anilistUrl}
    />
  );
}

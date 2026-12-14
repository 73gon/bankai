import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type AniListAnime } from '@/lib/api';
import { formatLabel } from '@/lib/anilist';
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxStatus } from '@zonsh/ui';

export type Choice = { anilist_id: number; name: string; facts?: string };

const DEBOUNCE_MS = 350;

/**
 * An AniList entry picked by typing: AniList searched by title as one types, or found by a pasted AniList id
 * or anilist.co link. Shows the current one's name; a pick hands its AniList id on. ``suggestions`` (the
 * show's other entries -- its seasons) are listed while nothing new is typed.
 */
export function AnimePicker({ value, onPick, placeholder = 'Anime', className, label = 'Anime', suggestions = [] }: {
  value: { anilist_id: number; name: string } | null;
  suggestions?: Choice[];
  onPick: (anilistId: number) => void;
  placeholder?: string;
  className?: string;
  label?: string;
}) {
  const [results, setResults] = useState<Choice[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState(value?.name ?? '');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  // One object per anime: a new one each render made the field put the name back over what was typed.
  const current = useMemo<Choice | null>(() => (value ? { anilist_id: value.anilist_id, name: value.name } : null), [value?.anilist_id, value?.name]);
  useEffect(() => { setQuery(value?.name ?? ''); }, [value?.anilist_id, value?.name]);
  // The chosen one stays among the items, so the field can show it.
  const searched = query.trim();
  const typing = Boolean(searched) && searched !== value?.name;
  const shown = typing ? results : suggestions;
  const items = current && !shown.some((one) => one.anilist_id === current.anilist_id) ? [...shown, current] : shown;

  return (
    <Combobox
      items={items}
      value={current}
      filter={null}
      inputValue={query}
      itemToStringLabel={(one: Choice) => one.name}
      isItemEqualToValue={(item: Choice, other: Choice) => item.anilist_id === other.anilist_id}
      onValueChange={(one: Choice | null) => { if (one && one.anilist_id !== value?.anilist_id) onPick(one.anilist_id); }}
      onInputValueChange={(next, { reason }) => {
        setQuery(next);
        clearTimeout(timer.current);
        if (reason === 'item-press') return;
        const words = next.trim();
        if (!words || words === value?.name) {
          setResults([]);
          setLoading(false);
          return;
        }
        setLoading(true);
        const mine = ++latest.current;
        timer.current = setTimeout(() => {
          api.anilistSearch(words)
            .then(({ items: found }) => {
              if (mine !== latest.current) return;
              setResults(found.map((anime: AniListAnime) => ({
                anilist_id: anime.anilist_id,
                name: anime.name || anime.romaji || anime.english || 'AniList ' + anime.anilist_id,
                facts: [formatLabel(anime.format), anime.episodes ? anime.episodes + ' eps' : null, anime.year, 'id ' + anime.anilist_id].filter(Boolean).join(' · '),
              })));
            })
            .catch(() => { if (mine === latest.current) setResults([]); })
            .finally(() => { if (mine === latest.current) setLoading(false); });
        }, DEBOUNCE_MS);
      }}
    >
      <ComboboxInput size='sm' placeholder={placeholder} aria-label={label} className={className} title={value?.name} />
      <ComboboxContent aria-busy={loading || undefined} className='min-w-80'>
        <ComboboxStatus loading={loading} className={!loading && (typing ? results.length : true) ? 'text-[0.7rem]' : undefined}>
          {loading ? 'Searching AniList…' : !typing ? (suggestions.length ? 'Its seasons — or type a title, an AniList id or link' : 'Type a title, an AniList id or an anilist.co link.') : null}
        </ComboboxStatus>
        <ComboboxEmpty>{!loading && typing ? 'Nothing on AniList by that name. Try the romaji title or paste the id.' : null}</ComboboxEmpty>
        <ComboboxList>
          {(one: Choice) => (
            <ComboboxItem key={one.anilist_id} value={one}>
              <span className='flex min-w-0 flex-col'>
                <span className='truncate'>{one.name}</span>
                {one.facts && <span className='font-mono text-[0.68rem] text-muted-foreground'>{one.facts}</span>}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

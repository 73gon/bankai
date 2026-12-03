import { useState } from 'react';
import { api, type MangaEntry, type MangaKind } from '@/lib/api';
import { anilistMangaUrl, formatLabel } from '@/lib/anilist';
import { AniListPicker } from '@/components/AniListPickDialog';
import { ToggleGroup, ToggleGroupItem } from '@zonsh/ui';

/** What a manga entry is, in one line: "Manga · 16 vols · 2020 · id 117195". */
export function mangaFacts(entry: Pick<MangaEntry, 'format' | 'volumes' | 'chapters' | 'year' | 'anilist_id'>): string {
  return [
    formatLabel(entry.format),
    entry.volumes ? entry.volumes + ' vols' : entry.chapters ? entry.chapters + ' ch' : null,
    entry.year,
    'id ' + entry.anilist_id,
  ].filter(Boolean).join(' · ');
}

/** Pick a manga or light novel on AniList: searched by title, or found from a pasted anilist.co link or id. */
export function MangaPickDialog({
  query,
  kind: initialKind = null,
  onClose,
  onPick,
  title = 'Choose the series',
  description = '',
  action = 'Choose',
}: {
  /** What to search for first; null closes the dialog. */
  query: string | null;
  /** Which kind to search first; null searches both. */
  kind?: MangaKind | null;
  onClose: () => void;
  onPick: (entry: MangaEntry) => Promise<void>;
  title?: string;
  description?: string;
  action?: string;
}) {
  const [kind, setKind] = useState<MangaKind | 'all'>(initialKind ?? 'all');
  // Opened again: from the kind it is opened with (set while rendering, so the first search already has it).
  const [openedFor, setOpenedFor] = useState(query);
  if (query !== openedFor) {
    setOpenedFor(query);
    setKind(initialKind ?? 'all');
  }
  return (
    <AniListPicker<MangaEntry>
      query={query}
      onClose={onClose}
      onPick={onPick}
      title={title}
      description={description}
      action={action}
      search={async (q) => (await api.mangaAnilistSearch(q, kind === 'all' ? null : kind)).items}
      facts={mangaFacts}
      url={anilistMangaUrl}
      linkHint='anilist.co/manga'
      emptyHint='Try the romaji title, the English one, or paste the anilist.co link.'
      searchKey={kind}
      controls={
        <ToggleGroup
          value={[kind]}
          onValueChange={(values) => {
            if (values[0]) setKind(values[0] as MangaKind | 'all');
          }}
          aria-label='Manga or light novels'
        >
          <ToggleGroupItem value='all'>Both</ToggleGroupItem>
          <ToggleGroupItem value='manga'>Manga</ToggleGroupItem>
          <ToggleGroupItem value='novel'>Light novels</ToggleGroupItem>
        </ToggleGroup>
      }
    />
  );
}

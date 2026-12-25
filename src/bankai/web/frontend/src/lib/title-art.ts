import { useEffect, useMemo, useState } from 'react';
import { api, pagePaths, recall, type TitleArt } from '@/lib/api';

/** A TMDB picture at a width it offers ("w780", "w1280"), not the original. */
export function sized(url: string | null | undefined, width: string): string | undefined {
  return url?.replace(/(image\.tmdb\.org\/t\/p\/)(?:w\d+|original)/, `$1${width}`) ?? undefined;
}

export interface ArtIndex {
  tmdb: (kind: 'movie' | 'show', id: number | null | undefined) => TitleArt | undefined;
  anilist: (ids: Array<number | null | undefined> | number | null | undefined) => TitleArt | undefined;
  /** By name and year, where a row has no id (a job). */
  named: (name: string, year?: number | null) => TitleArt | undefined;
  size: number;
}

const plain = (name: string) => name.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
let asked: Promise<{ titles: TitleArt[] }> | null = null;

/** Every library title's backdrop, logo and poster; asked for once a page load, the last answer shown at once. */
export function useTitleArt(): ArtIndex {
  const [titles, setTitles] = useState<TitleArt[]>(() => recall<{ titles: TitleArt[] }>(pagePaths.titleArt)?.titles ?? []);
  useEffect(() => {
    let alive = true;
    asked ??= api.titleArt();
    asked.then((answer) => { if (alive) setTitles(answer.titles ?? []); }, () => { asked = null; });
    return () => { alive = false; };
  }, []);
  return useMemo(() => {
    const byTmdb = new Map<string, TitleArt>();
    const byAnilist = new Map<number, TitleArt>();
    const byName = new Map<string, TitleArt>();
    for (const title of titles) {
      if (title.tmdb_id && title.library !== 'anime') byTmdb.set(title.kind + ':' + title.tmdb_id, title);
      for (const id of title.anilist_ids) byAnilist.set(id, title);
      byName.set(plain(title.name), title);
      if (title.year) byName.set(plain(title.name) + ':' + title.year, title);
    }
    return {
      size: titles.length,
      tmdb: (kind, id) => (id ? byTmdb.get(kind + ':' + id) : undefined),
      anilist: (ids) => (Array.isArray(ids) ? ids : [ids]).map((id) => (id ? byAnilist.get(id) : undefined)).find(Boolean),
      named: (name, year) => byName.get(plain(name) + (year ? ':' + year : '')),
    };
  }, [titles]);
}

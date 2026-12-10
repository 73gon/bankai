import { useEffect, useReducer } from 'react';
import { api, type MagnetTarget, type MatchEpisodes } from '@/lib/api';

/**
 * The episodes a torrent file can be matched to, per anime: asked once per anime for the whole page (a batch of
 * ten Fire Force releases asks once), kept under every AniList entry of the show, so any of its seasons' ids
 * finds it.
 */
const known = new Map<number, MatchEpisodes>();
const asking = new Map<number, Promise<MatchEpisodes>>();
const listeners = new Set<() => void>();

export function catalogOf(aid: number | null | undefined): MatchEpisodes | undefined {
  return aid ? known.get(aid) : undefined;
}

export function loadCatalog(aid: number): Promise<MatchEpisodes> {
  const have = known.get(aid);
  if (have) return Promise.resolve(have);
  let pending = asking.get(aid);
  if (!pending) {
    pending = api.animeMatchEpisodes(aid).then((catalog) => {
      known.set(aid, catalog);
      for (const target of catalog.targets) if (!known.has(target.anilist_id)) known.set(target.anilist_id, catalog);
      listeners.forEach((listener) => listener());
      return catalog;
    }).finally(() => asking.delete(aid));
    asking.set(aid, pending);
  }
  return pending;
}

/** Re-renders when a catalogue comes in; asks for the given anime's. */
export function useCatalogs(aids: Array<number | null | undefined>): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    listeners.add(bump);
    return () => { listeners.delete(bump); };
  }, []);
  const wanted = [...new Set(aids.filter((aid): aid is number => Boolean(aid)))].sort().join(',');
  useEffect(() => {
    for (const aid of wanted ? wanted.split(',').map(Number) : []) if (!known.has(aid)) void loadCatalog(aid).catch(() => undefined);
  }, [wanted]);
}

/** The season and episode a torrent file's name says ("S03E15"; "- 07" gives no season). */
export function fileNumber(name: string, episode?: unknown): { season: number | null; episode: number | null } {
  const marked = /S(\d{1,2})E(\d{1,4})/i.exec(name);
  if (marked) return { season: Number(marked[1]), episode: Number(marked[2]) };
  return { season: null, episode: typeof episode === 'number' ? episode : null };
}

export function seasonTargets(catalog: MatchEpisodes, season: number): MagnetTarget[] {
  return catalog.targets.filter((target) => target.season === season).sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));
}

/** The season an AniList entry is in the show: the first holding one of its episodes. */
export function seasonOfEntry(catalog: MatchEpisodes, aid: number): number | undefined {
  return catalog.targets.find((target) => target.anilist_id === aid)?.season ?? catalog.seasons[0]?.season;
}

/**
 * The episode of ``season`` a file is, by the numbers in its name. Its own number when the season has it and
 * the name says this season (or none); a name numbering on past its season ("S03E15" of a third season of 12)
 * counts through the seasons between -- Fire Force's "S03E15" is the library's S04E03. Nothing found: ''.
 */
export function remap(catalog: MatchEpisodes, season: number, file: { name: string; episode?: unknown }): string {
  const said = fileNumber(file.name, file.episode);
  if (said.episode == null) return '';
  const inSeason = seasonTargets(catalog, season);
  const byNumber = (n: number) => inSeason.find((target) => target.episode === n)?.key ?? '';
  const from = said.season ?? 1;
  if (season > from) {
    let before = 0;
    for (let s = from; s < season; s += 1) before += catalog.targets.filter((target) => target.season === s).length;
    const counted = byNumber(said.episode - before);
    if (counted && said.episode > before) return counted;
  }
  return byNumber(said.episode);
}

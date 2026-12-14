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
  if (typeof episode === 'number') return { season: null, episode };
  // "Show - 07 [1080p].mkv", "gsac720-01.mkv", "Show E07.mkv": the number before the tags and the extension.
  const dashed = /\s-\s(\d{1,4})(?:v\d)?(?:\s|\.|\[|\(|$)/.exec(name);
  if (dashed) return { season: null, episode: Number(dashed[1]) };
  const last = /(?:^|[\s._-])(?:e|ep)?(\d{1,4})(?:v\d)?(?:[\s._-]*(?:\[[^\]]*\]|\([^)]*\)))*\.[a-z0-9]{2,4}$/i.exec(name);
  return { season: null, episode: last ? Number(last[1]) : null };
}

/** An AniList entry's episodes, in its own order. */
export function entryTargets(catalog: MatchEpisodes, aid: number): MagnetTarget[] {
  return catalog.targets.filter((target) => target.anilist_id === aid).sort((a, b) => a.anilist_episode - b.anilist_episode);
}

export function entryName(catalog: MatchEpisodes | undefined, aid: number | undefined): string | undefined {
  return catalog?.entries?.find((entry) => entry.anilist_id === aid)?.name;
}

/**
 * The episode of AniList entry ``aid`` a file is, by the numbers in its name: the entry's own episode of that
 * number -- or, a name numbering on past its season ("S03E15" where season 3 has 12), counted through the
 * seasons between: Fire Force's "S03E15" is Season 3 Part 2's episode 3. Nothing found: ''.
 */
export function remapEntry(catalog: MatchEpisodes, aid: number, file: { name: string; episode?: unknown }): string {
  const said = fileNumber(file.name, file.episode);
  if (said.episode == null) return '';
  const mine = entryTargets(catalog, aid);
  const season = mine[0]?.season;
  if (said.season != null && season != null && season > said.season) {
    const before = catalog.targets.filter((target) => (target.season ?? 0) >= said.season! && (target.season ?? 0) < season).length;
    const counted = said.episode > before ? mine.find((target) => target.episode === said.episode! - before) : undefined;
    if (counted) return counted.key;
  }
  return mine.find((target) => target.anilist_episode === said.episode)?.key ?? '';
}

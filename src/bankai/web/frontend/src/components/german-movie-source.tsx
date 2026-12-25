import { toast } from '@/lib/toast';
import { api, type SearchResult } from '@/lib/api';
import { releaseTier } from '@/components/GermanRelease';

/**
 * A film's German source (components/find/title-dialog.tsx): the stream sites' results in the order to take them,
 * a link of one's own as one of them, and the year asked for when the server needs one.
 */

export function streamSiteFromUrl(raw: string): string {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    const isHost = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    if (isHost('filmpalast.to')) return 'filmpalast';
    if (['burningseries.ac', 'bs.to', 'bs.cine.to'].some(isHost)) return 'burningseries';
    if (isHost('aniworld.to')) return 'aniworld';
    if (isHost('kinox.to')) return 'kinox';
  } catch {
    // The API performs the authoritative URL validation.
  }
  return 'unknown';
}

export function validStreamUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname;
  } catch {
    return false;
  }
}

export function siteLabel(site: string): string {
  if (site === 'burningseries' || site === 'bs.to') return 'Burning Series';
  if (site === 'filmpalast') return 'Filmpalast';
  if (site === 'unknown' || site === 'custom') return 'Own link';
  return site;
}

/** A pasted link as the one result to queue, or null when the term is a search. */
export function linkAsResult(term: string, film: { name: string; year?: number | null }): SearchResult | null {
  if (!/^https?:\/\/\S+$/i.test(term)) return null;
  return { site: streamSiteFromUrl(term), title: film.name, year: film.year ?? null, kind: 'movie', url: term };
}

/** Queues the film from ``source``, asking for its year when the server needs one. True once it is queued. */
export async function queueGermanMovie(
  film: { name: string; year?: number | null },
  german: string | null,
  source: SearchResult,
): Promise<boolean> {
  const send = (year: number | undefined) =>
    api.queueMovie({ title: film.name, german: german ?? undefined, url: source.url, site: source.site, year });
  let year = film.year ?? undefined;
  try {
    try {
      await send(year);
    } catch (err: any) {
      if (err?.message !== 'year_required') throw err;
      const entered = window.prompt(`Enter the release year for "${film.name}":`, '');
      const y = entered ? parseInt(entered.trim(), 10) : NaN;
      if (!y || y < 1900 || y > 2100) {
        toast.error('A valid release year is required to queue this movie.');
        return false;
      }
      year = y;
      await send(year);
    }
    toast.success(`Queued ${film.name}${year ? ` (${year})` : ''}`);
    return true;
  } catch (e: any) {
    toast.error(e.message);
    return false;
  }
}

const plain = (text: string) => text.toLocaleLowerCase().replace(/\*?\(?\b(?:19|20)\d{2}\b\)?\*?/g, '').replace(/[^\p{L}\p{N}]+/gu, '');

/** Whether a site's result is this very film: named like it (or its German name) and of its year, where both say one. */
export function isFilm(result: SearchResult, names: Array<string | null | undefined>, year?: number | null): boolean {
  if (/\bS\d{1,2}E\d{1,3}\b/i.test(result.title)) return false;
  if (year && result.year && Math.abs(result.year - year) > 1) return false;
  return names.some((name) => name && plain(name) === plain(result.title));
}

/** The results in the order to take them: the one checked to answer, then this film's, a cinema recording after a proper release. */
export function rankSources(results: SearchResult[], film: { names: Array<string | null | undefined>; year?: number | null; verified?: string | null }): SearchResult[] {
  const rank = (result: SearchResult) => {
    if (result.url === film.verified) return 0;
    const poor = result.release_name && releaseTier(result.release_name)?.risky ? 1 : 0;
    if (isFilm(result, film.names, film.year)) return 1 + poor;
    return 3 + (film.year && result.year === film.year ? 0 : 1);
  };
  return results.map((result, at) => ({ result, at })).sort((a, b) => rank(a.result) - rank(b.result) || a.at - b.at).map(({ result }) => result);
}

import { Link2, Loader2, Plus } from 'lucide-react';
import { Button, Input, Separator } from '@zonsh/ui';
import { toast } from '@/lib/toast';
import { api, type SearchResult } from '@/lib/api';
import { StatusTag } from '@/components/status-tag';
import { GermanRelease } from '@/components/GermanRelease';

/**
 * A film's German source, picked the same way on Discover and Search: the stream sites' results to queue,
 * a link of one's own, and the year asked for when the server needs one. Both pages carried their own copy.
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
  if (site === 'unknown' || site === 'custom') return 'Custom mirror';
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

/** The stream sites' results for a film, each with its Queue button. */
export function MovieSourceList({
  results,
  busyUrl,
  verifiedUrl,
  onQueue,
}: {
  results: SearchResult[];
  busyUrl: string | null;
  verifiedUrl?: string | null;
  onQueue: (result: SearchResult) => void;
}) {
  return (
    <div className='max-h-[55vh] space-y-2 overflow-auto pr-1'>
      {results.map((r) => (
        <div key={`${r.site}-${r.url}`} className='flex items-center justify-between gap-3 rounded-control border border-field-edge p-3'>
          <div className='min-w-0'>
            <div className='flex items-center gap-2'>
              <span className='truncate font-medium text-foreground'>{r.title}</span>
              {r.year && <span className='font-mono text-xs tabular-nums text-muted-foreground'>{r.year}</span>}
            </div>
            <StatusTag variant='muted' className='mt-1'>
              {siteLabel(r.site)}
            </StatusTag>
            {verifiedUrl === r.url && (
              <StatusTag variant='success' className='ml-2 mt-1'>
                Verified German source
              </StatusTag>
            )}
            <GermanRelease value={r.release_name} />
          </div>
          <Button size='sm' variant='secondary' onClick={() => onQueue(r)} disabled={busyUrl === r.url}>
            {busyUrl === r.url ? <Loader2 className='h-4 w-4 animate-spin' /> : <Plus className='h-4 w-4' />}
            Queue
          </Button>
        </div>
      ))}
    </div>
  );
}

/** A German link of one's own for a film, in place of the stream sites' results. */
export function OwnMovieSource({
  film,
  value,
  onChange,
  busyUrl,
  onQueue,
}: {
  film: { name: string; year?: number | null };
  value: string;
  onChange: (value: string) => void;
  busyUrl: string | null;
  onQueue: (result: SearchResult) => void;
}) {
  const url = value.trim();
  const queue = () => {
    if (!validStreamUrl(url)) {
      toast.error('Paste a valid http(s) German source link.');
      return;
    }
    onQueue({ site: streamSiteFromUrl(url), title: film.name, year: film.year ?? null, kind: 'movie', url });
  };
  return (
    <div className='flex flex-col gap-3'>
      <Separator label='or use your own source' />
      <div className='flex flex-col gap-2 rounded-control surface-container p-3'>
        <div className='flex items-center gap-2 text-sm font-medium text-foreground'>
          <Link2 className='size-4' /> Use your own German source
        </div>
        <p className='text-xs text-muted-foreground'>
          Paste a direct VOE, Vidmoly, Vinovo, Filmpalast, or other German video link. It will be used instead of the unavailable automatic result.
        </p>
        <div className='flex flex-col gap-2 sm:flex-row'>
          <Input
            type='url'
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && queue()}
            placeholder='https://voe.sx/e/…'
            aria-label='Direct German movie source URL'
            className='flex-1'
          />
          <Button variant='secondary' onClick={queue} disabled={!url || busyUrl === url}>
            {busyUrl === url ? <Loader2 className='animate-spin' /> : <Plus data-icon='inline-start' />}
            Queue with link
          </Button>
        </div>
      </div>
    </div>
  );
}

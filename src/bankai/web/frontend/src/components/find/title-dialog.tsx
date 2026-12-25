import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CornerDownLeft, Plus, Search } from '@/icons';
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, Spinner, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { FollowPanel, MovieTorrentPanel } from '@/components/EnglishTorrent';
import { GermanRelease } from '@/components/GermanRelease';
import { isFilm, linkAsResult, queueGermanMovie, rankSources, siteLabel, validStreamUrl } from '@/components/german-movie-source';
import { StatusTag } from '@/components/status-tag';
import { api, type DiscoverItem, type EpisodeItem, type SearchResult } from '@/lib/api';
import { toast } from '@/lib/toast';

/**
 * A film or show found on Discover or Search, on its way into the library: as the German dub of a stream site put on
 * the best picture, or as a torrent as it is. The best source is chosen when it opens, so Queue is all that is left.
 */
export function TitleDialog({ item, onClose }: { item: DiscoverItem | null; onClose: () => void }) {
  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='xl' className='h-[84dvh] max-w-[76rem]'>
        {item && <TitleSteps key={`${item.kind}-${item.tmdb_id}-${item.name}`} item={item} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function TitleSteps({ item, onClose }: { item: DiscoverItem; onClose: () => void }) {
  const [title, setTitle] = useState(item);
  const [german, setGerman] = useState<string | null>(null);
  // The German name first (the stream sites list by it); null while it is looked up.
  const [sourceName, setSourceName] = useState<string | null>(item.tmdb_id ? null : item.name);
  const [way, setWay] = useState<'dub' | 'torrent'>('dub');
  // Asked for when first looked at (its indexers are slow), kept when looked away from.
  const [torrents, setTorrents] = useState(false);
  const film = item.kind === 'movie';

  useEffect(() => {
    if (!item.tmdb_id) return;
    let alive = true;
    api.discoverGerman(item.tmdb_id, item.kind).then((details) => {
      if (!alive) return;
      setTitle((old) => ({ ...old, name: details.english || old.name, year: details.year || old.year, release_date: details.release_date || old.release_date }));
      if (details.german) setGerman(details.german);
      setSourceName(details.german || item.name);
    }, (error: any) => {
      if (!alive) return;
      toast.error(error.message);
      setSourceName(item.name);
    });
    return () => { alive = false; };
  }, [item]);

  return (
    <>
      <DialogHeader className='sr-only'><DialogTitle>{title.name}</DialogTitle></DialogHeader>
      <div className='flex min-h-0 flex-1 flex-col'>
        <div className='flex flex-wrap items-end gap-4 border-b border-border pb-3'>
          <AnimePoster url={item.poster_url} title={item.name} className='w-20 shrink-0 rounded-[4px] max-sm:w-14' />
          <div className='flex min-w-0 flex-1 flex-col gap-1'>
            <h2 className='font-display truncate pr-8 text-[22px]' title={title.name}>{title.name}</h2>
            <p className='flex flex-wrap gap-x-3 font-mono text-[13px] text-foreground-soft'>
              {title.year && <span>{title.year}</span>}
              <span>{film ? 'Film' : 'Show'}</span>
              {german && german !== title.name && <span className='text-foreground'>{german}</span>}
              {(item.in_library || item.added) && <span className='text-success'>Have it</span>}
            </p>
            {item.overview && <p className='line-clamp-2 max-w-[90ch] text-[13px] leading-snug text-muted-foreground max-sm:hidden' title={item.overview}>{item.overview}</p>}
          </div>
          <ToggleGroup aria-label='Get it as' value={[way]} onValueChange={(values) => {
            if (!values[0]) return;
            setWay(values[0] as typeof way);
            if (values[0] === 'torrent') setTorrents(true);
          }}>
            <ToggleGroupItem value='dub'>German dub</ToggleGroupItem>
            <ToggleGroupItem value='torrent' disabled={!item.tmdb_id}>Torrent</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className={cn('flex min-h-0 flex-1 flex-col', way !== 'dub' && 'hidden')}>
          {sourceName === null ? <Waiting>Looking up the German title</Waiting>
            : film ? <FilmDub title={title} german={german} first={sourceName} onDone={onClose} />
              : <ShowDub title={title} first={sourceName} onDone={onClose} />}
        </div>
        <div className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto pt-3', way !== 'torrent' && 'hidden')}>
          {torrents && item.tmdb_id && (film ? <MovieTorrentPanel tmdbId={item.tmdb_id} /> : <FollowPanel tmdbId={item.tmdb_id} />)}
        </div>
      </div>
    </>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return <p className='flex items-center gap-2 py-6 text-[13px] text-muted-foreground'><Spinner className='size-4' /> {children}</p>;
}

/** The German title the stream sites are asked for, or a stream link taken as it is. */
function SourceField({ value, onChange, onSearch, busy, link }: { value: string; onChange: (value: string) => void; onSearch: () => void; busy: boolean; link: boolean }) {
  return (
    <form className='flex items-center gap-2.5 border-b border-border' onSubmit={(event) => { event.preventDefault(); onSearch(); }}>
      <Search className='size-4 shrink-0 text-muted-foreground' aria-hidden='true' />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={link ? 'German title, or a stream link (VOE, Vidmoly, Vinovo, Filmpalast)' : 'German title'}
        aria-label={link ? 'German title or stream link' : 'German title'}
        className='h-10 min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground'
      />
      <Button type='submit' size='sm' variant='ghost' disabled={busy || !value.trim()}>{busy ? <Spinner className='size-3.5' /> : <CornerDownLeft data-icon='inline-start' />} Search</Button>
    </form>
  );
}

function FilmDub({ title, german, first, onDone }: { title: DiscoverItem; german: string | null; first: string; onDone: () => void }) {
  const verified: SearchResult | null = title.available && title.filmpalast_url
    ? { site: 'filmpalast', title: first, year: title.year, kind: 'movie', url: title.filmpalast_url }
    : null;
  const [term, setTerm] = useState(first);
  const [results, setResults] = useState<SearchResult[]>(verified ? [verified] : []);
  const [chosen, setChosen] = useState<string | null>(verified?.url ?? null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);

  async function search(text: string, opening: boolean) {
    const words = text.trim();
    if (!words) return;
    const link = linkAsResult(words, title);
    if (link) {
      setResults((old) => [link, ...old.filter((result) => result.url !== link.url)]);
      setChosen(link.url);
      return;
    }
    const ask = ++asked.current;
    setLoading(true);
    try {
      const found = (await api.search(words, 'movie')).results;
      if (ask !== asked.current) return;
      const same = verified && found.find((result) => result.url === verified.url);
      const all = opening && verified
        ? [{ ...verified, release_name: same?.release_name }, ...found.filter((result) => result.url !== verified.url)]
        : found;
      const names = [title.name, german, first, words];
      const ranked = rankSources(all, { names, year: title.year, verified: title.filmpalast_url });
      setResults(ranked);
      // Chosen for the user only where it is this film: a search for "Dune" finds a dozen others.
      const best = ranked[0];
      setChosen(best && (best.url === title.filmpalast_url || isFilm(best, names, title.year)) ? best.url : null);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      if (ask === asked.current) setLoading(false);
    }
  }
  useEffect(() => {
    setTerm(first);
    void search(first, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first]);

  const source = results.find((result) => result.url === chosen);
  async function queue() {
    if (!source) return;
    setBusy(true);
    const queued = await queueGermanMovie(title, german, source);
    setBusy(false);
    if (queued) onDone();
  }

  return (
    <>
      <SourceField link value={term} onChange={setTerm} onSearch={() => void search(term, false)} busy={loading} />
      <DialogBody className='min-h-0 flex-1 overflow-y-auto py-0'>
        {loading && results.length === 0 ? <Waiting>Asking the stream sites</Waiting> : results.length === 0 ? (
          <p className='py-6 text-[13px] text-muted-foreground'>No German stream. Another title, or a link of your own.</p>
        ) : (
          <div role='radiogroup' aria-label='German source'>
            {results.map((result) => {
              const on = result.url === chosen;
              return (
                <button
                  key={result.site + result.url}
                  type='button'
                  role='radio'
                  aria-checked={on}
                  onClick={() => setChosen(result.url)}
                  className={cn('flex w-full cursor-pointer items-center gap-3 border-b border-border px-2 py-2 text-left focus-ring', on ? 'bg-raised' : 'hover:bg-raised/60')}
                >
                  <Mark on={on} />
                  <span className='flex min-w-0 flex-1 flex-col'>
                    <span className='flex items-baseline gap-2'>
                      <span className='truncate font-semibold'>{result.title}</span>
                      {result.year && <span className='font-mono text-[12.5px] text-muted-foreground'>{result.year}</span>}
                      {result.url === title.filmpalast_url && <StatusTag variant='success'>Checked</StatusTag>}
                    </span>
                    {result.release_name ? <GermanRelease value={result.release_name} /> : result.site === 'unknown' && <span className='truncate font-mono text-[12.5px] text-muted-foreground'>{result.url}</span>}
                  </span>
                  <span className='shrink-0 font-mono text-[12.5px] text-muted-foreground'>{siteLabel(result.site)}</span>
                </button>
              );
            })}
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button onClick={() => void queue()} disabled={!source || busy}>
          {busy ? <Spinner /> : <Plus data-icon='inline-start' />} Queue{source ? ` from ${siteLabel(source.site)}` : ''}
        </Button>
      </DialogFooter>
    </>
  );
}

function Mark({ on }: { on: boolean }) {
  return <span aria-hidden='true' className={cn('size-3.5 shrink-0 rounded-full border', on ? 'border-[4px] border-brand' : 'border-foreground/30')} />;
}

// "S02E01", "Staffel 2", "Season 2" in a source's title or address.
function parseSeason(text: string): number | null {
  const found = text.match(/s(\d{1,2})\s*e\d{1,3}/i) || text.match(/\bstaffel\s*(\d+)/i) || text.match(/\bseason\s*(\d+)/i);
  return found ? Number(found[1]) : null;
}

/** The series' name: without a year and what names a season or episode. */
function cleanSeriesTitle(text: string): string {
  return text
    .replace(/\s*[\(\[]?\b(19|20)\d{2}\b[\)\]]?/g, '')
    .replace(/\s*[-–:]?\s*(s\d{1,2}\s*e\d{1,3}|staffel\s*\d+|season\s*\d+).*$/i, '')
    .trim();
}

/** "1-3, 7" as numbers. */
function episodeNumbers(text: string): number[] {
  return text.split(',').flatMap((part) => {
    const span = part.trim().match(/^(\d+)\s*-\s*(\d+)$/);
    if (span) return Array.from({ length: Math.max(0, Number(span[2]) - Number(span[1]) + 1) }, (_, index) => Number(span[1]) + index);
    return part.trim() ? [Number(part.trim())] : [];
  }).filter((number) => !Number.isNaN(number));
}

/** An episode's own name out of what a site calls it: "Show S01E01 Show.S01E01.Das.Ende.GERMAN.1080p-GRP" is "Das Ende". */
function episodeName(title: string | null): string | null {
  if (!title) return null;
  const rest = title.split(/S\d{1,2}E\d{1,3}/i).pop()!.trim();
  const words = (/\s/.test(rest) ? rest : rest.replace(/\./g, ' ')).replace(/\b(?:german|multi|1080p|2160p|720p|480p|web|bluray|hdtv|dvdrip)\b.*$/i, '').replace(/^[\s:–-]+|[\s:–-]+$/g, '');
  return words || null;
}

const OWN = 'own-links';
const two = (value: number) => String(value).padStart(2, '0');

function ShowDub({ title, first, onDone }: { title: DiscoverItem; first: string; onDone: () => void }) {
  const [term, setTerm] = useState(first);
  // One result per site: a site's results differ only in the season they name.
  const [sources, setSources] = useState<SearchResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [site, setSite] = useState<string>('');
  const [series, setSeries] = useState('');
  const [seasons, setSeasons] = useState<number[]>([]);
  const [season, setSeason] = useState('1');
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [links, setLinks] = useState<Record<number, string>>({});
  // Without a source that lists episodes: which ones, typed.
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const own = site === OWN;
  const source = sources.find((result) => result.site === site) ?? null;

  async function loadEpisodes(from: SearchResult, which: string, name: string, pickAll: boolean) {
    setLoadingEpisodes(true);
    if (!pickAll) setPicked(new Set());
    try {
      const answer = await api.episodes(name.trim(), Number(which) || 1, from.site);
      setEpisodes(answer.episodes);
      if (pickAll) setPicked(new Set(answer.episodes.map((episode) => episode.episode)));
    } catch (error: any) {
      toast.error(error.message);
      setEpisodes([]);
    } finally {
      setLoadingEpisodes(false);
    }
  }

  async function search(text: string) {
    const words = text.trim();
    if (!words) return;
    setLoading(true);
    setLinks({});
    try {
      const found = (await api.search(words, 'show')).results;
      const one = found.filter((result, at) => found.findIndex((other) => other.site === result.site) === at);
      const known = [...new Set(found.map((result) => parseSeason(result.title) ?? parseSeason(result.url)).filter((value): value is number => Boolean(value)))].sort((a, b) => a - b);
      setSources(one);
      setSeasons(known);
      setEpisodes([]);
      setPicked(new Set());
      if (one.length) {
        const name = cleanSeriesTitle(one[0].title) || words || one[0].title;
        const which = String(known[0] ?? 1);
        setSite(one[0].site);
        setSeries(name);
        setSeason(which);
        void loadEpisodes(one[0], which, name, true);
      } else setSite('');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
      setSearched(true);
    }
  }
  useEffect(() => {
    setTerm(first);
    void search(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first]);

  function chooseSite(next: string) {
    setSite(next);
    if (next === OWN) {
      setPicked(new Set(Object.entries(links).filter(([, url]) => url.trim()).map(([episode]) => Number(episode))));
      if (!episodes.length && sources[0]) void loadEpisodes(sources[0], season, series, false);
      return;
    }
    const from = sources.find((result) => result.site === next);
    if (!from) return;
    const name = cleanSeriesTitle(from.title) || term || from.title;
    setSeries(name);
    void loadEpisodes(from, season, name, true);
  }
  function chooseSeason(next: string) {
    setSeason(next);
    setLinks({});
    const from = source ?? sources[0];
    if (from && next) void loadEpisodes(from, next, series, !own);
  }
  function setLink(episode: number, url: string) {
    setLinks((old) => ({ ...old, [episode]: url }));
    setPicked((old) => {
      const next = new Set(old);
      if (url.trim()) next.add(episode);
      else next.delete(episode);
      return next;
    });
  }

  async function queue() {
    const chosen = [...picked].sort((a, b) => a - b);
    const wrong = own ? chosen.find((episode) => !validStreamUrl(links[episode] || '')) : undefined;
    if (wrong != null) {
      toast.error(`Episode ${wrong} needs a http(s) link`);
      return;
    }
    setBusy(true);
    try {
      const show = (sources.length ? series : title.name).trim();
      const some = sources.length ? chosen : episodeNumbers(typed);
      await api.queueShow({
        show,
        season: Number(season) || 1,
        episodes: own ? undefined : some.length ? some : undefined,
        site: own ? undefined : source?.site,
        custom_episodes: own
          ? chosen.map((episode) => ({ episode, title: episodes.find((one) => one.episode === episode)?.title || undefined, url: links[episode].trim() }))
          : undefined,
      });
      toast.success(`Queued ${show} S${two(Number(season) || 1)}, ${some.length || 'all'} episode${some.length === 1 ? '' : 's'}`);
      onDone();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  const count = picked.size;
  return (
    <>
      <SourceField link={false} value={term} onChange={setTerm} onSearch={() => void search(term)} busy={loading} />
      <DialogBody className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3'>
        {loading || !searched ? <Waiting>Asking the stream sites</Waiting> : sources.length === 0 ? (
          <div className='flex flex-col gap-3'>
            <p className='text-[13px] text-muted-foreground'>No site lists it under that title. Another title, or queue it unseen:</p>
            <div className='flex flex-wrap items-center gap-2'>
              <span className='text-[13px]'>Season</span>
              <Input value={season} onChange={(event) => setSeason(event.target.value)} type='number' min={1} className='w-20' aria-label='Season' />
              <span className='ml-2 text-[13px]'>Episodes</span>
              <Input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder='All, or 1-9, 12' className='w-44' aria-label='Episodes' />
            </div>
          </div>
        ) : (
          <>
            <div className='flex flex-wrap items-center gap-x-5 gap-y-2'>
              <ToggleGroup aria-label='Source' className='flex-wrap' value={[site]} onValueChange={(values) => values[0] && chooseSite(values[0])}>
                {sources.map((result) => <ToggleGroupItem key={result.site} value={result.site} title={result.title}>{siteLabel(result.site)}</ToggleGroupItem>)}
                <ToggleGroupItem value={OWN} title='A link for each episode'>Own links</ToggleGroupItem>
              </ToggleGroup>
              {seasons.length > 0 ? (
                <ToggleGroup aria-label='Season' className='flex-wrap' value={[season]} onValueChange={(values) => values[0] && chooseSeason(values[0])}>
                  {seasons.map((number) => <ToggleGroupItem key={number} value={String(number)}>S{two(number)}</ToggleGroupItem>)}
                </ToggleGroup>
              ) : (
                <label className='flex items-center gap-2 text-[13px]'>Season
                  <Input type='number' min={1} size='sm' value={season} onChange={(event) => setSeason(event.target.value)} onBlur={() => chooseSeason(season)} className='w-16' />
                </label>
              )}
              {episodes.length > 0 && (
                <span className='ml-auto flex items-center gap-1 font-mono text-[12.5px] text-muted-foreground'>
                  <span className='text-foreground'>{count}</span> of {episodes.length}
                  {!own && <Button size='sm' variant='ghost' onClick={() => setPicked(new Set(episodes.map((episode) => episode.episode)))}>All</Button>}
                  <Button size='sm' variant='ghost' onClick={() => { setPicked(new Set()); if (own) setLinks({}); }}>None</Button>
                </span>
              )}
            </div>
            {loadingEpisodes ? <Waiting>Reading the episodes</Waiting> : episodes.length === 0 ? (
              <p className='text-[13px] text-muted-foreground'>No episodes in this season.</p>
            ) : (
              <div className={cn('grid gap-x-6 border-t border-border', !own && 'sm:grid-cols-2 lg:grid-cols-3')}>
                {episodes.map((episode) => {
                  const on = picked.has(episode.episode);
                  return (
                    <div key={episode.episode} className='flex items-center gap-3 border-b border-border'>
                      <button
                        type='button'
                        role='checkbox'
                        aria-checked={on}
                        onClick={() => setPicked((old) => {
                          const next = new Set(old);
                          if (on) next.delete(episode.episode);
                          else next.add(episode.episode);
                          return next;
                        })}
                        className={cn('flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-1.5 text-left text-[13px] focus-ring', !on && 'text-muted-foreground')}
                      >
                        <Mark on={on} />
                        <span className='w-7 shrink-0 font-mono'>E{two(episode.episode)}</span>
                        <span className='truncate' title={episode.title ?? undefined}>{episodeName(episode.title) ?? `Episode ${episode.episode}`}</span>
                      </button>
                      {own && (
                        <Input type='url' size='sm' value={links[episode.episode] || ''} onChange={(event) => setLink(episode.episode, event.target.value)} placeholder='https://voe.sx/…' aria-label={`Link for episode ${episode.episode}`} className='w-1/2 font-mono' />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <Button onClick={() => void queue()} disabled={busy || loading || !searched || loadingEpisodes || (sources.length > 0 && (episodes.length === 0 || (own && count === 0)))}>
          {busy ? <Spinner /> : <Plus data-icon='inline-start' />}
          {sources.length === 0 ? `Queue ${typed.trim() ? '' : 'the season'}`.trim() : `Queue ${count ? `${count} episode${count === 1 ? '' : 's'}` : 'all'}`}
        </Button>
      </DialogFooter>
    </>
  );
}

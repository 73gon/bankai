import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Download, ExternalLink, Magnet, RefreshCw, Replace } from '@/icons';
import {
  Button, NativeSelect, NativeSelectOption, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn,
} from '@zonsh/ui';
import { FindBar, FindPager, Quiet } from '@/components/find/find-bar';
import { ReplaceDialog, replaceLabel, type ReplaceCandidate } from '@/components/ReplaceDialog';
import { StatusTag } from '@/components/status-tag';
import { SuggestField, useSuggestions, type Suggestion } from '@/components/suggest-field';
import { api, eraiPath, recall, type EraiCodec, type EraiKind, type EraiPage, type EraiRelease, type EraiResolution } from '@/lib/api';
import { copyText } from '@/lib/clipboard';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';

type GermanFilter = 'all' | 'yes' | 'no';

const RES_KEY = 'bankai:erai:resolution';
const CODEC_KEY = 'bankai:erai:codec';
const KIND_KEY = 'bankai:erai:kind';
const CODECS: Array<[EraiCodec, string]> = [['all', 'Any codec'], ['hevc', 'HEVC'], ['avc', 'AVC']];
const RESOLUTIONS: EraiResolution[] = ['1080p', '720p', 'SD', 'all'];
// What Erai's category says a release is. A finale counts as airing; a batch of encodes is both.
const KINDS: Array<{ value: EraiKind; label: string }> = [
  { value: 'all', label: 'All releases' },
  { value: 'airing', label: 'Airing' },
  { value: 'encoded', label: 'Encoded' },
  { value: 'batch', label: 'Batch' },
  { value: 'special', label: 'Films and specials' },
];

// 1080p unless this browser chose otherwise: the other qualities rarely matter.
function storedResolution(): EraiResolution {
  try {
    const saved = localStorage.getItem(RES_KEY) as EraiResolution | null;
    return saved && RESOLUTIONS.includes(saved) ? saved : '1080p';
  } catch {
    return '1080p';
  }
}

// The search, the German filter and the page, kept for this browser tab: leaving the page
// and coming back finds them as they were.
const VIEW_KEY = 'bankai:erai:view';

/** The search's suggestions: Erai-raws' show names, another name that led to one beside it. */
async function suggestShows(query: string): Promise<Suggestion[]> {
  const { items } = await api.eraiSuggest(query);
  return items.map((item) => ({
    value: item.name,
    label: item.name,
    hint: item.via ? item.via : item.releases + ' release' + (item.releases === 1 ? '' : 's'),
  }));
}

async function copyMagnet(row: EraiRelease) {
  try {
    await copyText(row.magnet!);
    toast.success('Magnet link copied');
  } catch (error: any) {
    toast.error(error.message);
  }
}

function storedView(): { query: string; german: GermanFilter; page: number } {
  try {
    const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? '{}');
    return {
      query: typeof saved.query === 'string' ? saved.query : '',
      german: ['all', 'yes', 'no'].includes(saved.german) ? saved.german : 'all',
      page: Number.isInteger(saved.page) && saved.page >= 0 ? saved.page : 0,
    };
  } catch {
    return { query: '', german: 'all', page: 0 };
  }
}

function storedKind(): EraiKind {
  try {
    const saved = localStorage.getItem(KIND_KEY) as EraiKind | null;
    return saved && KINDS.some((kind) => kind.value === saved) ? saved : 'all';
  } catch {
    return 'all';
  }
}

function storedCodec(): EraiCodec {
  try {
    const saved = localStorage.getItem(CODEC_KEY) as EraiCodec | null;
    return saved && CODECS.some(([value]) => value === saved) ? saved : 'all';
  } catch {
    return 'all';
  }
}

// What bankai has done with a torrent Erai-raws lists.
const STATUS: Record<string, { label: string; variant: 'success' | 'warning' | 'destructive' | 'muted' | 'info' }> = {
  done: { label: 'In library', variant: 'success' },
  existing: { label: 'In library', variant: 'success' },
  queued: { label: 'Queued', variant: 'info' },
  downloading: { label: 'Downloading', variant: 'info' },
  complete: { label: 'Downloaded', variant: 'info' },
  // Downloaded once, its episodes another release's since: it can be taken again.
  superseded: { label: 'Replaced since', variant: 'muted' },
  transferring: { label: 'Publishing', variant: 'info' },
  held: { label: 'Held', variant: 'warning' },
  blacklisted: { label: 'Blacklisted', variant: 'destructive' },
  failed: { label: 'Failed', variant: 'destructive' },
  filtered: { label: 'Filtered', variant: 'muted' },
  replaced: { label: 'Replaced', variant: 'muted' },
  removed: { label: 'Removed', variant: 'muted' },
};

// A release bankai is already fetching or has: nothing to replace with it.
const TAKEN = new Set(['done', 'existing', 'queued', 'downloading', 'complete', 'transferring', 'deleting']);

/** Its subtitle languages in a line, German first and lit. */
function Subtitles({ row, languages }: { row: EraiRelease; languages: Record<string, string> }) {
  const rest = row.subs.filter((code) => code !== 'de');
  return (
    <span className='flex gap-1.5 overflow-hidden font-mono text-[12.5px] uppercase text-muted-foreground' title={row.subs.map((code) => languages[code] ?? code).join(', ') || undefined}>
      {row.subs.includes('de') && <span className='font-semibold text-success'>de</span>}
      <span className='truncate'>{rest.join(' ')}</span>
      {row.subs.length === 0 && '–'}
    </span>
  );
}

/**
 * The Erai-raws listing. ``embedded``: showing one
 * anime's releases in a dialog opened from review; ``initialQuery`` is what
 * it opens searched for. ``replaceFor`` is the review card it was opened
 * from: each row can then replace what that card holds. ``scope``: the source
 * switch of Search, whose source it is; ``asked``: words handed to it there.
 */
export default function AnimeErai({
  initialQuery = '',
  embedded = false,
  scope,
  asked,
  replaceFor,
  onReplaced,
}: {
  initialQuery?: string;
  embedded?: boolean;
  scope?: ReactNode;
  asked?: { query: string } | null;
  replaceFor?: { key: string; label: string };
  onReplaced?: () => void;
} = {}) {
  // Embedded (a review card's search), it starts from the card's title; on its own page, as it was left.
  const [start] = useState(() => (embedded ? { query: initialQuery, german: 'all' as GermanFilter, page: 0 } : storedView()));
  const [query, setQuery] = useState(start.query);
  const [search, setSearch] = useState(start.query);
  const [german, setGerman] = useState<GermanFilter>(start.german);
  const [res, setRes] = useState<EraiResolution>(storedResolution);
  const [codec, setCodec] = useState<EraiCodec>(storedCodec);
  const [kind, setKind] = useState<EraiKind>(storedKind);
  const [page, setPage] = useState(start.page);
  // Started from the last answer this browser saw, refreshed straight after.
  const [data, setData] = useState<EraiPage | undefined>(() => recall<EraiPage>(eraiPath(start.page, start.query, start.german, storedResolution(), storedCodec(), storedKind())));
  const [loading, setLoading] = useState(() => recall(eraiPath(start.page, start.query, start.german, storedResolution(), storedCodec(), storedKind())) === undefined);
  const [refreshing, setRefreshing] = useState(false);
  const suggest = useSuggestions({ value: query, onValueChange: setQuery, load: suggestShows, label: 'Erai-raws' });
  useEffect(() => { if (asked) setQuery(asked.query); }, [asked]);
  // The row being considered for a replacement.
  const [candidate, setCandidate] = useState<ReplaceCandidate | null>(null);
  // Rows being queued in the background, so several can be replaced in a row.
  const [queueing, setQueueing] = useState<Set<string>>(() => new Set());
  const settle = (infoHash: string) =>
    setQueueing((current) => {
      const next = new Set(current);
      next.delete(infoHash);
      return next;
    });

  function consider(row: EraiRelease) {
    if (row.episodes) setCandidate({ info_hash: row.info_hash, name: row.name, episodes: row.episodes });
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  // A changed search or filter starts at its first page; the page restored on arrival stays.
  const filters = useRef(JSON.stringify([start.query, start.german, res, codec, kind]));
  useEffect(() => {
    const now = JSON.stringify([search, german, res, codec, kind]);
    if (now !== filters.current) setPage(0);
    filters.current = now;
  }, [search, german, res, codec, kind]);
  useEffect(() => {
    if (embedded) return;
    try {
      sessionStorage.setItem(VIEW_KEY, JSON.stringify({ query, german, page }));
    } catch {
      /* a remembered search is a convenience */
    }
  }, [embedded, query, german, page]);
  useEffect(() => {
    try {
      localStorage.setItem(RES_KEY, res);
      localStorage.setItem(CODEC_KEY, codec);
      localStorage.setItem(KIND_KEY, kind);
    } catch {
      /* a remembered filter is a convenience */
    }
  }, [res, codec, kind]);

  const load = useCallback(async () => {
    const held = recall<EraiPage>(eraiPath(page, search, german, res, codec, kind));
    if (held) setData(held);
    else setLoading(true);
    try {
      setData(await api.eraiReleases(page, search, german, res, codec, kind));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }, [page, search, german, res, codec, kind]);

  useEffect(() => {
    void load();
  }, [load]);

  async function refresh() {
    setRefreshing(true);
    try {
      const result = await api.refreshErai();
      toast.success(result.refreshing ? 'Reading the feeds' : 'Set the feed token first');
      window.setTimeout(() => void load(), 30_000);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setRefreshing(false);
    }
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  const filters_ = (
    <>
      <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={kind} onChange={(event) => setKind(event.target.value as EraiKind)} aria-label='Kind of release'>
        {KINDS.map((item) => <NativeSelectOption key={item.value} value={item.value}>{item.label}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={res} onChange={(event) => setRes(event.target.value as EraiResolution)} aria-label='Resolution'>
        {RESOLUTIONS.map((value) => <NativeSelectOption key={value} value={value}>{value === 'all' ? 'Any resolution' : value}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={codec} onChange={(event) => setCodec(event.target.value as EraiCodec)} aria-label='Codec'>
        {CODECS.map(([value, label]) => <NativeSelectOption key={value} value={value}>{label}</NativeSelectOption>)}
      </NativeSelect>
      <ToggleGroup<GermanFilter> aria-label='German subtitles' value={[german]} onValueChange={(values) => values[0] && setGerman(values[0])}>
        <ToggleGroupItem<GermanFilter> value='all'>All</ToggleGroupItem>
        <ToggleGroupItem<GermanFilter> value='yes'>German</ToggleGroupItem>
        <ToggleGroupItem<GermanFilter> value='no'>No German</ToggleGroupItem>
      </ToggleGroup>
      <span className='ml-auto flex items-center gap-2 font-mono text-[12.5px] text-muted-foreground'>
        {data && <span title={`${data.known.toLocaleString('en')} read${data.complete ? '' : ', reading back through the history'}${data.updated_at ? `, updated ${ago(data.updated_at)}` : ''}`}><span className='text-foreground'>{data.total.toLocaleString('en')}</span> releases</span>}
        {!embedded && <Button size='icon-sm' variant='ghost' aria-label='Read the feeds now' title='Read the feeds now' onClick={() => void refresh()} disabled={refreshing || !data?.configured}><RefreshCw className={refreshing ? 'animate-spin' : ''} /></Button>}
      </span>
    </>
  );

  return (
    <div className={cn('flex min-h-0 flex-col', embedded && 'flex-1 gap-2')}>
      {embedded ? (
        <div className='flex flex-wrap items-center gap-1.5'>
          <SuggestField className='w-64 max-sm:w-full' value={query} onValueChange={setQuery} load={suggestShows} placeholder='Show or release' label='Erai-raws' />
          {filters_}
        </div>
      ) : (
        <div className='relative z-20'>
          <FindBar value={query} onChange={suggest.typed} busy={loading} label='Search Erai-raws' placeholder='Show or release' input={suggest.input} onKeyDown={suggest.onKeyDown} scope={scope}>{filters_}</FindBar>
          <div className='absolute left-0 top-12'>{suggest.list && <div className='relative w-[36rem] max-w-[90vw]'>{suggest.list}</div>}</div>
        </div>
      )}

      {data?.configured && data.error && (
        <p className='py-2 text-[13px] text-warning'>{data.error} <Link to='/a/settings' className='underline underline-offset-4'>Settings</Link></p>
      )}

      {data && !data.configured ? (
        <Quiet>
          No feed token. On a show page of erai-raws.info, copy the FHD link under RSS Links into <Link to='/a/settings' className='text-foreground underline underline-offset-4'>Settings</Link>.
        </Quiet>
      ) : data && data.items.length === 0 ? (
        <Quiet>
          {data.empty_show
            ? <>Its page there is empty, as older shows' often are; nyaa may still have it. <a href={data.empty_show} target='_blank' rel='noreferrer' className='text-foreground underline underline-offset-4'>Open the page</a></>
            : data.known ? 'Nothing found.' : 'Nothing read yet; the feeds are read every ten minutes.'}
        </Quiet>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: embedded ? 'mx-0 min-h-0 w-full flex-1 overflow-auto' : undefined }}>
          <TableHeader className={embedded ? 'sticky top-0 z-10 bg-popover' : undefined}>
            <TableRow>
              <TableHead className='w-full'>Release</TableHead>
              <TableHead className='max-lg:hidden'>Subtitles</TableHead>
              <TableHead className='max-md:hidden'>Picture</TableHead>
              <TableHead numeric className='max-md:hidden'>Size</TableHead>
              <TableHead numeric className='max-sm:hidden'>Age</TableHead>
              <TableHead><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data?.items.map((row) => {
              const status = row.status ? STATUS[row.status] ?? { label: row.status, variant: 'muted' as const } : null;
              const taken = TAKEN.has(row.status ?? '') || queueing.has(row.info_hash);
              return (
                <TableRow key={row.info_hash} className='data-row'>
                  <TableCell className='max-w-0 py-1.5'>
                    <span className='flex items-center gap-2'>
                      <span className='truncate' title={row.category ? `${row.name}\n${row.category.split('][').join(', ')}` : row.name}>{row.name}</span>
                      {status && <StatusTag variant={status.variant} title={row.reason ?? undefined}>{status.label}</StatusTag>}
                    </span>
                    <span className='flex gap-2 font-mono text-[12.5px] text-muted-foreground md:hidden'>
                      <span className='shrink-0'>{[row.resolution, row.codec.toUpperCase(), row.size].filter(Boolean).join(', ')}</span>
                      {row.subs.includes('de') && <span className='font-semibold text-success'>DE</span>}
                    </span>
                  </TableCell>
                  <TableCell className='max-w-[15rem] py-1.5 max-lg:hidden'><Subtitles row={row} languages={data.languages} /></TableCell>
                  <TableCell className='whitespace-nowrap py-1.5 font-mono text-[12.5px] max-md:hidden'>{row.resolution} <span className={row.codec === 'hevc' ? 'text-success' : 'text-warning'}>{row.codec.toUpperCase()}</span></TableCell>
                  <TableCell numeric className='whitespace-nowrap py-1.5 text-muted-foreground max-md:hidden'>{row.size}</TableCell>
                  <TableCell numeric className='py-1.5 text-muted-foreground max-sm:hidden'>{ago(row.published)}</TableCell>
                  <TableCell className='py-1'>
                    <div className='flex items-center justify-end gap-0.5'>
                      {replaceFor && row.episodes ? (
                        <Button size='sm' variant='secondary' disabled={taken} title={taken ? 'bankai has it' : undefined} onClick={() => consider(row)}><Replace data-icon='inline-start' /> {replaceLabel(row.episodes)}</Button>
                      ) : (
                        <Button size='icon-sm' variant='ghost' disabled={taken || !row.episodes} aria-label={'Download ' + row.name} title={!row.episodes ? 'Its name says no episode number' : taken ? 'bankai has it' : 'Download'} onClick={() => consider(row)}><Download /></Button>
                      )}
                      <Button size='icon-sm' variant='ghost' disabled={!row.magnet} aria-label={'Copy the magnet link of ' + row.name} title='Copy magnet link' onClick={() => void copyMagnet(row)}><Magnet /></Button>
                      <Button size='icon-sm' variant='ghost' disabled={!row.page} title='On erai-raws.info' nativeButton={false} render={<a href={row.page ?? undefined} target='_blank' rel='noreferrer' aria-label={row.name + ' on erai-raws.info'} />}><ExternalLink /></Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {data && pages > 1 && <FindPager page={page} pages={pages} hasNext={page + 1 < pages} onPage={setPage} />}

      <ReplaceDialog
        cardKey={replaceFor?.key ?? ''}
        label={replaceFor?.label ?? candidate?.name ?? ''}
        verb={replaceFor ? 'Replace' : 'Download'}
        candidate={candidate}
        onClose={() => setCandidate(null)}
        onStart={(infoHash) => setQueueing((current) => new Set(current).add(infoHash))}
        onSettled={settle}
        onQueued={() => { onReplaced?.(); void load(); }}
      />
    </div>
  );
}

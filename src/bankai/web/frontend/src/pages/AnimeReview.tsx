import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useKept } from '@/lib/kept';
import { Ban, Check, Download, ExternalLink, LayoutGrid, Link2, RefreshCw, RotateCcw, Rows3, Search, ShieldCheck, Subtitles, Trash2 } from '@/icons';
import { inBackground, toast } from '@/lib/toast';
import { api, pagePaths, recall, type AniListAnime, type AnimeReviewItem, type HeldRelease } from '@/lib/api';
import { anilistName, anilistUrl } from '@/lib/anilist';
import { rowId, useRowKeys, useStable } from '@/lib/row-keys';
import { ago } from '@/lib/time';
import { useTitleArt } from '@/lib/title-art';
import { Act, BANNED_GRID, BannedCard, DecideBar, DecideEmpty, DecidePanel, DecideSplit, ReleaseChoice, ReleaseList, RowButton, rowActions, rowClass } from '@/components/decide';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, 
  Button, Dialog, DialogContent, DialogHeader, DialogTitle,
  InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem,
} from '@zonsh/ui';
import AnimeErai from '@/pages/AnimeErai';
import { ReplaceDialog, episodesLabel, type ReplaceCandidate } from '@/components/ReplaceDialog';
import { UnsortedFiles } from '@/components/UnsortedFiles';

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 1 ? 2 : 0)} ${units[index]}`;
}

type View = 'grid' | 'table';
const BLACKLIST_VIEW_KEY = 'bankai.anime.blacklist.view';

function storedView(): View {
  try {
    return localStorage.getItem(BLACKLIST_VIEW_KEY) === 'table' ? 'table' : 'grid';
  } catch {
    return 'grid';
  }
}

export default function AnimeReview({ blacklist = false }: { blacklist?: boolean }) {
  const [view, setView] = useState<View>(storedView);
  // Files waiting to be matched, shown above the held releases.
  const [unsorted, setUnsorted] = useState(0);
  const [linkTarget, setLinkTarget] = useState<AnimeReviewItem | null>(null);
  // A held show whose AniList entry the user picks, for review rather than the blacklist.
  const [entryFor, setEntryFor] = useState<AnimeReviewItem | null>(null);
  // The show whose Erai-raws releases are open in a dialog, by the name Erai gives it.
  // The card the Erai-raws dialog was opened from, and the name it searches for.
  const [eraiFor, setEraiFor] = useState<{ query: string; item: AnimeReviewItem } | null>(null);
  // A batch held for a card, being considered for download.
  const [batchFor, setBatchFor] = useState<{ item: AnimeReviewItem; candidate: ReplaceCandidate } | null>(null);
  // Blacklist only: every card, those tied to an AniList entry, or those not yet.
  const [linkFilter, setLinkFilter] = useKept<'all' | 'linked' | 'unlinked'>('anime.blacklist.links', 'all');
  const [query, setQuery] = useKept(blacklist ? 'anime.blacklist.query' : 'anime.review.query', '');
  const listPath = blacklist ? pagePaths.animeBlacklist : pagePaths.animeReview;
  // Started from the last answer this browser saw, refreshed straight after.
  const [items, setItems] = useState<AnimeReviewItem[]>(() => recall<{ items: AnimeReviewItem[] }>(listPath)?.items ?? []);
  const [loading, setLoading] = useState(() => recall(listPath) === undefined);
  // What is waiting on the server, per card: one card's action no longer
  // greys out every other card on the page.
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const busyFor = (key: string) => pending.has(key) || pending.has('all');
  function markBusy(key: string, on: boolean) {
    setPending((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  // Taken off the page at once; the server finishes in the background, and a
  // failure puts the card back by reloading.
  // Kept off the page until the server has finished with them, so a reload
  // started by another action cannot bring one back in the meantime.
  const dropped = useRef<Set<string>>(new Set());
  function dropCard(key: string) {
    dropped.current.add(key);
    setItems((current) => current.filter((row) => row.key !== key));
  }
  function settle(key: string) {
    dropped.current.delete(key);
    markBusy(key, false);
    void load();
  }
  const [purgeTarget, setPurgeTarget] = useState<AnimeReviewItem | null>(null);
  // The panel as a sheet, on a narrow window.
  const [sheet, setSheet] = useState(false);
  const art = useTitleArt();

  const needle = query.trim().toLocaleLowerCase();
  const visible = items.filter((item) =>
    (!blacklist || linkFilter === 'all' || Boolean(item.linked ?? item.anilist_id) === (linkFilter === 'linked'))
    // The show as AniList and as Erai-raws name it: a blacklisted show is often
    // remembered by either.
    && (!needle || [item.title, item.source_title, item.anilist_title, item.release_title]
      .some((name) => name?.toLocaleLowerCase().includes(needle))));

  function considerBatch(item: AnimeReviewItem, release: HeldRelease) {
    if (!release.episodes) return;
    setBatchFor({ item, candidate: { info_hash: release.info_hash, name: release.title, episodes: release.episodes } });
  }

  // The card's batch to offer: German in its name first, then HEVC.
  async function openBatch(item: AnimeReviewItem) {
    try {
      const batches = (await api.animeReviewReleases(item.key)).items.filter(isBatch);
      const score = (release: HeldRelease) => Number(release.german_in_title) * 2 + Number(release.hevc);
      const best = batches.sort((a, b) => score(b) - score(a))[0];
      if (best) considerBatch(item, best);
      else toast.error('No batch is held for this card any more');
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  async function markOwned(payload: { key?: string; info_hashes?: string[] }, label: string) {
    const key = payload.key ?? payload.info_hashes?.[0] ?? '';
    markBusy(key, true);
    if (payload.key) dropCard(payload.key);
    try {
      const result = await api.markAnimeOwned(payload, label);
      toast.success('Dismissed ' + result.cleared + ' release' + (result.cleared === 1 ? '' : 's') + ' of ' + label);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      settle(key);
    }
  }

  async function load() {
    try {
      const rows = (blacklist ? await api.animeBlacklist() : await api.animeReview()).items;
      setItems(rows.filter((row) => !dropped.current.has(row.key)));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // Review and blacklist share this page: switching shows the other's held answer first.
    const held = recall<{ items: AnimeReviewItem[] }>(listPath);
    setItems(held?.items ?? []);
    setLoading(held === undefined);
    void load();
  }, [blacklist]);

  useEffect(() => {
    try {
      localStorage.setItem(BLACKLIST_VIEW_KEY, view);
    } catch {
      /* a remembered view is a convenience */
    }
  }, [view]);

  async function chooseEntry(anime: AniListAnime) {
    const target = entryFor;
    if (!target?.release_title) return;
    // The dialog closes at once; a toast follows the save and the recheck.
    setEntryFor(null);
    void inBackground(api.saveAnilistMapping(target.release_title, anime.anilist_id), {
      loading: 'Filing ' + target.source_title + ' as ' + anilistName(anime) + '…',
      success: (result) => target.source_title + ' is ' + anilistName(anime) + ', ' + result.requested + ' releases rechecking',
    }).then(() => load(), () => undefined);
  }

  async function link(anime: AniListAnime) {
    const target = linkTarget;
    if (!target) return;
    setLinkTarget(null);
    void inBackground(api.linkAnimeBlacklist(target.key, anime.anilist_id), {
      loading: 'Linking to ' + anilistName(anime) + '…',
      success: (result) => 'Linked to ' + anilistName(anime) + (result.caught ? ', ' + result.caught + ' more releases blacklisted' : ''),
    }).then(() => load(), () => undefined);
  }

  async function decide(item: AnimeReviewItem, action: 'recheck' | 'allow_german' | 'blacklist') {
    if (!item.info_hash) return;
    markBusy(item.key, true);
    // A discarded card leaves the page straight away; its releases are marked
    // on the server in the background.
    if (action === 'blacklist') dropCard(item.key);
    try {
      const result = await api.reviewAnime(item.info_hash, action, item.title);
      toast.success(action === 'blacklist'
        ? 'Discarded ' + item.title + (result.blacklisted ? ' (' + result.blacklisted + ' releases)' : '')
        : result.requested + ' releases scheduled for a fresh check');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      settle(item.key);
    }
  }

  async function confirmPurge() {
    const target = purgeTarget;
    if (!target?.info_hash) return;
    setPurgeTarget(null);
    markBusy(target.key, true);
    dropCard(target.key);
    toast.info('Discarding ' + target.title + ' and deleting its files…');
    try {
      const result = await api.purgeAnimeSeries(target.info_hash, true, target.title);
      toast.success(
        'Discarded ' + target.title + ', removed ' + result.deleted_files + ' file'
        + (result.deleted_files === 1 ? '' : 's')
        + (result.freed_bytes ? ' (' + formatBytes(result.freed_bytes) + ')' : '')
        + ' and ' + result.removed_torrents + ' torrent'
        + (result.removed_torrents === 1 ? '' : 's'),
      );
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      settle(target.key);
    }
  }

  async function restore(item: AnimeReviewItem) {
    markBusy(item.key, true);
    dropCard(item.key);
    try {
      const result = await api.removeAnimeBlacklist(item.key, item.title);
      toast.success('Restored ' + item.title + '; ' + result.requested + ' releases scheduled');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      settle(item.key);
    }
  }

  async function retryAll() {
    markBusy('all', true);
    try {
      const result = await api.retryHeldAnime();
      toast.success(result.requested + ' held releases scheduled for fresh checks');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      settle('all');
    }
  }

  const byKey = useMemo(() => new Map(visible.map((item) => [item.key, item])), [visible]);
  const withItem = (run: (item: AnimeReviewItem) => void) => (key: string) => { const item = byKey.get(key); if (item && !blacklist && !busyFor(key)) run(item); };
  const takeBatch = withItem((item) => { if (traitsOf(item).batch) void openBatch(item); });
  const keys = useRowKeys(useMemo(() => visible.map((item) => item.key), [visible]), {
    enter: takeBatch,
    d: takeBatch,
    x: withItem((item) => void decide(item, 'blacklist')),
    h: withItem((item) => void markOwned({ key: item.key }, item.title)),
    m: withItem((item) => { if (item.release_title) setEntryFor(item); }),
    g: withItem((item) => { if (traitsOf(item).german) void decide(item, 'allow_german'); }),
    r: withItem((item) => void decide(item, 'recheck')),
    e: withItem((item) => setEraiFor({ query: eraiName(item), item })),
  }, [blacklist]);
  const shown = !blacklist && keys.focused ? byKey.get(keys.focused) ?? null : null;
  const on = useStable<RowActs>({
    click: (key, event) => {
      if ((event.target as HTMLElement).closest('a, button')) return;
      keys.focus(key);
      setSheet(true);
    },
    batch: (item) => void openBatch(item),
    have: (item) => void markOwned({ key: item.key }, item.title),
    discard: (item) => void decide(item, 'blacklist'),
  });

  return (
    <div className='flex flex-col'>
      <DecideBar>
        <InputGroup className='w-56 max-sm:w-auto max-sm:min-w-32 max-sm:flex-1'>
          <InputGroupAddon align='inline-start'><Search /></InputGroupAddon>
          <InputGroupInput aria-label={blacklist ? 'Search the blacklist' : 'Filter shows'} placeholder='Title' value={query} onChange={(event) => setQuery(event.target.value)} />
        </InputGroup>
        {blacklist && (
          <>
            <ToggleGroup aria-label='Linked to AniList' value={[linkFilter]} onValueChange={(values) => { if (values[0]) setLinkFilter(values[0] as typeof linkFilter); }}>
              {([['all', 'All'], ['linked', 'Linked'], ['unlinked', 'Not linked']] as const).map(([value, label]) => (
                <ToggleGroupItem key={value} value={value}>{label}</ToggleGroupItem>
              ))}
            </ToggleGroup>
            {visible.length !== items.length && <span className='font-mono text-12 text-muted-foreground'>{visible.length}</span>}
            <ToggleGroup aria-label='View' className='ml-auto' value={[view]} onValueChange={(values) => { if (values[0]) setView(values[0] as View); }}>
              {([['grid', LayoutGrid, 'Grid'], ['table', Rows3, 'Table']] as const).map(([value, Icon, label]) => (
                <ToggleGroupItem key={value} value={value} icon={<Icon />} aria-label={label} title={label} />
              ))}
            </ToggleGroup>
          </>
        )}
        {!blacklist && (
          <Button size='icon-sm' variant='ghost' className='ml-auto' onClick={() => void retryAll()} disabled={pending.has('all') || items.length === 0} aria-label='Recheck everything' title='Recheck everything'>
            <RefreshCw className={pending.has('all') ? 'animate-spin' : ''} />
          </Button>
        )}
      </DecideBar>

      {/* Beside the panel once there is one: above both it pushed the panel's foot out of the window. */}
      {!blacklist && visible.length === 0 && <UnsortedFiles onCount={setUnsorted} />}

      {loading ? <div className='flex min-h-40 items-center justify-center'><Spinner /></div> : visible.length === 0 ? (
        !(unsorted > 0 && items.length === 0) && <DecideEmpty>{items.length > 0 ? 'Nothing matches' : blacklist ? 'Nothing blacklisted' : 'All decided'}</DecideEmpty>
      ) : !blacklist ? (
        <DecideSplit
          open={sheet}
          onClose={() => setSheet(false)}
          list={(
            <>
            <div className='px-(--table-edge) pb-4 [--page-gutter:var(--table-edge)] empty:hidden'><UnsortedFiles onCount={setUnsorted} /></div>
            <Table variant='plain' size='sm' containerProps={{ className: 'overflow-visible' }}>
              <TableHeader className='bg-card max-md:hidden xl:sticky xl:top-(--bar-h) xl:z-10'>
                <TableRow>
                  <TableHead className='w-10 pr-0'><span className='sr-only'>Cover</span></TableHead>
                  <TableHead>Show</TableHead>
                  <TableHead>Held because</TableHead>
                  <TableHead numeric>Releases</TableHead>
                  <TableHead numeric>Since</TableHead>
                  <TableHead className='w-24'><span className='sr-only'>Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((item) => <HeldRow key={item.key} item={item} focused={keys.focused === item.key} busy={busyFor(item.key)} on={on} />)}
              </TableBody>
            </Table>
            </>
          )}
          panel={shown && (
            <HeldPanel
              key={shown.key}
              item={shown}
              backdrop={art.anilist(shown.anilist_id)?.backdrop}
              busy={busyFor(shown.key)}
              busyFor={busyFor}
              onBatch={() => void openBatch(shown)}
              onThisBatch={(release) => considerBatch(shown, release)}
              onHave={() => void markOwned({ key: shown.key }, shown.title)}
              onHaveRelease={(release) => void markOwned({ info_hashes: [release.info_hash] }, release.title)}
              onRecheck={() => void decide(shown, 'recheck')}
              onAllow={() => void decide(shown, 'allow_german')}
              onErai={() => setEraiFor({ query: eraiName(shown), item: shown })}
              onEntry={() => setEntryFor(shown)}
              onDiscard={() => void decide(shown, 'blacklist')}
              onPurge={() => setPurgeTarget(shown)}
            />
          )}
        />
      ) : view === 'table' ? (
        <Table variant='plain' size='sm' containerProps={{ className: 'overflow-visible' }}>
          <TableHeader className='bg-card xl:sticky xl:top-(--bar-h) xl:z-10'>
            <TableRow>
              <TableHead>Show</TableHead>
              <TableHead className='max-md:hidden'>On Erai-raws</TableHead>
              <TableHead className='max-md:hidden'>On AniList</TableHead>
              <TableHead className='w-20'><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((item) => (
              <TableRow key={item.key} className='[&>td]:py-1'>
                <TableCell className='max-w-0 w-2/5'>
                  <span className='flex min-w-0 items-center gap-2.5'>
                    <AnimePoster url={item.poster_url} title={item.title} className='w-6 shrink-0 rounded-cover' />
                    <span className='truncate row-name' title={item.title}>{item.title}</span>
                    {item.year ? <span className='shrink-0 font-mono text-12 text-muted-foreground'>{item.year}</span> : null}
                  </span>
                </TableCell>
                <TableCell className='w-[30%] max-w-0 truncate font-mono text-13 text-muted-foreground max-md:hidden' title={item.source_title}>{item.source_title}</TableCell>
                <TableCell className='w-[30%] max-w-0 truncate font-mono text-13 max-md:hidden'>
                  {item.linked
                    ? <a className='text-muted-foreground hover:text-foreground hover:underline focus-ring' title={item.anilist_title ?? undefined} href={anilistUrl(item.anilist_id!)} target='_blank' rel='noreferrer'>{item.anilist_title || 'id ' + item.anilist_id}</a>
                    : <StatusTag variant='warning'>Not linked</StatusTag>}
                </TableCell>
                <TableCell className='w-20'>
                  <span className='flex justify-end gap-0.5'>
                    <Button size='icon-sm' variant='ghost' onClick={() => setLinkTarget(item)} disabled={busyFor(item.key)} aria-label={(item.linked ? 'Relink ' : 'Link ') + item.title} title={item.linked ? 'Relink' : 'Link to AniList'}><Link2 /></Button>
                    <Button size='icon-sm' variant='ghost' onClick={() => void restore(item)} disabled={busyFor(item.key)} aria-label={'Restore ' + item.title} title='Restore'><RotateCcw /></Button>
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <div className={BANNED_GRID}>
          {visible.map((item) => (
            <BannedCard
              key={item.key}
              poster={<AnimePoster url={item.poster_url} title={item.title} className='rounded-none' />}
              title={item.title}
              note={item.year}
              mark={!item.linked && <StatusTag variant='warning' className='bg-card/90' title='Not linked to AniList'>?</StatusTag>}
              actions={(
                <>
                  <Button size='icon-sm' variant='secondary' onClick={() => setLinkTarget(item)} disabled={busyFor(item.key)}
                    title={item.linked ? 'Relink, now ' + (item.anilist_title || item.anilist_id) : 'Link to AniList'} aria-label={(item.linked ? 'Relink ' : 'Link ') + item.title + ' to AniList'}><Link2 /></Button>
                  {item.anilist_id && (
                    <Button size='icon-sm' variant='secondary' nativeButton={false}
                      render={<a href={anilistUrl(item.anilist_id)} target='_blank' rel='noreferrer' title='On AniList' aria-label={item.title + ' on AniList'} />}><ExternalLink /></Button>
                  )}
                  <Button size='icon-sm' variant='secondary' onClick={() => void restore(item)} disabled={busyFor(item.key)} title='Restore' aria-label={'Restore and recheck ' + item.title}><RotateCcw /></Button>
                </>
              )}
            />
          ))}
        </div>
      )}

      <Dialog open={eraiFor !== null} onOpenChange={(open) => { if (!open) setEraiFor(null); }}>
        <DialogContent className='h-[90dvh] max-h-[90dvh] w-[90vw] max-w-none shrink-0'>
          <DialogHeader>
            <DialogTitle>Erai-raws: {eraiFor?.query}</DialogTitle>
          </DialogHeader>
          {eraiFor !== null && (
            <AnimeErai
              key={eraiFor.item.key}
              embedded
              initialQuery={eraiFor.query}
              replaceFor={{ key: eraiFor.item.key, label: eraiFor.item.anilist_title || eraiFor.item.title }}
              onReplaced={() => void load()}
            />
          )}
        </DialogContent>
      </Dialog>
      {batchFor && (
        <ReplaceDialog
          cardKey={batchFor.item.key}
          label={batchFor.item.anilist_title || batchFor.item.title}
          candidate={batchFor.candidate}
          verb='Download batch'
          onClose={() => setBatchFor(null)}
          onStart={() => markBusy(batchFor.item.key, true)}
          onSettled={() => settle(batchFor.item.key)}
          onQueued={() => void load()}
        />
      )}
      <AniListPickDialog
        query={linkTarget ? linkTarget.source_title || linkTarget.title : null}
        onClose={() => setLinkTarget(null)}
        onPick={link}
      />
      <AniListPickDialog
        query={entryFor ? entryFor.source_title || entryFor.title : null}
        onClose={() => setEntryFor(null)}
        onPick={chooseEntry}
        title='Which anime is it?'
        action='Choose'
      />

      <AlertDialog open={purgeTarget !== null} onOpenChange={(open) => { if (!open) setPurgeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard {purgeTarget?.title} and delete its files?</AlertDialogTitle>
            <AlertDialogDescription>
              Every season of it: no more searches, its torrents and every episode in the library deleted. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setPurgeTarget(null)}>Cancel</Button>
            <Button variant='destructive' onClick={() => void confirmPurge()}>
              <Trash2 data-icon='inline-start' /> <span className='truncate'>Discard and delete</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** The name Erai-raws gives a card's show: its release name without tags and episode. */
function eraiName(item: AnimeReviewItem): string {
  const raw = item.release_title || item.source_title || item.title;
  return raw.replace(/^(?:\s*\[[^\]]*\])+\s*/, '').split(/\s+-\s+\d/)[0].trim() || item.source_title || item.title;
}

const isBatch = (release: HeldRelease) => Boolean(release.episodes && release.episodes[0] !== release.episodes[1]);

/** Why a card is held, and what that allows. */
function traitsOf(item: AnimeReviewItem) {
  const reasons = (item.reasons || [item.reason]).filter(Boolean) as string[];
  return {
    reasons,
    german: reasons.some((reason) => reason.includes('German subtitles')),
    batch: reasons.some((reason) => reason.startsWith('Whole-season batch')),
  };
}

const seasonsOf = (item: AnimeReviewItem) => ((item.seasons?.length ?? 0) > 1 ? item.seasons!.map((season) => 'S' + season).join(', ') : null);

interface RowActs {
  click: (key: string, event: MouseEvent) => void;
  batch: (item: AnimeReviewItem) => void;
  have: (item: AnimeReviewItem) => void;
  discard: (item: AnimeReviewItem) => void;
}

/** A show whose releases are held: a line. */
const HeldRow = memo(function HeldRow({ item, focused, busy, on }: { item: AnimeReviewItem; focused: boolean; busy: boolean; on: RowActs }) {
  const { reasons, batch } = traitsOf(item);
  return (
    <TableRow id={rowId(item.key)} className={rowClass} data-focused={focused ? '' : undefined} onClick={(event) => on.click(item.key, event)}>
      <TableCell className='w-10 pr-0'><AnimePoster url={item.poster_url} title={item.title} className='w-6 rounded-cover max-md:w-9' /></TableCell>
      <TableCell className='w-[45%] max-w-0 max-md:w-full'>
        <span className='flex min-w-0 items-center gap-2'>
          <span className='truncate row-name' title={item.title}>{item.title}</span>
          {item.year && <span className='shrink-0 font-mono text-12 text-muted-foreground'>{item.year}</span>}
          {seasonsOf(item) && <span className='shrink-0 font-mono text-12 text-muted-foreground max-md:hidden'>{seasonsOf(item)}</span>}
        </span>
        <span className='line-clamp-2 text-13 text-warning md:hidden'>{reasons.join(', ')}</span>
      </TableCell>
      <TableCell className='w-[55%] max-w-0 truncate text-13 text-warning max-md:hidden' title={reasons.join(', ')}>{reasons.join(', ')}</TableCell>
      <TableCell numeric className='font-mono text-13 max-md:hidden'>{item.release_count || 1}</TableCell>
      <TableCell numeric className='font-mono text-13 text-muted-foreground max-md:hidden'>{ago(item.updated_at)}</TableCell>
      <TableCell className='w-24 max-md:w-auto'>
        <div className={rowActions}>
          {batch && <RowButton disabled={busy} onClick={() => on.batch(item)} label={'Download the batch of ' + item.title} title='Download the batch'><Download /></RowButton>}
          <RowButton disabled={busy} onClick={() => on.have(item)} label={'Have ' + item.title} title='Already have it'><Check /></RowButton>
          <RowButton disabled={busy} onClick={() => on.discard(item)} label={'Discard ' + item.title} title='Discard'><Ban /></RowButton>
        </div>
      </TableCell>
    </TableRow>
  );
});

/** The show in focus: why it is held, its releases, everything that can be said to it. */
function HeldPanel({ item, backdrop, busy, busyFor, onBatch, onThisBatch, onHave, onHaveRelease, onRecheck, onAllow, onErai, onEntry, onDiscard, onPurge }: {
  item: AnimeReviewItem;
  backdrop?: string | null;
  busy: boolean;
  busyFor: (key: string) => boolean;
  onBatch: () => void;
  onThisBatch: (release: HeldRelease) => void;
  onHave: () => void;
  onHaveRelease: (release: HeldRelease) => void;
  onRecheck: () => void;
  onAllow: () => void;
  onErai: () => void;
  onEntry: () => void;
  onDiscard: () => void;
  onPurge: () => void;
}) {
  const { reasons, german, batch } = traitsOf(item);
  const [releases, setReleases] = useState<HeldRelease[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  // Asked for once the focus rests on it: going down the list asks for none of those passed.
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      api.animeReviewReleases(item.key).then((answer) => { if (alive) setReleases(answer.items); }, () => { if (alive) setReleases([]); });
    }, 250);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [item.key, item.release_count, item.updated_at]);
  return (
    <DecidePanel
      backdrop={backdrop}
      poster={item.poster_url}
      title={item.title}
      href={item.anilist_id ? anilistUrl(item.anilist_id) : null}
      facts={(
        <>
          {item.year && <span>{item.year}</span>}
          {seasonsOf(item) && <span>{seasonsOf(item)}</span>}
          {item.quality && <span>{item.quality}</span>}
          {!item.anilist_id && <StatusTag variant='warning'>No AniList entry</StatusTag>}
        </>
      )}
      sub={item.source_title !== item.title ? item.source_title : null}
      actions={(
        <>
          {batch && <Act variant='primary' hint='⏎' disabled={busy} onClick={onBatch}><Download data-icon='inline-start' /> Batch</Act>}
          {german && <Act variant={batch ? 'secondary' : 'primary'} hint='G' disabled={busy} onClick={onAllow} title='Always take its German subtitles'><ShieldCheck data-icon='inline-start' /> Allow German</Act>}
          <Act hint='H' disabled={busy} onClick={onHave}><Check data-icon='inline-start' /> Have it</Act>
          <Act hint='X' disabled={busy} onClick={onDiscard}><Ban data-icon='inline-start' /> Discard</Act>
          <Act variant='ghost' hint='E' onClick={onErai} title='Every release Erai-raws lists of it'><Subtitles data-icon='inline-start' /> Erai-raws</Act>
          {item.release_title && <Act variant='ghost' hint='M' disabled={busy} onClick={onEntry}><Link2 data-icon='inline-start' /> {item.anilist_id ? 'Relink' : 'Link'}</Act>}
          <Act variant='ghost' hint='R' disabled={busy} onClick={onRecheck}><RefreshCw data-icon='inline-start' /> Recheck</Act>
          <Act variant='destructive' className='ml-auto' disabled={busy || !item.anilist_id} onClick={onPurge} title={item.anilist_id ? 'Discard it and delete its files' : 'Link it first, so only its own files go'}><Trash2 data-icon='inline-start' /> With files</Act>
        </>
      )}
    >
      {reasons.length > 0 && <ul className='flex flex-col gap-1 text-13 text-warning'>{reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
      {releases === null ? <Spinner className='size-4' /> : releases.length > 0 && (
        <ReleaseList count={releases.length}>
          {releases.map((release) => (
            <ReleaseChoice
              key={release.info_hash}
              title={release.title}
              url={release.detail_url}
              chosen={chosen === release.info_hash}
              onChoose={() => setChosen(release.info_hash)}
              facts={(
                <>
                  <span className='text-foreground-soft'>
                    {isBatch(release) && release.episodes
                      ? (release.episodes[1] >= 999 ? 'Season' : `E${release.episodes[0]}–${release.episodes[1]}`)
                      : [release.season != null && 'S' + release.season, release.episode != null && 'E' + release.episode].filter(Boolean).join(' ') || '–'}
                  </span>
                  {release.quality && <span>{release.quality}</span>}
                </>
              )}
              tags={(
                <>
                  {release.german_in_title && <StatusTag variant='success'>German</StatusTag>}
                  {release.hevc && <StatusTag variant='secondary'>HEVC</StatusTag>}
                </>
              )}
              after={(
                <span className='flex shrink-0'>
                  {isBatch(release) && release.episodes && <Button size='icon-sm' variant='ghost' onClick={() => onThisBatch(release)} aria-label={'Download ' + release.title} title={'Download ' + episodesLabel(release.episodes)}><Download /></Button>}
                  <Button size='icon-sm' variant='ghost' disabled={busyFor(release.info_hash)} onClick={() => onHaveRelease(release)} aria-label={'Have ' + release.title} title='Have this one'><Check /></Button>
                </span>
              )}
            />
          ))}
        </ReleaseList>
      )}
    </DecidePanel>
  );
}

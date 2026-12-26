import { useEvery } from '@/lib/polling';
import { memo, useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useKept } from '@/lib/kept';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Ban, Download, ExternalLink, Link2, RefreshCw, RotateCcw, Search, X } from '@/icons';
import { toast } from '@/lib/toast';
import { api, pagePaths, recall, type MangaBlacklistRow, type MangaEntry, type MangaRelease, type MangaReviewCard } from '@/lib/api';
import { anilistMangaUrl, anilistName, formatLabel } from '@/lib/anilist';
import { rowId, useRowKeys, useStable } from '@/lib/row-keys';
import { ago } from '@/lib/time';
import { formatSize } from '@/components/library/library-page';
import { Act, BANNED_GRID, BannedCard, DecideBar, DecideEmpty, DecidePanel, DecideSplit, RareAct, ReleaseChoice, ReleaseList, rowActions } from '@/components/decide';
import { Seeds } from '@/components/find/find-bar';
import { AnimePoster } from '@/components/AnimePoster';
import { MangaPickDialog, mangaFacts } from '@/components/MangaPickDialog';
import { QueueTick } from '@/components/queue/queue-page';
import { StatusTag } from '@/components/status-tag';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, InputGroup, InputGroupAddon, InputGroupInput, Spinner, cn } from '@zonsh/ui';

/** "Vol 1–14, Ch 138–147" for what a release says it holds. */
export function releaseSpan(release: Pick<MangaRelease, 'volumes' | 'chapters'>): string {
  const span = (label: string, pair: [number, number] | null) =>
    pair ? label + ' ' + (pair[0] === pair[1] ? pair[0] : pair[0] + '–' + pair[1]) : null;
  return [span('Vol', release.volumes), span('Ch', release.chapters)].filter(Boolean).join(', ');
}

/** Why a series is followed, in words. */
export function whyLabels(series: { why: string[]; anime: Array<{ name: string }> }): string[] {
  return series.why.map((why) =>
    why === 'anime' ? 'Linked to ' + (series.anime.map((anime) => anime.name).slice(0, 2).join(', ') || 'an anime') :
    why === 'library' ? 'In library' : 'Followed');
}

const NONE = new Set<string>();
const ROW = 40;

type Run = (key: string, work: () => Promise<unknown>, done?: string) => Promise<void>;

/** A series' plan -- the fewest releases that bring everything new they offer -- or, without one, its first release. */
const planOf = (card: MangaReviewCard) => {
  const plan = card.releases.filter((release) => release.role === 'plan');
  return plan.length ? plan : card.releases.slice(0, 1);
};
const hasPlan = (card: MangaReviewCard) => card.releases.some((release) => release.role === 'plan');
/** What releases add to the library, once each: "Vol 1–12". */
const addsOf = (releases: MangaRelease[]) => [...new Set(releases.flatMap((release) => (release.adds ? release.adds.split(' · ') : [])))].join(', ');

interface RowActs {
  click: (id: string, event: MouseEvent) => void;
  take: (card: MangaReviewCard) => void;
}

/** A series: a line. Memoised: moving the focus draws two rows. */
const SeriesRow = memo(function SeriesRow({ card, focused, busy, on }: { card: MangaReviewCard; focused: boolean; busy: boolean; on: RowActs }) {
  const name = anilistName(card);
  const plan = planOf(card);
  const adds = addsOf(plan);
  const guess = plan.some((release) => release.guess);
  const fact = 'font-mono text-13 text-foreground-soft';
  return (
    <div
      id={rowId(String(card.anilist_id))}
      data-focused={focused ? '' : undefined}
      onClick={(event) => on.click(String(card.anilist_id), event)}
      className={cn('group/row grid h-[40px] scroll-mb-4 scroll-mt-24 cursor-pointer items-center gap-x-3 px-(--row-pad) shadow-line hover:bg-raised data-[focused]:bg-lifted data-[focused]:shadow-[inset_3px_0_0_var(--mark),inset_0_-1px_0_var(--border)]', MANGA_COLUMNS)}
    >
      <AnimePoster url={card.cover} title={name} className='w-6 rounded-cover' />
      <span className='flex min-w-0 flex-col md:pr-2 md:flex-row md:items-center md:gap-2'>
        <span className='truncate row-name' title={name}>{name}</span>
        <span className={cn(fact, 'truncate text-muted-foreground md:shrink-0 md:max-2xl:hidden')}>
          {formatLabel(card.format)}<span className='md:hidden'>{adds && `, adds ${adds}`}</span>
        </span>
        {guess && <StatusTag variant='warning' className='max-md:hidden' title='Only the start of the name fits'>Check</StatusTag>}
      </span>
      <span className={cn(fact, 'truncate text-muted-foreground max-md:hidden')} title={card.owned?.replace(/ · /g, ', ')}>{card.owned ? card.owned.replace(/ · /g, ', ') : '–'}</span>
      <span className={cn(fact, 'truncate text-success max-md:hidden')} title={adds}>{adds || '–'}</span>
      <span className={cn(fact, 'text-right', 'max-2xl:hidden')}>{card.releases.length}</span>
      <span className={cn(fact, 'whitespace-nowrap text-right max-md:hidden')}>{formatSize(plan.reduce((sum, release) => sum + release.size_bytes, 0))}</span>
      <span className={cn(fact, 'text-right max-md:hidden')}><Seeds count={Math.min(...plan.map((release) => release.seeders))} /></span>
      <span className={cn(fact, 'text-right text-muted-foreground', 'max-2xl:hidden')}>{ago(Math.max(...card.releases.map((release) => release.found_at)))}</span>
      <span className={rowActions}>
        <Button size='icon-sm' variant='ghost' disabled={busy} onClick={() => on.take(card)} aria-label={'Download ' + name} title={plan.length > 1 ? `Download its ${plan.length} releases` : 'Download'}><Download /></Button>
      </span>
    </div>
  );
});
const MANGA_COLUMNS = 'grid-cols-[1.5rem_minmax(0,1fr)_2rem] [--row-pad:var(--table-edge)] md:grid-cols-[1.5rem_minmax(10rem,1fr)_minmax(0,6rem)_minmax(0,6rem)_5rem_3.5rem_2rem] 2xl:grid-cols-[1.5rem_minmax(10rem,1fr)_minmax(0,7rem)_minmax(0,7rem)_4rem_5rem_3.5rem_3rem_2rem]';

/**
 * The series, only the rows in or near view drawn. The page's scrolling area is the app's, shared by every page,
 * so the list measures where it starts in it.
 */
function SeriesList({ cards, focused, busy, on }: { cards: MangaReviewCard[]; focused: string | null; busy: Set<string>; on: RowActs }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = list?.closest<HTMLElement>('[data-slot=sidebar-inset]') ?? null;
    setArea(scroller);
    if (!list || !scroller) return;
    // Where the list starts in the scrolling area: again whenever what is above it changes size.
    const measure = () => {
      if (list.getClientRects().length === 0) return;
      setMargin(Math.round(list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop));
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (list.parentElement) observer.observe(list.parentElement);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  const virtualizer = useVirtualizer({
    count: cards.length,
    getScrollElement: () => area,
    estimateSize: () => ROW,
    getItemKey: (index) => cards[index].anilist_id,
    overscan: 12,
    scrollMargin: margin,
  });
  return (
    <>
      <div className={cn('eyebrow grid h-8 items-center gap-x-3 border-b border-border bg-card px-(--row-pad) max-md:hidden xl:sticky xl:top-(--bar-h) xl:z-10', MANGA_COLUMNS)}>
        <span /><span>Series</span><span>Library</span><span>Adds</span><span className={cn('text-right', 'max-2xl:hidden')}>Releases</span><span className='text-right'>Size</span><span className='text-right'>Seeds</span><span className={cn('text-right', 'max-2xl:hidden')}>Found</span><span />
      </div>
      <div ref={listRef} className='relative' style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const card = cards[item.index];
          return (
            <div key={item.key} className='absolute inset-x-0 top-0' style={{ transform: `translateY(${item.start - margin}px)` }}>
              <SeriesRow card={card} focused={focused === String(card.anilist_id)} busy={busy.has('series:' + card.anilist_id)} on={on} />
            </div>
          );
        })}
      </div>
    </>
  );
}

/** The series in focus: its releases -- the plan first, what else brings something, then other versions of the same books. */
function SeriesPanel({ card, chosen, onChoose, picked, busy, onTick, onAct, onTake, onMatch }: {
  card: MangaReviewCard;
  chosen: MangaRelease | undefined;
  onChoose: (hash: string) => void;
  picked: Set<string>;
  busy: Set<string>;
  onTick: (anilistId: number, infoHash: string, on: boolean) => void;
  onAct: Run;
  onTake: () => void;
  onMatch: () => void;
}) {
  const name = anilistName(card);
  const seriesBusy = busy.has('series:' + card.anilist_id);
  const plan = card.releases.filter((release) => release.role === 'plan');
  const others = card.releases.filter((release) => release.role === 'covered');
  const titles = new Map(card.releases.map((release) => [release.info_hash, release.title]));
  const fetch = (release: MangaRelease) => void onAct(release.info_hash, () => api.downloadMangaRelease(release.info_hash), 'Downloading ' + release.title);
  const choice = (release: MangaRelease) => {
    const sharing = release.covered_by ? titles.get(release.covered_by) : null;
    const releaseBusy = seriesBusy || busy.has(release.info_hash);
    return (
      <ReleaseChoice
        key={release.info_hash}
        title={release.title}
        url={release.detail_url}
        chosen={release.info_hash === chosen?.info_hash}
        onChoose={() => onChoose(release.info_hash)}
        before={<QueueTick label={'Tick ' + release.title} checked={picked.has(release.info_hash)} onChange={(on) => onTick(card.anilist_id, release.info_hash, on)} />}
        facts={(
          <>
            {releaseSpan(release) && <span className='text-foreground-soft'>{releaseSpan(release)}</span>}
            <span className='text-foreground-soft'>{formatSize(release.size_bytes)}</span>
            <span className='text-foreground-soft'><Seeds count={release.seeders} /></span>
            <span>{ago(release.found_at)}</span>
            {release.kind === 'novel' && <span>Light novel</span>}
            {release.adds === null ? <span>does not say what it adds</span>
              : release.adds ? <span className={release.role === 'covered' ? undefined : 'text-success'}>adds {release.adds.replace(/ · /g, ', ')}</span>
              : <span>nothing new</span>}
            {release.replaces && <span title='You have these as chapter files; the volumes take their place'>{release.replaces} replaces chapters</span>}
          </>
        )}
        tags={(
          <>
            {release.role === 'plan' && plan.length < card.releases.length && <StatusTag variant='info' title='One of the fewest that bring everything new'>Plan</StatusTag>}
            {release.trusted && <StatusTag variant='success'>Trusted</StatusTag>}
            {release.guess && <StatusTag variant='warning' title='Only the start of the name fits: is it this series?'>Check the match</StatusTag>}
            {release.role === 'covered' && sharing && <span className='basis-full truncate' title={sharing}>in {sharing}</span>}
          </>
        )}
        after={(
          <span className='flex shrink-0'>
            <Button size='icon-sm' variant='ghost' disabled={releaseBusy} onClick={() => fetch(release)} aria-label={'Download ' + release.title} title='Download this one'><Download /></Button>
            <Button size='icon-sm' variant='ghost' disabled={releaseBusy} onClick={() => void onAct(release.info_hash, () => api.discardMangaRelease(release.info_hash))} aria-label={'Discard ' + release.title} title='Discard'><X /></Button>
          </span>
        )}
      />
    );
  };
  return (
    <DecidePanel
      poster={card.cover}
      title={name}
      href={anilistMangaUrl(card.anilist_id)}
      facts={<span>{mangaFacts(card)}</span>}
      sub={card.romaji !== name ? card.romaji : null}
      actions={(
        <>
          <Act variant='primary' hint='⏎' disabled={seriesBusy} onClick={onTake} title={plan.length ? 'Only the files the library lacks' : undefined}>
            <Download data-icon='inline-start' /> {plan.length > 1 ? `Download ${plan.length}` : 'Download'}
          </Act>
          <Act hint='X' disabled={seriesBusy || !chosen} onClick={() => chosen && void onAct(chosen.info_hash, () => api.discardMangaRelease(chosen.info_hash))} title='Discard the chosen release'><X data-icon='inline-start' /> Discard</Act>
          <Act variant='ghost' hint='M' disabled={seriesBusy} onClick={onMatch} title='They are another series'><Link2 data-icon='inline-start' /> {picked.size ? `Relink ${picked.size}` : 'Relink'}</Act>
          <RareAct label='Blacklist' icon={<Ban />} className='text-destructive' disabled={seriesBusy} onClick={() => void onAct('series:' + card.anilist_id, () => api.blacklistMangaSeries(card.anilist_id), name + ' blacklisted')} title='Blacklist: never look for this series again' />
        </>
      )}
    >
      <p className='flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-12 text-muted-foreground'>
        <span className='text-foreground-soft'>{card.owned ? `Library has ${card.owned.replace(/ · /g, ', ')}` : 'Not in the library'}</span>
        {whyLabels(card).filter((label) => label !== 'In library').map((label) => <span key={label}>{label}</span>)}
      </p>
      <ReleaseList count={card.releases.length - others.length}>{card.releases.filter((release) => release.role !== 'covered').map(choice)}</ReleaseList>
      {others.length > 0 && (
        <section>
          <h3 className='pb-1 text-13'>Same books, other uploads</h3>
          <ul className='-mx-5 flex flex-col gap-px'>{others.map(choice)}</ul>
        </section>
      )}
    </DecidePanel>
  );
}

export default function MangaReview({ blacklist = false }: { blacklist?: boolean }) {
  const [items, setItems] = useState<MangaReviewCard[]>(() => recall<{ items: MangaReviewCard[] }>(pagePaths.mangaReview)?.items ?? []);
  const [blacklisted, setBlacklisted] = useState<MangaBlacklistRow[]>([]);
  const [loading, setLoading] = useState(() => blacklist || recall(pagePaths.mangaReview) === undefined);
  const [query, setQuery] = useKept(blacklist ? 'manga.blacklist.query' : 'manga.review.query', '');
  // Per card: the releases ticked, and whether something is waiting on the server.
  const [ticked, setTicked] = useState<Record<number, Set<string>>>({});
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [matchFor, setMatchFor] = useState<{ card: MangaReviewCard; hashes: string[] } | null>(null);
  // The panel as a sheet, on a narrow window; the release picked in it, of the series in focus.
  const [sheet, setSheet] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  // Every shown card's plan at once: asked first, then taken series by series.
  const [allPlans, setAllPlans] = useState(false);
  const [taking, setTaking] = useState<{ done: number; of: number } | null>(null);
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    try {
      if (blacklist) {
        const answer = await api.mangaBlacklist();
        if (mine === loads.current) setBlacklisted(answer.items);
      } else {
        const answer = await api.mangaReview();
        if (mine === loads.current) setItems(answer.items);
      }
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      if (mine === loads.current) setLoading(false);
    }
  }, [blacklist]);

  useEvery(load, 30000, [load]);

  const act = useCallback<Run>(async (key, work, done) => {
    setBusy((current) => new Set(current).add(key));
    try {
      await work();
      if (done) toast.success(done);
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, [load]);

  const tick = useCallback((anilistId: number, infoHash: string, on: boolean) => {
    setTicked((current) => {
      const next = new Set(current[anilistId] ?? []);
      if (on) next.add(infoHash);
      else next.delete(infoHash);
      return { ...current, [anilistId]: next };
    });
  }, []);

  async function takeAllPlans(cards: MangaReviewCard[]) {
    setAllPlans(false);
    setTaking({ done: 0, of: cards.length });
    let releases = 0;
    const failed: string[] = [];
    for (const [index, card] of cards.entries()) {
      try {
        releases += (await api.takeMangaPlan(card.anilist_id)).approved.length;
      } catch (error: any) {
        failed.push(anilistName(card) + ': ' + error.message);
      }
      setTaking({ done: index + 1, of: cards.length });
    }
    setTaking(null);
    if (releases) toast.success(`Downloading ${releases} release${releases === 1 ? '' : 's'} for ${cards.length - failed.length} series`);
    if (failed.length) toast.error(`${failed.length} plan${failed.length === 1 ? '' : 's'} not taken: ${failed[0]}${failed.length > 1 ? ' …' : ''}`);
    await load();
  }

  async function lookNow() {
    setLooking(true);
    try {
      const answer = await api.runManga();
      toast.success(answer.started ? 'Looking now' : 'Already looking');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLooking(false);
    }
  }

  // The filter follows the typing a moment behind, so the field never waits for the list.
  const needle = useDeferredValue(query.trim().toLocaleLowerCase());
  const shown = useMemo(() => items.filter((card) =>
    !needle || [card.name, card.romaji, card.english, ...card.releases.map((release) => release.title)]
      .some((text) => (text ?? '').toLocaleLowerCase().includes(needle))), [items, needle]);
  // The shown cards with a plan: what "Download all plans" takes (the filter narrows it).
  const planned = useMemo(() => shown.filter((card) => card.releases.some((release) => release.role === 'plan')), [shown]);
  const plannedReleases = planned.reduce((sum, card) => sum + card.releases.filter((release) => release.role === 'plan').length, 0);
  const shownBlacklist = useMemo(
    () => blacklisted.filter((row) => !needle || (row.title ?? '').toLocaleLowerCase().includes(needle)),
    [blacklisted, needle],
  );

  const cardOf = (id: string) => shown.find((card) => String(card.anilist_id) === id);
  const chosenOf = (card: MangaReviewCard) => card.releases.find((release) => release.info_hash === choice) ?? planOf(card)[0];
  function take(card: MangaReviewCard) {
    const name = anilistName(card);
    if (hasPlan(card)) {
      void act('series:' + card.anilist_id, () => api.takeMangaPlan(card.anilist_id), 'Downloading ' + name);
      return;
    }
    const release = chosenOf(card);
    if (release) void act(release.info_hash, () => api.downloadMangaRelease(release.info_hash), 'Downloading ' + release.title);
  }
  const relink = (card: MangaReviewCard) => {
    const hashes = [...(ticked[card.anilist_id] ?? NONE)];
    setMatchFor({ card, hashes: hashes.length ? hashes : card.releases.map((release) => release.info_hash) });
  };
  const withCard = (run: (card: MangaReviewCard) => void) => (id: string) => { const card = blacklist ? undefined : cardOf(id); if (card && !busy.has('series:' + id)) run(card); };
  const step = (by: number) => withCard((card) => {
    const next = card.releases[card.releases.indexOf(chosenOf(card)) + by];
    if (next) setChoice(next.info_hash);
  });
  const keys = useRowKeys(useMemo(() => (blacklist ? [] : shown.map((card) => String(card.anilist_id))), [shown, blacklist]), {
    enter: withCard(take),
    d: withCard(take),
    x: withCard((card) => { const release = chosenOf(card); if (release) void act(release.info_hash, () => api.discardMangaRelease(release.info_hash)); }),
    m: withCard(relink),
    ' ': withCard((card) => { const release = chosenOf(card); if (release) tick(card.anilist_id, release.info_hash, !ticked[card.anilist_id]?.has(release.info_hash)); }),
    arrowright: step(1),
    arrowleft: step(-1),
  }, [needle]);
  const focused = keys.focused ? cardOf(keys.focused) : undefined;
  const on = useStable<RowActs>({
    click: (id, event) => { if (!(event.target as HTMLElement).closest('a, button')) { keys.focus(id); setSheet(true); } },
    take,
  });

  return (
    <div className='flex flex-col'>
      <DecideBar>
        <InputGroup className='w-56 max-sm:w-auto max-sm:min-w-32 max-sm:flex-1'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput aria-label='Filter' placeholder={blacklist ? 'Title' : 'Series or release'} value={query} onChange={(event) => setQuery(event.target.value)} />
        </InputGroup>
        {blacklist && <span className='font-mono text-12 text-muted-foreground'>{shownBlacklist.length}</span>}
        {!blacklist && (
          <div className='ml-auto flex items-center gap-1'>
            {planned.length > 1 && (
              <Button size='sm' variant='secondary' disabled={taking !== null} onClick={() => setAllPlans(true)} title='The fewest releases of every series shown that bring everything new'>
                <Download data-icon='inline-start' /> {taking ? `${taking.done} of ${taking.of}` : `Download all ${planned.length}`}
              </Button>
            )}
            <Button size='icon-sm' variant='ghost' onClick={() => void lookNow()} disabled={looking} aria-label='Look for releases now' title='Look for releases now'>
              <RefreshCw className={cn(looking && 'animate-spin')} />
            </Button>
          </div>
        )}
      </DecideBar>
      <AlertDialog open={allPlans} onOpenChange={(open) => { if (!open) setAllPlans(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Download {plannedReleases} release{plannedReleases === 1 ? '' : 's'}?</AlertDialogTitle>
            <AlertDialogDescription>
              Of {planned.length} series{needle ? ', those shown' : ''}: the fewest that bring everything new, only the files the library lacks.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setAllPlans(false)}>Cancel</Button>
            <Button onClick={() => void takeAllPlans(planned)}><Download data-icon='inline-start' /> Download {plannedReleases}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {loading ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : blacklist ? (
        shownBlacklist.length === 0 ? <DecideEmpty>{needle ? 'Nothing matches' : 'Nothing blacklisted'}</DecideEmpty> : (
          <div className={BANNED_GRID}>
            {shownBlacklist.map((row) => (
              <BannedCard
                key={row.anilist_id}
                poster={<AnimePoster url={row.cover} title={row.title} className='rounded-none' />}
                title={row.title || 'AniList ' + row.anilist_id}
                note={formatLabel(row.format)}
                actions={(
                  <>
                    <Button size='icon-sm' variant='secondary' nativeButton={false}
                      render={<a href={anilistMangaUrl(row.anilist_id)} target='_blank' rel='noreferrer' title='On AniList' aria-label={row.title + ' on AniList'} />}><ExternalLink /></Button>
                    <Button size='icon-sm' variant='secondary' title='Restore' aria-label={'Restore ' + row.title} disabled={busy.has('series:' + row.anilist_id)}
                      onClick={() => void act('series:' + row.anilist_id, () => api.restoreMangaSeries(row.anilist_id), row.title + ' restored')}><RotateCcw /></Button>
                  </>
                )}
              />
            ))}
          </div>
        )
      ) : shown.length === 0 ? (
        <DecideEmpty>{needle ? 'Nothing matches' : 'All decided'}</DecideEmpty>
      ) : (
        <DecideSplit
          open={sheet}
          onClose={() => setSheet(false)}
          list={<SeriesList cards={shown} focused={keys.focused} busy={busy} on={on} />}
          panel={focused && (
            <SeriesPanel
              card={focused}
              chosen={chosenOf(focused)}
              onChoose={setChoice}
              picked={ticked[focused.anilist_id] ?? NONE}
              busy={busy}
              onTick={tick}
              onAct={act}
              onTake={() => take(focused)}
              onMatch={() => relink(focused)}
            />
          )}
        />
      )}

      <MangaPickDialog
        query={matchFor ? anilistName(matchFor.card) : null}
        kind={matchFor?.card.kind ?? null}
        title='Which series is it?'
        description={matchFor ? `Moves ${matchFor.hashes.length} release${matchFor.hashes.length === 1 ? '' : 's'}` : ''}
        action='Move here'
        onClose={() => setMatchFor(null)}
        onPick={async (entry: MangaEntry) => {
          if (!matchFor) return;
          const { card, hashes } = matchFor;
          // The dialog closes at once; the card shows itself busy while the releases move.
          setMatchFor(null);
          setTicked((current) => ({ ...current, [card.anilist_id]: new Set() }));
          void act('series:' + card.anilist_id, () => api.matchMangaReleases(hashes, entry.anilist_id), 'Moved to ' + anilistName(entry));
        }}
      />
    </div>
  );
}

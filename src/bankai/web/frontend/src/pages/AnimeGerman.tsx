import { usePolled } from '@/lib/polling';
import { useMemo, useState, type MouseEvent } from 'react';
import { Ban, Download, Link2, RefreshCw, Replace, Search, ShieldCheck, X, Radar } from 'lucide-react';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { api, type MagnetAssignment, type MagnetMissingEpisode, type AnimeGermanRelease, type AnimeGermanReview as Review, type AnimeGermanTitle } from '@/lib/api';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { MagnetReplaceDialog } from '@/components/MagnetReplaceDialog';
import { StatusTag } from '@/components/status-tag';
import { ReleaseLine } from '@/components/release-line';
import { SwarmSeeds, seedFact } from '@/components/swarm-seeds';
import { formatSize } from '@/components/library/library-page';
import { useProgressive } from '@/lib/progressive';
import { timeAgo } from '@/lib/utils';
import { inBatches, useRowPicks } from '@/lib/row-picks';
import { SelectionBar } from '@/components/selection-bar';
import { GermanBatchDialog, type BatchPlan, type BatchRelease } from '@/components/GermanBatchDialog';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, Empty, EmptyMedia, EmptyTitle, InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsList, TabsTab,
} from '@zonsh/ui';

type Show = 'all' | 'missing' | 'no_german' | 'queued';
type Row = AnimeGermanRelease & {
  /** The AniList entry it is matched to; none for an unmatched release. */
  anime: AnimeGermanTitle | null;
  /** What the table calls it: the anime's name, else the release's own. */
  name: string;
};
type SortKey = 'name' | 'release' | 'resolution' | 'size' | 'seeders' | 'leechers' | 'source' | 'found';
const FIRST_DIRECTION: Record<SortKey, SortDir> = {
  name: 'asc', release: 'asc', resolution: 'desc', size: 'desc', seeders: 'desc', leechers: 'desc', source: 'asc', found: 'desc',
};
const SORTERS: Record<SortKey, (row: Row) => string | number> = {
  name: (row) => row.name.toLocaleLowerCase(),
  release: (row) => row.title.toLocaleLowerCase(),
  resolution: (row) => parseInt(row.resolution ?? '', 10) || 0,
  size: (row) => row.size_bytes,
  seeders: (row) => row.seeders,
  leechers: (row) => row.leechers,
  source: (row) => `${row.source_label} ${row.indexer ?? ''}`.toLocaleLowerCase(),
  found: (row) => row.found_at,
};
// Releases of all kinds, batches (a season's pack, a range) alone, or single episodes alone.
type Size = 'all' | 'batch' | 'single';


/**
 * German-dubbed anime the library lacks (web/anime_german.py), found on nekobt, AnimeZ, the indexers and
 * nyaa every half hour, waiting for a word: an anime not in the library, or one whose episodes have no
 * German audio. Download takes a release -- a Replace of the episodes without German, else a plain
 * download -- and Remove offers it no more. Releases no AniList entry answered for wait under Unmatched.
 */
export default function AnimeGerman() {
  const [show, setShow] = useState<Show>('all');
  const [size, setSize] = useState<Size>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'found', dir: 'desc' });
  const [looking, setLooking] = useState(false);
  // Releases whose swarm has no seed left (torrent/swarm.py): out of the list unless asked for.
  const [showDead, setShowDead] = useState(false);
  // Releases being linked to another AniList entry, and the name searched first.
  const [linking, setLinking] = useState<{ ids: string[]; query: string } | null>(null);
  // Hidden at once on Download or Remove, before the server has answered.
  const [gone, setGone] = useState<Set<string>>(new Set());
  // A release being replaced: the Replace dialog shows what each of its files replaces, then queues it.
  // The ticked releases being checked in one dialog before they are queued.
  const [batch, setBatch] = useState<{ releases: Row[]; doubled: number } | null>(null);
  const [replacing, setReplacing] = useState<{ release: AnimeGermanRelease; magnet: string; paths: string[]; missing: MagnetMissingEpisode[] } | null>(null);

  const [review, , load] = usePolled<Review>(() => api.animeGerman(), 60_000);

  function hide(ids: string[]) {
    setGone((current) => new Set([...current, ...ids]));
  }

  function unhide(ids: string[]) {
    setGone((current) => {
      const next = new Set(current);
      ids.forEach((id) => next.delete(id));
      return next;
    });
  }

  function download(release: AnimeGermanRelease) {
    if ((release.replaces?.length ?? 0) > 0) {
      // Files the library has go: first the Replace dialog, with what each of the torrent's files replaces.
      void inBackground(api.animeGermanPlan(release.id), {
        loading: 'Reading ' + release.title + '…',
        success: 'Check what it replaces, then Replace',
      }).then((plan) => setReplacing({ release, ...plan }), () => undefined);
      return;
    }
    hide([release.id]);
    void inBackground(api.animeGermanDownload(release.id), {
      loading: 'Queuing ' + release.title + '…',
      success: (result) =>
        result.library === 'movies'
          ? 'Queued: a film of its own, it goes into Movies & Shows once downloaded'
          : result.library === 'review'
          ? 'Queued: once downloaded it waits in Anime → Review, for you to say whether it is a film or part of a show'
          : 'Queued: it goes into the anime library once downloaded',
    }).then(() => load(), () => unhide([release.id]));
  }

  function remove(ids: string[]) {
    hide(ids);
    void inBackground(api.animeGermanDiscard(ids), {
      loading: 'Removing…',
      success: (result) => `${result.discarded} release${result.discarded === 1 ? '' : 's'} removed from the review`,
    }).then(() => load(), () => unhide(ids));
  }

  // Not the anime it was matched to: neither are later releases of its name (an indexer's leaves the review,
  // as it is no anime; another source's waits under Unmatched).
  function reject(ids: string[]) {
    hide(ids);
    void inBackground(api.animeGermanReject(ids), {
      loading: 'Unmatching…',
      success: (result) => `${result.rejected} release${result.rejected === 1 ? '' : 's'} unmatched; later ones of the name will be too`,
    }).then(() => { unhide(ids); load(); }, () => unhide(ids));
  }

  // The ticked releases, checked in one dialog (GermanBatchDialog: each Replace's files asked of the swarm and
  // matched), then queued at once -- a Replace each where it replaces, a download elsewhere. What the server
  // still refuses (German audio would go) stays in the table, its reason said.
  function takeMany(chosen: Row[]) {
    const takeable = chosen.filter((row) => row.anime && !row.anime.blacklisted && row.status !== 'queued');
    // Two releases of the same episodes (1080p and 720p): the first in the table's order goes, the other waits.
    const claimed = new Set<string>();
    const go: Row[] = [];
    let doubled = 0;
    for (const row of takeable) {
      const episodes = [...(row.replaces ?? []), ...(row.adds ?? [])].map(([anilist, episode]) => `${anilist}:${episode}`);
      if (episodes.some((key) => claimed.has(key))) { doubled++; continue; }
      episodes.forEach((key) => claimed.add(key));
      go.push(row);
    }
    if (go.length === 0) {
      toast.warning(doubled ? 'They all hold the same episodes as one another: take one by hand' : 'None of them can be downloaded (unmatched, blacklisted or queued)');
      return;
    }
    setBatch({ releases: go, doubled });
  }

  function queueChecked(chosen: { release: BatchRelease; plan?: BatchPlan; assignments?: MagnetAssignment[] }[]) {
    setBatch(null);
    picks.clear();
    const ids = chosen.map((one) => one.release.id);
    const replacing = chosen.filter((one) => (one.release.replaces?.length ?? 0) > 0).length;
    hide(ids);
    const work = inBatches(chosen, async ({ release, plan, assignments }) => {
      if ((release.replaces?.length ?? 0) > 0) {
        const use = plan ?? (await api.animeGermanPlan(release.id));
        // Adjusted in the check: those files, each as the episode picked for it.
        await api.animeReplaceMagnet(use.paths, use.magnet, false, use.missing, assignments, true);
        await api.animeGermanQueued(release.id).catch(() => undefined);
      } else if (assignments?.length) {
        // A download matched by hand (another anime, season or episode): those files as those episodes.
        const use = plan ?? (await api.animeGermanPlan(release.id));
        await api.animeReplaceMagnet([], use.magnet, false, [], assignments, true);
        await api.animeGermanQueued(release.id).catch(() => undefined);
      } else {
        await api.animeGermanDownload(release.id);
      }
    }).then((failed) => {
      if (failed.length === chosen.length) throw new Error(failed[0].error);
      return failed;
    });
    void inBackground(work, {
      loading: `Queuing ${chosen.length} release${chosen.length === 1 ? '' : 's'}${replacing ? ` (${replacing} as Replace)` : ''}…`,
      success: (failed) => {
        const queued = chosen.length - failed.length;
        return `${queued} release${queued === 1 ? '' : 's'} queued${failed.length ? ` · ${failed.length} refused, still in the table` : ''}`;
      },
      error: `None of the ${chosen.length} could be queued`,
    }).then(
      (failed) => {
        unhide(failed.map((one) => one.item.release.id));
        failed.slice(0, 4).forEach((one) => toast.warning(`${one.item.release.title}: ${one.error}`));
        void load();
      },
      () => { unhide(ids); void load(); },
    );
  }

  async function lookNow() {
    setLooking(true);
    try {
      const result = await api.animeGermanRefresh();
      toast.success(
        `${result.added} new release${result.added === 1 ? '' : 's'} for review (${result.found} German anime releases looked at, ${result.descriptions} description${result.descriptions === 1 ? '' : 's'} read)`,
      );
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLooking(false);
    }
  }

  // Every release one row, matched or not: sorted and filtered as a whole.
  const rows = useMemo(() => {
    const all: Row[] = [
      ...(review?.titles ?? []).flatMap((title) => title.releases.map((release) => ({
        ...release, anime: title, name: title.name ?? title.romaji ?? `AniList ${title.anilist_id}`,
      }))),
      ...(review?.unmatched ?? []).map((release) => ({ ...release, anime: null, name: release.title })),
    ];
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const shown = all.filter((row) =>
      !gone.has(row.id)
      && (showDead || row.status === 'queued' || row.swarm?.state !== 'dead')
      // Queued ones wait for their episodes under their own tab, out of the list still to decide on.
      && (show === 'queued' ? row.status === 'queued' : row.status !== 'queued' && (show === 'all' || (row.anime !== null && row.anime.state === show)))
      && (size === 'all' || (size === 'batch') === Boolean(row.batch))
      && words.every((word) => `${row.name} ${row.anime?.romaji ?? ''} ${row.title}`.toLocaleLowerCase().includes(word)));
    const pick = SORTERS[sort.key];
    const factor = sort.dir === 'asc' ? 1 : -1;
    return shown.sort((left, right) => {
      const a = pick(left);
      const b = pick(right);
      return (typeof a === 'string' || typeof b === 'string' ? String(a).localeCompare(String(b)) : a === b ? 0 : a < b ? -1 : 1) * factor;
    });
  }, [review, show, size, gone, query, sort, showDead]);
  const counts = useMemo(() => {
    // Releases, as the table's rows and the sidebar's badge are, not titles.
    const live = (release: AnimeGermanRelease) => showDead || release.swarm?.state !== 'dead';
    const of = (state: string | null, queued = false) => (review?.titles ?? [])
      .filter((title) => state === null || title.state === state)
      .reduce((sum, title) => sum + title.releases.filter((release) => (release.status === 'queued') === queued && (queued || live(release))).length, 0);
    return { all: of(null) + (review?.unmatched.filter(live).length ?? 0), missing: of('missing'), no_german: of('no_german'), queued: of(null, true) };
  }, [review, showDead]);
  const deadCount = useMemo(() => [...(review?.titles ?? []).flatMap((title) => title.releases), ...(review?.unmatched ?? [])]
    .filter((release) => release.status !== 'queued' && release.swarm?.state === 'dead' && !gone.has(release.id)).length, [review, gone]);

  function checkSeeds(ids: string[]) {
    void inBackground(api.swarmCheck('anime', ids), {
      loading: `Asking the swarm${ids.length === 1 ? '' : 's'} of ${ids.length} release${ids.length === 1 ? '' : 's'}…`,
      success: (result) => `${result.alive} of ${result.checked} have a seed that answered`,
    }).then(() => load(), () => undefined);
  }
  // Hundreds of rows rendered at once took a second before anything showed: the first at once, the rest just after.
  const shownRows = useProgressive(rows);
  const picks = useRowPicks(useMemo(() => rows.map((row) => row.id), [rows]), [show, size, query]);
  const pickedRows = useMemo(() => rows.filter((row) => picks.picked.has(row.id)), [rows, picks.picked]);
  const takeable = pickedRows.filter((row) => row.anime && !row.anime.blacklisted && row.status !== 'queued');
  const toReplace = takeable.filter((row) => (row.replaces?.length ?? 0) > 0).length;
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST_DIRECTION));

  return (
    <div className='flex h-full min-h-0 flex-col gap-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <Tabs value={show} onValueChange={(value) => setShow(value as Show)} className='w-auto'>
          <TabsList>
            <TabsTab value='all'>All <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.all}</span></TabsTab>
            <TabsTab value='missing'>Not in library <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.missing}</span></TabsTab>
            <TabsTab value='no_german'>Without German <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.no_german}</span></TabsTab>
            <TabsTab value='queued'>Queued <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.queued}</span></TabsTab>
          </TabsList>
        </Tabs>
        <Tabs value={size} onValueChange={(value) => setSize(value as Size)} className='w-auto'>
          <TabsList>
            <TabsTab value='all'>Any size</TabsTab>
            <TabsTab value='batch'>Batches</TabsTab>
            <TabsTab value='single'>Single episodes</TabsTab>
          </TabsList>
        </Tabs>
        <InputGroup className='w-56'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Filter' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter releases' />
        </InputGroup>
        <div className='ml-auto flex items-center gap-2'>
        {deadCount > 0 && (
          <Button variant={showDead ? 'secondary' : 'ghost'} aria-pressed={showDead} onClick={() => setShowDead((on) => !on)}
            title='Releases no seed answered for in several checks. They come back by themselves when a seed does.'>
            {showDead ? 'Hide dead' : 'Show dead'} <span className='font-mono text-xs tabular-nums text-muted-foreground'>{deadCount}</span>
          </Button>
        )}
        <Button variant='secondary' onClick={() => void lookNow()} disabled={looking}>
          <RefreshCw data-icon='inline-start' className={looking ? 'animate-spin' : ''} /> {looking ? 'Looking…' : 'Look now'}
        </Button>
        </div>
      </div>

      {review === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyMedia><ShieldCheck /></EmptyMedia>
          <EmptyTitle>{query ? 'Nothing matches' : 'Nothing to review'}</EmptyTitle>
        </Empty>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 flex-1 overflow-auto' }}>
          <TableHeader className='sticky top-0 z-10 bg-(--secondary)'>
            <TableRow>
              <TableHead className='w-8 pr-0'>
                <QueueTick
                  label='Select every release shown'
                  checked={pickedRows.length > 0 && pickedRows.length === rows.length}
                  indeterminate={pickedRows.length > 0 && pickedRows.length < rows.length}
                  onChange={picks.all}
                />
              </TableHead>
              <TableHead className='w-10'><span className='sr-only'>Cover</span></TableHead>
              <SortHeader label='Anime' column='name' sort={sort} onSort={toggleSort} />
              <SortHeader label='Release' column='release' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Res' column='resolution' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
              <SortHeader label='Peers' column='leechers' sort={sort} onSort={toggleSort} className='hidden min-[1800px]:table-cell' align='right' />
              <SortHeader label='Source' column='source' sort={sort} onSort={toggleSort} className='hidden min-[1800px]:table-cell' />
              <SortHeader label='Found' column='found' sort={sort} onSort={toggleSort} className='max-md:hidden' />
              <TableHead className='sticky right-0 bg-(--secondary)'><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownRows.map((row) => (
              <ReleaseRow
                key={row.id}
                row={row}
                picked={picks.picked.has(row.id)}
                onTick={(on) => picks.tick(row.id, on)}
                onRowClick={(event) => picks.rowClick(row.id, event)}
                onRowMouseDown={picks.rowMouseDown}
                // A blacklisted anime's downloads are refused: shown, tagged, not offered.
                onDownload={row.anime?.blacklisted ? undefined : download}
                onRemove={(r) => remove([r.id])}
                onReject={(r) => reject([r.id])}
                onLink={(r) => setLinking({ ids: [r.id], query: r.anime ? r.name : r.title })}
              />
            ))}
          </TableBody>
        </Table>
      )}

      <SelectionBar count={pickedRows.length} noun='release' onClear={picks.clear}>
        <Button size='sm' disabled={takeable.length === 0} onClick={() => takeMany(pickedRows)}
          title='Queue every ticked release: a Replace where it replaces episodes without German, a download elsewhere'>
          {toReplace === takeable.length && toReplace > 0 ? <Replace data-icon='inline-start' /> : <Download data-icon='inline-start' />}
          {toReplace === 0 ? `Download ${takeable.length}` : toReplace === takeable.length ? `Replace ${toReplace}` : `Download ${takeable.length - toReplace} · Replace ${toReplace}`}
        </Button>
        <Button size='sm' variant='secondary' onClick={() => {
          const first = pickedRows[0];
          setLinking({ ids: pickedRows.map((row) => row.id), query: first.anime ? first.name : first.title });
        }}>
          <Link2 data-icon='inline-start' /> Link
        </Button>
        <Button size='sm' variant='secondary' disabled={!pickedRows.some((row) => row.anime)}
          onClick={() => { reject(pickedRows.filter((row) => row.anime).map((row) => row.id)); picks.clear(); }}
          title='Not the anime they were matched to; later releases of their names will not be either'>
          <Ban data-icon='inline-start' /> Not this anime
        </Button>
        <Button size='sm' variant='secondary' onClick={() => checkSeeds(pickedRows.map((row) => row.id))} title='Connect to their peers now and see whether a seed is there'>
          <Radar data-icon='inline-start' /> Check seeds
        </Button>
        <Button size='sm' variant='secondary' onClick={() => { remove(pickedRows.map((row) => row.id)); picks.clear(); }}>
          <X data-icon='inline-start' /> Remove
        </Button>
      </SelectionBar>

      <GermanBatchDialog releases={batch?.releases ?? null} doubled={batch?.doubled ?? 0} onClose={() => setBatch(null)} onQueue={queueChecked} />

      <MagnetReplaceDialog
        open={replacing !== null}
        initialMagnet={replacing?.magnet}
        count={replacing?.paths.length ?? 0}
        what='episode'
        paths={replacing?.paths ?? []}
        missing={replacing?.missing ?? []}
        scope='anime'
        onClose={() => setReplacing(null)}
        onSubmit={async (magnet, force, assignments) => {
          const target = replacing;
          if (!target) return { ok: false };
          try {
            const result = await api.animeReplaceMagnet(target.paths, magnet, force, target.missing, assignments, true);
            const replaced = result.episodes.length - result.episodes_to_fill;
            const parts = [
              replaced > 0 && `${replaced} episode${replaced === 1 ? '' : 's'} to be replaced`,
              result.episodes_to_fill > 0 && `${result.episodes_to_fill} to be downloaded`,
            ].filter(Boolean).join(', ');
            toast.success(`${result.anilist_title}: ${parts}`);
            hide([target.release.id]);
            await api.animeGermanQueued(target.release.id).catch(() => undefined);
            void load();
            return { ok: true };
          } catch (error: any) {
            if (!force && /confirm/i.test(error.message)) return { ok: false, confirm: error.message };
            toast.error(error.message);
            return { ok: false };
          }
        }}
      />

      <AniListPickDialog
        query={linking?.query ?? null}
        onClose={() => setLinking(null)}
        title='Which anime is this release?'
        description='Releases of this name are matched to the anime you pick from now on.'
        onPick={async (anime) => {
          const target = linking;
          if (!target) return;
          setLinking(null);
          await inBackground(api.animeGermanLink(target.ids, anime.anilist_id), {
            loading: 'Linking to ' + (anime.name ?? anime.romaji) + '…',
            success: 'Linked to ' + (anime.name ?? anime.romaji),
          }).then(() => load(), () => undefined);
        }}
      />
    </div>
  );
}

/** What the library has of an anime, in a few words. */
function libraryState(title: AnimeGermanTitle): string {
  if (title.state === 'missing') return 'not in library';
  const of = title.episodes ? `/${title.episodes}` : '';
  return [
    `${title.owned}${of} in library`,
    title.owned_german ? `${title.owned_german} with German` : 'none with German',
    title.owned_unread > 0 ? `${title.owned_unread} not read yet` : null,
  ].filter(Boolean).join(' · ');
}

/** "E05", "E01–E12": the episodes a release holds. */
function span(release: AnimeGermanRelease): string | null {
  if (release.episodes) {
    const [first, last] = release.episodes;
    const episodes = first === last ? `Episode ${first}` : `Episodes ${first}–${last}`;
    // A pack of several seasons (Overlord S01–S04): its seasons first.
    return release.seasons ? `Seasons ${release.seasons[0]}–${release.seasons[1]} · ${episodes}` : episodes;
  }
  return release.episode != null ? `Episode ${release.episode}` : null;
}

/** What Download would do with it, in the library's terms. */
function effect(release: AnimeGermanRelease, owned: boolean): string | null {
  const replaces = release.replaces?.length ?? 0;
  const adds = release.adds?.length ?? 0;
  const parts = [
    replaces && `replaces ${replaces} without German`,
    adds && (owned ? `adds ${adds} not in the library` : null),
    (release.german_already?.length ?? 0) > 0 && `${release.german_already!.length} in German already (left out)`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** One release: the anime it is, its name linked to its page, its facts, and what can be done. */
function ReleaseRow({
  row,
  picked,
  onTick,
  onRowClick,
  onRowMouseDown,
  onDownload,
  onRemove,
  onReject,
  onLink,
}: {
  row: Row;
  picked: boolean;
  onTick: (on: boolean) => void;
  onRowClick: (event: MouseEvent) => void;
  onRowMouseDown: (event: MouseEvent) => void;
  onDownload?: (release: AnimeGermanRelease) => void;
  onRemove: (release: Row) => void;
  onReject: (release: Row) => void;
  onLink: (release: Row) => void;
}) {
  const anime = row.anime;
  const replace = (row.replaces?.length ?? 0) > 0;
  const facts = [
    row.german_by && row.german_by !== 'unsure' ? `German ${row.german_by === 'listed' ? 'listed' : `in the ${row.german_by}`}` : null,
    span(row),
    effect(row, (anime?.owned ?? 0) > 0),
    row.source === 'animez' ? 'seeds after' : null,
  ].filter(Boolean).join(' · ');
  return (
    <TableRow className='data-row' data-selected={picked ? '' : undefined} onClick={onRowClick} onMouseDown={onRowMouseDown}>
      <TableCell className='w-8 py-1 pr-0'>
        <QueueTick label={'Select ' + row.title} checked={picked} onChange={onTick} />
      </TableCell>
      <TableCell className='w-10 py-1'>
        <AnimePoster url={anime?.cover ?? null} title={row.name} className='w-8 rounded-sm' />
      </TableCell>
      <TableCell className='max-w-52 py-1.5 max-md:max-w-0 max-md:w-full 2xl:max-w-64'>
        {anime ? (
          <div className='min-w-0'>
            <div className='flex items-center gap-1.5'>
              <a href={`https://anilist.co/anime/${anime.anilist_id}`} target='_blank' rel='noreferrer'
                className='truncate font-medium text-foreground hover:underline' title={anime.romaji && anime.romaji !== row.name ? `${row.name} · ${anime.romaji}` : row.name}>
                {row.name}{anime.year ? ` (${anime.year})` : ''}
              </a>
              {anime.blacklisted && <StatusTag variant='destructive' title='Its downloads are refused until it is taken off the blacklist'>Blacklisted</StatusTag>}
            </div>
            <div className='truncate text-[0.68rem] text-muted-foreground'>
              {[anime.format?.replace('_', ' '), libraryState(anime)].filter(Boolean).join(' · ')}
            </div>
          </div>
        ) : (
          <StatusTag variant='warning' title='No AniList entry answered for its name'>Unmatched</StatusTag>
        )}
        <ReleaseLine title={row.title} url={row.info_url} facts={[row.resolution, formatSize(row.size_bytes), seedFact(row.swarm, row.seeders ?? 0), timeAgo(row.found_at)]} />
      </TableCell>
      <TableCell className='max-w-[13rem] py-1.5 max-md:hidden 2xl:max-w-[22rem]'>
        {row.info_url ? (
          <a href={row.info_url} target='_blank' rel='noreferrer' className='block truncate font-mono text-xs text-foreground hover:underline' title={row.title}>{row.title}</a>
        ) : (
          <span className='block truncate font-mono text-xs' title={row.title}>{row.title}</span>
        )}
        {(facts || row.german_by === 'unsure') && (
          <div className='flex min-w-0 items-center gap-1.5'>
            {row.german_by === 'unsure' && (
              <StatusTag variant='warning' title='Only a language tag in its name says German ("[GER]", "JAP.ENG.GER"), and no description says it is audio: it may be German subtitles alone'>
                Unsure
              </StatusTag>
            )}
            {facts && <div className='truncate text-[0.68rem] text-muted-foreground' title={facts}>{facts}</div>}
          </div>
        )}
        {row.failed && row.status !== 'queued' && (
          <div className='truncate text-[0.68rem] text-destructive' title={row.failed}>Download failed: {row.failed}</div>
        )}
      </TableCell>
      <TableCell className='py-1.5 font-mono text-xs max-md:hidden'>{row.resolution ?? '–'}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden'>{formatSize(row.size_bytes)}</TableCell>
      <TableCell numeric className='py-1.5 text-xs max-md:hidden'><SwarmSeeds swarm={row.swarm} seeders={row.seeders} /></TableCell>
      <TableCell numeric className='hidden py-1.5 text-xs min-[1800px]:table-cell'>{row.leechers}</TableCell>
      <TableCell className='hidden whitespace-nowrap py-1.5 text-xs text-muted-foreground min-[1800px]:table-cell' title={row.source_label}>{row.indexer ?? row.source_label}</TableCell>
      <TableCell className='whitespace-nowrap py-1.5 font-mono text-[0.68rem] tabular-nums text-muted-foreground max-md:hidden' title={new Date(row.found_at * 1000).toLocaleString()}>
        {timeAgo(row.found_at)}
      </TableCell>
      <TableCell className='sticky right-0 bg-background py-1.5'>
        <div className='flex items-center justify-end gap-1'>
          {row.status === 'queued' ? (
            <StatusTag variant='transfer'>Queued</StatusTag>
          ) : (
            <>
              {onDownload && anime && (
                <Button size='icon-sm' variant='secondary' onClick={() => onDownload(row)}
                  aria-label={(replace ? 'Replace with ' : 'Download ') + row.title}
                  title={replace ? 'Replace the episodes without German with this release' : 'Download it into the anime library'}>
                  {replace ? <Replace /> : <Download />}
                </Button>
              )}
              <Button size='icon-sm' variant='ghost' className='max-md:hidden' onClick={() => onLink(row)} aria-label={'Link ' + row.title + ' to an anime'} title={anime ? 'Wrong anime? Link it to another' : 'Link it to its anime'}>
                <Link2 />
              </Button>
              {anime && (
                <Button size='icon-sm' variant='ghost' className='max-md:hidden' onClick={() => onReject(row)} aria-label={row.title + ' is not ' + row.name}
                  title={`Not ${row.name}: neither are later releases of this name`}>
                  <Ban />
                </Button>
              )}
              <Button size='icon-sm' variant='ghost' onClick={() => onRemove(row)} aria-label={'Remove ' + row.title} title='Remove from the review'>
                <X />
              </Button>
            </>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

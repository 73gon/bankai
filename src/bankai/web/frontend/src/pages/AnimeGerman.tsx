import { memo, useMemo, useState, type MouseEvent } from 'react';
import { useKept } from '@/lib/kept';
import { Ban, Download, Link2, Radar, RefreshCw, Replace, Search, X } from '@/icons';
import { api, type MagnetAssignment, type MagnetMissingEpisode, type AnimeGermanRelease, type AnimeGermanReview as Review, type AnimeGermanTitle } from '@/lib/api';
import { Act, DecideBar, DecideEmpty, DecidePanel, DecideSplit, ReleaseChoice, ReleaseList, RowButton, Versus, rowActions, rowClass } from '@/components/decide';
import { SortHeader, nextSort, type SortDir, type SortState } from '@/components/sort-header';
import { formatLabel } from '@/lib/anilist';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { MagnetReplaceDialog } from '@/components/MagnetReplaceDialog';
import { StatusTag } from '@/components/status-tag';
import { ReleaseLine } from '@/components/release-line';
import { SwarmSeeds, seedFact } from '@/components/swarm-seeds';
import { formatSize } from '@/components/library/library-page';
import { usePolled } from '@/lib/polling';
import { useProgressive } from '@/lib/progressive';
import { rowId, useRowKeys, useStable } from '@/lib/row-keys';
import { inBatches, useRowPicks } from '@/lib/row-picks';
import { ago } from '@/lib/time';
import { useTitleArt } from '@/lib/title-art';
import { cn } from '@/lib/utils';
import { SelectionBar } from '@/components/selection-bar';
import { GermanBatchDialog, type BatchPlan, type BatchRelease } from '@/components/GermanBatchDialog';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, InputGroup, InputGroupAddon, InputGroupInput, Spinner,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem,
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
  const [show, setShow] = useKept<Show>('german.show', 'all');
  const [size, setSize] = useKept<Size>('german.size', 'all');
  const [query, setQuery] = useKept('german.query', '');
  const [sort, setSort] = useKept<SortState<SortKey>>('german.sort', { key: 'found', dir: 'desc' });
  const [looking, setLooking] = useState(false);
  // Releases whose swarm has no seed left (torrent/swarm.py): out of the list unless asked for.
  const [showDead, setShowDead] = useKept('german.showDead', false);
  // Releases being linked to another AniList entry, and the name searched first.
  const [linking, setLinking] = useState<{ ids: string[]; query: string } | null>(null);
  // Hidden at once on Download or Remove, before the server has answered.
  const [gone, setGone] = useState<Set<string>>(new Set());
  // A release being replaced: the Replace dialog shows what each of its files replaces, then queues it.
  // The ticked releases being checked in one dialog before they are queued.
  // The panel as a sheet, on a narrow window.
  const [sheet, setSheet] = useState(false);
  const art = useTitleArt();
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
        success: 'Files read',
      }).then((plan) => setReplacing({ release, ...plan }), () => undefined);
      return;
    }
    hide([release.id]);
    void inBackground(api.animeGermanDownload(release.id), {
      loading: 'Queuing ' + release.title + '…',
      success: (result) =>
        result.library === 'movies'
          ? 'Queued, into Films & Shows'
          : result.library === 'review'
          ? 'Queued; then it waits in Decide, Anime: a film, or part of a show?'
          : 'Queued',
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
      success: (result) => `${result.rejected} release${result.rejected === 1 ? '' : 's'} unmatched`,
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
        return `${queued} release${queued === 1 ? '' : 's'} queued${failed.length ? `, ${failed.length} refused` : ''}`;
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
        `${result.added} new release${result.added === 1 ? '' : 's'} of ${result.found} looked at`,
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
  const shownRows = useProgressive(rows, 26, 40);
  const picks = useRowPicks(useMemo(() => rows.map((row) => row.id), [rows]), [show, size, query]);
  const pickedRows = useMemo(() => rows.filter((row) => picks.picked.has(row.id)), [rows, picks.picked]);
  const takeable = pickedRows.filter((row) => row.anime && !row.anime.blacklisted && row.status !== 'queued');
  const toReplace = takeable.filter((row) => (row.replaces?.length ?? 0) > 0).length;
  const toggleSort = (key: SortKey) => setSort((current) => nextSort(current, key, FIRST_DIRECTION));

  const ids = useMemo(() => rows.map((row) => row.id), [rows]);
  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const free = (row: Row) => row.status !== 'queued';
  const canTake = (row: Row) => free(row) && row.anime !== null && !row.anime.blacklisted;
  const startLink = (row: Row) => setLinking({ ids: [row.id], query: row.anime ? row.name : saidName(row.title) });
  const withRow = (run: (row: Row) => void) => (id: string) => { const row = byId.get(id); if (row && free(row)) run(row); };
  const take = withRow((row) => { if (canTake(row)) download(row); });
  const keys = useRowKeys(ids, {
    enter: take,
    d: take,
    x: withRow((row) => remove([row.id])),
    m: withRow(startLink),
    n: withRow((row) => { if (row.anime) reject([row.id]); }),
    s: withRow((row) => checkSeeds([row.id])),
    ' ': (id) => picks.pick(id, !picks.picked.has(id)),
  }, [show, size, query, sort]);
  const shown = keys.focused ? byId.get(keys.focused) ?? null : null;
  const on = useStable<RowActs>({
    tick: (id, checked) => picks.tick(id, checked),
    click: (id, event) => {
      if ((event.target as HTMLElement).closest('a, button, input, [role="checkbox"]')) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey) picks.rowClick(id, event);
      else { keys.focus(id); setSheet(true); }
    },
    press: picks.rowMouseDown,
    download,
    remove: (row) => remove([row.id]),
  });

  return (
    <div className='flex flex-col'>
      <DecideBar>
        <ToggleGroup aria-label='What the library has' className='no-bar max-w-full overflow-x-auto' value={[show]} onValueChange={(values) => values[0] && setShow(values[0] as Show)}>
          {([['all', 'All'], ['missing', 'Not in library'], ['no_german', 'Without German'], ['queued', 'Queued']] as const).map(([value, label]) => (
            <ToggleGroupItem key={value} value={value}>{label} <span className='font-mono text-[11.5px] text-muted-foreground'>{counts[value]}</span></ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ToggleGroup aria-label='Batches or episodes' value={[size]} onValueChange={(values) => values[0] && setSize(values[0] as Size)}>
          <ToggleGroupItem value='all'>Both</ToggleGroupItem>
          <ToggleGroupItem value='batch'>Batches</ToggleGroupItem>
          <ToggleGroupItem value='single'>Episodes</ToggleGroupItem>
        </ToggleGroup>
        <InputGroup className='w-52 max-sm:w-auto max-sm:min-w-32 max-sm:flex-1'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Anime or release' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Filter releases' />
        </InputGroup>
        <div className='ml-auto flex items-center gap-1'>
          {deadCount > 0 && (
            <Button size='sm' variant={showDead ? 'secondary' : 'ghost'} aria-pressed={showDead} onClick={() => setShowDead((now) => !now)}
              title='Releases no seed answered for in several checks'>
              Dead <span className='font-mono text-[12px] text-muted-foreground'>{deadCount}</span>
            </Button>
          )}
          <Button size='icon-sm' variant='ghost' onClick={() => void lookNow()} disabled={looking} aria-label='Look for releases now' title='Look for releases now'>
            <RefreshCw className={looking ? 'animate-spin' : ''} />
          </Button>
        </div>
      </DecideBar>

      {review === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : rows.length === 0 ? (
        <DecideEmpty>{query ? 'Nothing matches' : show === 'queued' ? 'Nothing queued' : 'All decided'}</DecideEmpty>
      ) : (
        <DecideSplit
          open={sheet}
          onClose={() => setSheet(false)}
          list={(
            <Table variant='plain' size='sm' containerProps={{ className: 'overflow-visible' }}>
              <TableHeader className='bg-card xl:sticky xl:top-12 xl:z-10'>
                <TableRow>
                  <TableHead className='w-10 pr-1.5'>
                    <QueueTick
                      label='Select every release shown'
                      checked={pickedRows.length > 0 && pickedRows.length === rows.length}
                      indeterminate={pickedRows.length > 0 && pickedRows.length < rows.length}
                      onChange={picks.all}
                    />
                  </TableHead>
                  <TableHead className='w-8 px-1'><span className='sr-only'>Cover</span></TableHead>
                  <SortHeader label='Anime' column='name' sort={sort} onSort={toggleSort} />
                  <SortHeader label='Release' column='release' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Res' column='resolution' sort={sort} onSort={toggleSort} className='max-md:hidden' />
                  <SortHeader label='Size' column='size' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <SortHeader label='Seeds' column='seeders' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <SortHeader label='Peers' column='leechers' sort={sort} onSort={toggleSort} align='right' className='hidden min-[1900px]:table-cell' />
                  <SortHeader label='Source' column='source' sort={sort} onSort={toggleSort} className='hidden min-[1900px]:table-cell' />
                  <SortHeader label='Found' column='found' sort={sort} onSort={toggleSort} align='right' className='max-md:hidden' />
                  <TableHead className='w-16'><span className='sr-only'>Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shownRows.map((row) => (
                  <ReleaseRow key={row.id} row={row} picked={picks.picked.has(row.id)} focused={keys.focused === row.id} on={on} />
                ))}
              </TableBody>
            </Table>
          )}
          panel={shown && (
            <AnimePanel
              row={shown}
              backdrop={shown.anime ? art.anilist(shown.anime.anilist_id)?.backdrop : null}
              // Its other releases; one the filter leaves out is not to be chosen here.
              releases={shown.anime ? rows.filter((row) => row.anime?.anilist_id === shown.anime!.anilist_id) : [shown]}
              onChoose={(id) => { keys.focus(id); document.getElementById(rowId(id))?.scrollIntoView({ block: 'nearest' }); }}
              onDownload={canTake(shown) ? () => download(shown) : undefined}
              onRemove={() => remove([shown.id])}
              onReject={() => reject([shown.id])}
              onLink={() => startLink(shown)}
              onSeeds={() => checkSeeds([shown.id])}
            />
          )}
        />
      )}

      <SelectionBar count={pickedRows.length} noun='release' onClear={picks.clear}>
        <Button size='sm' disabled={takeable.length === 0} onClick={() => takeMany(pickedRows)}>
          {toReplace === takeable.length && toReplace > 0 ? <Replace data-icon='inline-start' /> : <Download data-icon='inline-start' />}
          {toReplace === 0 ? `Download ${takeable.length}` : toReplace === takeable.length ? `Replace ${toReplace}` : `Download ${takeable.length - toReplace}, replace ${toReplace}`}
        </Button>
        <Button size='sm' variant='secondary' onClick={() => {
          const first = pickedRows[0];
          setLinking({ ids: pickedRows.map((row) => row.id), query: first.anime ? first.name : saidName(first.title) });
        }}>
          <Link2 data-icon='inline-start' /> Link
        </Button>
        <Button size='sm' variant='secondary' disabled={!pickedRows.some((row) => row.anime)}
          onClick={() => { reject(pickedRows.filter((row) => row.anime).map((row) => row.id)); picks.clear(); }}
          title='Nor are later releases of their names'>
          <Ban data-icon='inline-start' /> Not this anime
        </Button>
        <Button size='sm' variant='secondary' onClick={() => checkSeeds(pickedRows.map((row) => row.id))} title='Ask their peers now'>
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
        title='Which anime is it?'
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

/** What the library has of an anime, short. */
function libraryState(title: AnimeGermanTitle): string {
  if (title.state === 'missing') return 'not in library';
  return `${title.owned}${title.episodes ? `/${title.episodes}` : ''}, ${title.owned_german ? `${title.owned_german} German` : 'no German'}`;
}

/** "E5", "E1–12", "S1–4, E1–48": the episodes a release holds. */
function span(release: AnimeGermanRelease): string | null {
  if (release.episodes) {
    const [first, last] = release.episodes;
    const episodes = first === last ? `E${first}` : `E${first}–${last}`;
    // A pack of several seasons (Overlord S01–S04): its seasons first.
    return release.seasons ? `S${release.seasons[0]}–${release.seasons[1]}, ${episodes}` : episodes;
  }
  return release.episode != null ? `E${release.episode}` : null;
}

/** The title a release's name starts with: "Gintama.the.Movie.2026.1080p.NF…" -> "Gintama the Movie", to search AniList for. */
function saidName(title: string): string {
  const bare = title.replace(/^(?:\s*\[[^\]]*\])+/, '').replace(/[._]/g, ' ').trim();
  const cut = bare.search(/[([|/]|\bS\d{1,2}(?:E\d|\b)|\bSeason \d|\b(?:19|20)\d\d\b|\b\d{3,4}p\b|\b(?:MULTi|BDRip|BluRay|WEB(?:-DL|Rip)?|DVD|GERMAN)\b|\s-\s\d/i);
  return (cut > 2 ? bare.slice(0, cut) : bare).trim() || title;
}

const UNSURE = 'Only a language tag in its name says German: it may be the subtitles alone';

/** What taking it does to the library: the episodes it replaces, and adds where some are there. */
function EffectTags({ release, owned, plain = false }: { release: AnimeGermanRelease; owned: boolean; /** In a list: no tooltips. */ plain?: boolean }) {
  const replaces = release.replaces?.length ?? 0;
  const adds = release.adds?.length ?? 0;
  return (
    <>
      {release.german_by === 'unsure' && <StatusTag variant='warning' title={plain ? undefined : UNSURE}>Unsure</StatusTag>}
      {release.failed && release.status !== 'queued' && <StatusTag variant='destructive' title={plain ? undefined : release.failed}>Failed</StatusTag>}
      {replaces > 0 && <StatusTag variant='success' title={plain ? undefined : `Replaces ${replaces} without German`}>Replaces {replaces}</StatusTag>}
      {owned && adds > 0 && <StatusTag variant='info' title={plain ? undefined : `${adds} the library lacks`}>+{adds}</StatusTag>}
    </>
  );
}

const GERMAN_BY = { listed: 'German listed', name: 'German in the name', description: 'German in the description', unsure: 'German unsure' } as const;

/** The anime in focus: what the library has, what this release brings, its other releases. */
function AnimePanel({ row, backdrop, releases, onChoose, onDownload, onRemove, onReject, onLink, onSeeds }: {
  row: Row;
  backdrop?: string | null;
  releases: Row[];
  onChoose: (id: string) => void;
  onDownload?: () => void;
  onRemove: () => void;
  onReject: () => void;
  onLink: () => void;
  onSeeds: () => void;
}) {
  const { anime } = row;
  const replaces = row.replaces?.length ?? 0;
  const already = row.german_already?.length ?? 0;
  return (
    <DecidePanel
      backdrop={backdrop}
      poster={anime?.cover}
      title={anime ? row.name : 'Unmatched'}
      href={anime && `https://anilist.co/anime/${anime.anilist_id}`}
      facts={anime && (
        <>
          {anime.year && <span>{anime.year}</span>}
          <span>{formatLabel(anime.format)}</span>
          {anime.episodes ? <span>{anime.episodes} episode{anime.episodes === 1 ? '' : 's'}</span> : null}
          {anime.blacklisted && <StatusTag variant='destructive' title='Its downloads are refused until it is off the blacklist'>Blacklisted</StatusTag>}
        </>
      )}
      sub={anime?.romaji !== row.name ? anime?.romaji : null}
      actions={row.status === 'queued' ? <StatusTag variant='transfer'>Queued</StatusTag> : (
        <>
          {onDownload && (
            <Act variant='primary' hint='⏎' onClick={onDownload}>
              {replaces ? <Replace data-icon='inline-start' /> : <Download data-icon='inline-start' />} {replaces ? `Replace ${replaces}` : 'Download'}
            </Act>
          )}
          <Act variant={anime ? 'secondary' : 'primary'} hint='M' onClick={onLink}><Link2 data-icon='inline-start' /> {anime ? 'Relink' : 'Link'}</Act>
          <Act hint='X' onClick={onRemove}><X data-icon='inline-start' /> Remove</Act>
          {anime && <Act variant='ghost' hint='N' onClick={onReject} title='Nor are later releases of this name'><Ban data-icon='inline-start' /> Not this</Act>}
          <Act variant='ghost' hint='S' onClick={onSeeds} title='Ask its peers now'><Radar data-icon='inline-start' /> Seeds</Act>
        </>
      )}
    >
      {row.failed && row.status !== 'queued' && <p className='text-[13px] text-destructive'>Download failed: {row.failed}</p>}
      {anime && (anime.state === 'missing' ? <p className='text-[13px] text-muted-foreground'>Not in the library</p> : (
        <Versus
          rows={[
            ['Episodes', `${anime.owned}${anime.episodes ? ` of ${anime.episodes}` : ''}`, span(row)],
            ['German', anime.owned_german ? `${anime.owned_german}` : 'none', replaces || row.adds?.length ? `+${replaces + (row.adds?.length ?? 0)}` : null],
            ['Replaces', null, replaces ? `${replaces} without German` : null],
            ['Adds', null, row.adds?.length ? `${row.adds.length} not there` : null],
            ['Left out', null, already ? `${already} German already` : null],
            ['Unread', anime.owned_unread > 0 ? String(anime.owned_unread) : null, null],
          ]}
        />
      ))}
      <ReleaseList count={releases.length}>
        {releases.map((release) => (
          <ReleaseChoice
            key={release.id}
            title={release.title}
            url={release.info_url}
            chosen={release.id === row.id}
            onChoose={() => onChoose(release.id)}
            facts={(
              <>
                {span(release) && <span className='text-foreground-soft'>{span(release)}</span>}
                <span className='text-foreground-soft'>{release.resolution ?? '–'}</span>
                <span className='text-foreground-soft'>{formatSize(release.size_bytes)}</span>
                <SwarmSeeds swarm={release.swarm} seeders={release.seeders} />
                <span>{ago(release.found_at)}</span>
                <span>{release.indexer ?? release.source_label}</span>
                {release.german_by && <span>{GERMAN_BY[release.german_by]}</span>}
                {release.source === 'animez' && <span>seeds after</span>}
              </>
            )}
            tags={<EffectTags release={release} owned={(anime?.owned ?? 0) > 0} />}
          />
        ))}
      </ReleaseList>
    </DecidePanel>
  );
}

interface RowActs {
  tick: (id: string, on: boolean) => void;
  click: (id: string, event: MouseEvent) => void;
  press: (event: MouseEvent) => void;
  download: (release: AnimeGermanRelease) => void;
  remove: (row: Row) => void;
}

/** One release, one line. Memoised: moving the focus draws two rows, not every one. */
const ReleaseRow = memo(function ReleaseRow({ row, picked, focused, on }: { row: Row; picked: boolean; focused: boolean; on: RowActs }) {
  const { anime } = row;
  const replace = (row.replaces?.length ?? 0) > 0;
  const cell = 'max-md:hidden font-mono text-[12.5px]';
  return (
    <TableRow id={rowId(row.id)} className={rowClass} data-selected={picked ? '' : undefined} data-focused={focused ? '' : undefined}
      onClick={(event) => on.click(row.id, event)} onMouseDown={on.press}>
      <TableCell className='w-10 pr-1.5'>
        <QueueTick label={'Select ' + row.title} checked={picked} onChange={(checked) => on.tick(row.id, checked)} />
      </TableCell>
      <TableCell className='w-8 px-1'>
        <AnimePoster url={anime?.cover ?? null} title={row.name} className='w-6 rounded-[4px] max-md:w-9' />
      </TableCell>
      <TableCell className='w-1/2 max-w-0 max-md:w-full'>
        <div className='flex min-w-0 items-center gap-2'>
          {anime ? (
            <>
              <span className='min-w-16 truncate text-[13.5px] font-semibold' title={row.name}>{row.name}</span>
              {anime.year && <span className='shrink-0 font-mono text-[12.5px] text-muted-foreground'>{anime.year}</span>}
              {anime.blacklisted && <StatusTag variant='destructive'>Blacklisted</StatusTag>}
              {/* Gives way before the name does. */}
              <span className='min-w-0 shrink-[9999] truncate font-mono text-[12.5px] text-muted-foreground max-md:hidden'>{libraryState(anime)}</span>
            </>
          ) : <StatusTag variant='warning' title='No AniList entry answered for its name'>Unmatched</StatusTag>}
        </div>
        <ReleaseLine title={row.title} facts={[span(row), row.resolution, formatSize(row.size_bytes), seedFact(row.swarm, row.seeders ?? 0), ago(row.found_at)]} />
        <div className='mt-1 flex flex-wrap gap-1 empty:hidden md:hidden'><EffectTags plain release={row} owned={(anime?.owned ?? 0) > 0} /></div>
      </TableCell>
      <TableCell className={cn(cell, 'w-1/2 max-w-0')}>
        <span className='flex min-w-0 items-center gap-2'>
          {span(row) && <span className='shrink-0 font-semibold text-foreground-soft'>{span(row)}</span>}
          <span className='min-w-0 truncate text-muted-foreground' title={row.title}>{row.title}</span>
          <span className='ml-auto flex shrink-0 gap-1 pl-1 empty:hidden'><EffectTags plain release={row} owned={(anime?.owned ?? 0) > 0} /></span>
        </span>
      </TableCell>
      <TableCell className={cell}>{row.resolution ?? '–'}</TableCell>
      <TableCell numeric className={cn(cell, 'whitespace-nowrap')}>{formatSize(row.size_bytes)}</TableCell>
      <TableCell numeric className={cell}><SwarmSeeds swarm={row.swarm} seeders={row.seeders} /></TableCell>
      <TableCell numeric className='hidden font-mono text-[12.5px] min-[1900px]:table-cell'>{row.leechers}</TableCell>
      <TableCell className='hidden whitespace-nowrap font-mono text-[12.5px] text-muted-foreground min-[1900px]:table-cell' title={row.source_label}>{row.indexer ?? row.source_label}</TableCell>
      <TableCell numeric className={cn(cell, 'text-muted-foreground')} title={new Date(row.found_at * 1000).toLocaleString()}>{ago(row.found_at)}</TableCell>
      <TableCell className='w-16'>
        {row.status === 'queued' ? <StatusTag variant='transfer'>Queued</StatusTag> : (
          <div className={rowActions}>
            {anime && !anime.blacklisted && (
              <RowButton onClick={() => on.download(row)} label={(replace ? 'Replace with ' : 'Download ') + row.title} title={replace ? 'Replace the episodes without German' : 'Download'}>
                {replace ? <Replace /> : <Download />}
              </RowButton>
            )}
            <RowButton onClick={() => on.remove(row)} label={'Remove ' + row.title} title='Remove'><X /></RowButton>
          </div>
        )}
      </TableCell>
    </TableRow>
  );
});

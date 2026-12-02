import { useEffect, useMemo, useState } from 'react';
import { AudioLines, Download, ExternalLink, Link2, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { api, type MagnetMissingEpisode, type AnimeGermanRelease, type AnimeGermanReview as Review, type AnimeGermanTitle } from '@/lib/api';
import { inBackground, toast } from '@/lib/toast';
import { AnimePoster } from '@/components/AnimePoster';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { MagnetReplaceDialog } from '@/components/MagnetReplaceDialog';
import { StatusTag } from '@/components/status-tag';
import { formatSize } from '@/components/library/library-page';
import { useProgressive } from '@/lib/progressive';
import { Button, Card, Empty, EmptyDescription, EmptyMedia, EmptyTitle, Spinner, Tabs, TabsList, TabsTab } from '@zonsh/ui';

type Show = 'all' | 'missing' | 'no_german';
// Releases of all kinds, batches (a season's pack, a range) alone, or single episodes alone.
type Size = 'all' | 'batch' | 'single';

const GERMAN_BY: Record<string, string> = {
  listed: 'the source lists German audio',
  name: 'its name says German audio',
  description: 'its description says German audio',
};

/**
 * German-dubbed anime the library lacks (web/anime_german.py), found on nekobt, AnimeZ, the indexers and
 * nyaa every half hour, waiting for a word: an anime not in the library, or one whose episodes have no
 * German audio. Download takes a release -- a Replace of the episodes without German, else a plain
 * download -- and Remove offers it no more. Releases no AniList entry answered for wait under Unmatched.
 */
export default function AnimeGerman() {
  const [review, setReview] = useState<Review | null>(null);
  const [show, setShow] = useState<Show>('all');
  const [size, setSize] = useState<Size>('all');
  const [looking, setLooking] = useState(false);
  // Releases being linked to another AniList entry, and the name searched first.
  const [linking, setLinking] = useState<{ ids: string[]; query: string } | null>(null);
  // Hidden at once on Download or Remove, before the server has answered.
  const [gone, setGone] = useState<Set<string>>(new Set());
  // A release being replaced: the Replace dialog shows what each of its files replaces, then queues it.
  const [replacing, setReplacing] = useState<{ release: AnimeGermanRelease; magnet: string; paths: string[]; missing: MagnetMissingEpisode[] } | null>(null);

  async function load() {
    try {
      setReview(await api.animeGerman());
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, []);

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

  const titles = useMemo(
    () => (review?.titles ?? [])
      .filter((title) => show === 'all' || title.state === show)
      .map((title) => ({
        ...title,
        releases: title.releases.filter((release) => !gone.has(release.id)
          && (size === 'all' || (size === 'batch') === Boolean(release.batch))),
      }))
      .filter((title) => title.releases.length > 0),
    [review, show, size, gone],
  );
  const unmatched = useMemo(() => (review?.unmatched ?? []).filter((release) => !gone.has(release.id)), [review, gone]);
  const counts = useMemo(() => {
    const all = review?.titles ?? [];
    return { all: all.length, missing: all.filter((t) => t.state === 'missing').length, no_german: all.filter((t) => t.state === 'no_german').length };
  }, [review]);
  // 165 cards rendered at once took a second before anything showed: the first at once, the rest just after.
  const shownTitles = useProgressive(titles);

  return (
    <div className='flex flex-col gap-6'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div className='flex max-w-3xl flex-col gap-1'>
          <h1 className='font-heading text-3xl font-light'>German dubs</h1>
          <p className='text-sm text-muted-foreground'>
            Anime released with German audio that the library does not have in German, found on nekobt, AnimeZ, the indexers
            and nyaa every half hour — by the audio the source lists, the release&apos;s name, or its description. Nothing is
            downloaded until you say so: an anime you have without German is replaced episode by episode, one you do not have
            is downloaded into the library.
          </p>
        </div>
        <div className='flex flex-wrap items-center gap-2'>
          <Tabs value={show} onValueChange={(value) => setShow(value as Show)}>
            <TabsList>
              <TabsTab value='all'>All <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.all}</span></TabsTab>
              <TabsTab value='missing'>Not in library <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.missing}</span></TabsTab>
              <TabsTab value='no_german'>Without German <span className='font-mono text-xs tabular-nums text-muted-foreground'>{counts.no_german}</span></TabsTab>
            </TabsList>
          </Tabs>
          <Tabs value={size} onValueChange={(value) => setSize(value as Size)}>
            <TabsList>
              <TabsTab value='all'>Any size</TabsTab>
              <TabsTab value='batch'>Batches</TabsTab>
              <TabsTab value='single'>Single episodes</TabsTab>
            </TabsList>
          </Tabs>
          <Button variant='secondary' onClick={() => void lookNow()} disabled={looking}>
            <RefreshCw data-icon='inline-start' className={looking ? 'animate-spin' : ''} /> {looking ? 'Looking…' : 'Look now'}
          </Button>
        </div>
      </div>

      {review === null ? (
        <div className='flex min-h-40 items-center justify-center'><Spinner /></div>
      ) : titles.length === 0 && unmatched.length === 0 ? (
        <Empty>
          <EmptyMedia><ShieldCheck /></EmptyMedia>
          <EmptyTitle>Nothing to review</EmptyTitle>
          <EmptyDescription>German-dubbed anime the library lacks turns up here; the next look is within half an hour.</EmptyDescription>
        </Empty>
      ) : (
        <>
          <div className='flex flex-col gap-3'>
            {shownTitles.map((title) => (
              <TitleCard
                key={title.anilist_id}
                title={title}
                onDownload={download}
                onRemove={remove}
                onRelink={(ids, query) => setLinking({ ids, query })}
              />
            ))}
          </div>

          {unmatched.length > 0 && (
            <section className='flex flex-col gap-3'>
              <div className='flex flex-col gap-0.5'>
                <h2 className='eyebrow'>Unmatched</h2>
                <p className='text-sm text-muted-foreground'>No AniList entry answered for these names. Link one to its anime, or remove it.</p>
              </div>
              <Card className='p-4'>
                <ul className='flex flex-col divide-y divide-border/60'>
                  {unmatched.map((release) => (
                    <ReleaseRow
                      key={release.id}
                      release={release}
                      onLink={(r) => setLinking({ ids: [r.id], query: r.title })}
                      onRemove={(r) => remove([r.id])}
                    />
                  ))}
                </ul>
              </Card>
            </section>
          )}
        </>
      )}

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
            const result = await api.animeReplaceMagnet(target.paths, magnet, force, target.missing, assignments);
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

/** What the library has of an anime: nothing, some or all of it without German. */
function LibraryState({ title }: { title: AnimeGermanTitle }) {
  if (title.state === 'missing') return <StatusTag variant='muted'>Not in library</StatusTag>;
  const of = title.episodes ? `/${title.episodes}` : '';
  return (
    <>
      <StatusTag variant='outline'>{title.owned}{of} in library</StatusTag>
      <StatusTag variant={title.owned_german ? 'warning' : 'muted'} title='Episodes in the library with a German audio track'>
        {title.owned_german ? `${title.owned_german} with German` : 'none with German'}
      </StatusTag>
      {title.owned_unread > 0 && <StatusTag variant='muted' title='Their tracks are not read yet (Tracks page)'>{title.owned_unread} not read yet</StatusTag>}
    </>
  );
}

// A title's releases shown before "Show N more".
const FIRST_RELEASES = 4;

function TitleCard({
  title,
  onDownload,
  onRemove,
  onRelink,
}: {
  title: AnimeGermanTitle;
  onDownload: (release: AnimeGermanRelease) => void;
  onRemove: (ids: string[]) => void;
  onRelink: (ids: string[], query: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? title.releases : title.releases.slice(0, FIRST_RELEASES);
  const more = title.releases.length - shown.length;
  const name = title.name ?? title.romaji ?? `AniList ${title.anilist_id}`;
  return (
    <Card className='offscreen-skip flex-row gap-4 p-4'>
      <AnimePoster url={title.cover} title={name} className='w-20 shrink-0 self-start' />
      <div className='flex min-w-0 flex-1 flex-col gap-3'>
        <div className='flex flex-wrap items-start justify-between gap-2'>
          <div className='flex min-w-0 flex-col gap-1'>
            <div className='flex flex-wrap items-baseline gap-2'>
              <span className='font-heading text-lg font-light'>{name}</span>
              {title.year && <span className='font-mono text-xs tabular-nums text-muted-foreground'>{title.year}</span>}
              {title.format && <StatusTag variant='outline'>{title.format.replace('_', ' ')}</StatusTag>}
              {title.blacklisted && (
                <StatusTag variant='destructive' title='Blacklisted: its downloads are refused until it is taken off the blacklist (Anime → Blacklist)'>
                  Blacklisted
                </StatusTag>
              )}
            </div>
            {title.romaji && title.romaji !== name && <span className='text-xs text-muted-foreground'>{title.romaji}</span>}
            <div className='flex flex-wrap items-center gap-1.5'><LibraryState title={title} /></div>
          </div>
          <div className='flex items-center gap-1'>
            <Button size='sm' variant='ghost' render={<a href={`https://anilist.co/anime/${title.anilist_id}`} target='_blank' rel='noreferrer' />} nativeButton={false}>
              <ExternalLink data-icon='inline-start' /> AniList
            </Button>
            <Button size='sm' variant='ghost' onClick={() => onRelink(title.releases.map((r) => r.id), name)}>
              <Link2 data-icon='inline-start' /> Wrong anime?
            </Button>
            {title.releases.length > 1 && (
              <Button size='sm' variant='ghost' onClick={() => onRemove(title.releases.filter((r) => r.status === 'review').map((r) => r.id))}>
                <Trash2 data-icon='inline-start' /> Remove all
              </Button>
            )}
          </div>
        </div>
        <div className='flex flex-col'>
          <ul className='flex flex-col divide-y divide-border/60'>
            {shown.map((release) => (
              <ReleaseRow
                key={release.id}
                release={release}
                owned={title.owned > 0}
                // A blacklisted anime's downloads are refused: shown, tagged, not offered.
                onDownload={title.blacklisted ? undefined : onDownload}
                onRemove={(r) => onRemove([r.id])}
                onRelink={(r) => onRelink([r.id], name)}
              />
            ))}
          </ul>
          {title.releases.length > FIRST_RELEASES && (
            <Button size='sm' variant='ghost' className='self-start' onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show ${more} more`}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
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

/** One release: its name (linked to its page), what it is, how German was told, and what can be done. */
function ReleaseRow({
  release,
  owned = false,
  onDownload,
  onRemove,
  onLink,
  onRelink,
}: {
  release: AnimeGermanRelease;
  owned?: boolean;
  onDownload?: (release: AnimeGermanRelease) => void;
  onRemove: (release: AnimeGermanRelease) => void;
  /** For an unmatched release: link it to its anime. */
  onLink?: (release: AnimeGermanRelease) => void;
  /** For a matched release: link it to another anime, when the match is wrong. */
  onRelink?: (release: AnimeGermanRelease) => void;
}) {
  const queued = release.status === 'queued';
  const what = effect(release, owned);
  return (
    <li className='flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 first:pt-0 last:pb-0'>
      <div className='flex min-w-0 flex-1 basis-80 flex-col gap-1'>
        {release.info_url ? (
          <a href={release.info_url} target='_blank' rel='noreferrer' className='break-all font-mono text-xs text-foreground hover:underline' title='Open the release on its site'>
            {release.title} <ExternalLink className='inline size-3 text-muted-foreground' />
          </a>
        ) : (
          <span className='break-all font-mono text-xs text-foreground'>{release.title}</span>
        )}
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground'>
          <StatusTag variant='muted'>{release.source_label}{release.indexer ? ` · ${release.indexer}` : ''}</StatusTag>
          {release.german_by && (
            <span className='inline-flex items-center gap-1' title={GERMAN_BY[release.german_by]}>
              <AudioLines className='size-3' /> German {release.german_by === 'listed' ? 'listed' : `in the ${release.german_by}`}
            </span>
          )}
          {release.resolution && <StatusTag variant='muted'>{release.resolution}</StatusTag>}
          {span(release) && <span>{span(release)}</span>}
          <span className='font-mono tabular-nums'>{formatSize(release.size_bytes)}</span>
          <span className='font-mono tabular-nums'>{release.seeders} seeders</span>
          {release.source === 'animez' && <span title='A private tracker: the download seeds until its hit-and-run rule is met'>seeds after</span>}
          {what && <span className='text-foreground'>{what}</span>}
        </div>
        {release.failed && !queued && (
          <p className='text-xs text-destructive' title='The download of this release failed; it is offered again'>
            Download failed: {release.failed}
          </p>
        )}
      </div>
      <div className='flex shrink-0 items-center gap-1.5'>
        {queued ? (
          <StatusTag variant='transfer'>Queued</StatusTag>
        ) : (
          <>
            {onLink && (
              <Button size='sm' variant='secondary' onClick={() => onLink(release)}>
                <Link2 data-icon='inline-start' /> Link
              </Button>
            )}
            {onDownload && (
              <Button
                size='sm'
                variant='secondary'
                onClick={() => onDownload(release)}
                title={(release.replaces?.length ?? 0) > 0 ? 'Replace the episodes without German with this release' : 'Download it into the anime library'}
              >
                <Download data-icon='inline-start' /> {(release.replaces?.length ?? 0) > 0 ? 'Replace' : 'Download'}
              </Button>
            )}
            {onRelink && (
              <Button size='icon-sm' variant='ghost' onClick={() => onRelink(release)} aria-label={'Link ' + release.title + ' to another anime'} title='Wrong anime? Link it to another'>
                <Link2 />
              </Button>
            )}
            <Button size='icon-sm' variant='ghost' onClick={() => onRemove(release)} aria-label={'Remove ' + release.title} title='Remove it from the review'>
              <X />
            </Button>
          </>
        )}
      </div>
    </li>
  );
}

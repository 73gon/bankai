import { useEffect, useMemo, useState } from 'react';
import { Download, Replace } from 'lucide-react';
import { api, type AnimeGermanRelease, type MagnetAssignment, type MagnetMissingEpisode } from '@/lib/api';
import { BulkPlace } from '@/components/MagnetReplaceDialog';
import { loadCatalog } from '@/lib/match-catalog';
import { TickRange, useTickAll } from '@/lib/tick-range';
import { Checkbox } from '@zonsh/ui';
import { ReleaseMatching, type Matching, type PlaceCommand } from '@/components/release-matching';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Spinner,
} from '@zonsh/ui';

export type BatchRelease = AnimeGermanRelease & { name: string; anime?: { anilist_id: number } | null };
export type BatchPlan = { magnet: string; paths: string[]; missing: MagnetMissingEpisode[] };
type Planned = { state: 'asking' } | { state: 'ready'; plan: BatchPlan } | { state: 'failed'; error: string };

const isReplace = (release: BatchRelease) => (release.replaces?.length ?? 0) > 0;

/** Where a release sorts in its show: by the season and episode its title names ("[VARYG] ... S02E06" and
 * "Hells Paradise S02E01" sorted as text put E06 before E01), a batch before its single episodes. */
function episodeOrder(title: string): number {
  const marked = /S(\d{1,2})E(\d{1,4})/i.exec(title);
  if (marked) return Number(marked[1]) * 10000 + Number(marked[2]);
  const season = /\bS(\d{1,2})\b/i.exec(title);
  if (season) return Number(season[1]) * 10000;
  const numbered = /\s-\s(\d{1,4})(?:v\d)?\b/.exec(title);
  return numbered ? Number(numbered[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Every ticked German dub at once, checked before it goes: a Replace shows its matching (ReleaseMatching, the
 * one every Replace and upgrade shows), editable; a download the episode each of its files becomes. One
 * button queues the ticked ones. A release can go once its matching takes a file and no episode twice --
 * automatic or set by hand (BLEACH's S01E42 is the library's S04E02: matched by hand, it stayed greyed out
 * while the automatic match counted nothing, Dec 2026).
 */
export function GermanBatchDialog({ releases, doubled, onClose, onQueue }: {
  releases: BatchRelease[] | null;
  /** Releases left out: the same episodes as another ticked one. */
  doubled: number;
  onClose: () => void;
  onQueue: (chosen: { release: BatchRelease; plan?: BatchPlan; assignments?: MagnetAssignment[] }[]) => void;
}) {
  const [plans, setPlans] = useState<Record<string, Planned>>({});
  const [matchings, setMatchings] = useState<Record<string, Matching>>({});
  // A show's header set the anime or season of all its releases: each release applies it to its files.
  const [commands, setCommands] = useState<Record<string, PlaceCommand>>({});

  useEffect(() => {
    if (!releases) return;
    let alive = true;
    setPlans(Object.fromEntries(releases.map((release) => [release.id, { state: 'asking' } as Planned])));
    setMatchings({});
    setCommands({});
    releases.forEach((release) => {
      api.animeGermanPlan(release.id)
        .then((plan): Planned => ({ state: 'ready', plan }), (error: any): Planned => ({ state: 'failed', error: String(error?.message ?? error) }))
        .then((planned) => { if (alive) setPlans((current) => ({ ...current, [release.id]: planned })); });
    });
    return () => { alive = false; };
  }, [releases]);

  // By show, then episode: "S01E42" before "S01E49".
  const list = useMemo(() => [...(releases ?? [])].sort((a, b) => a.name.localeCompare(b.name)
    || episodeOrder(a.title) - episodeOrder(b.title)
    || a.title.localeCompare(b.title, undefined, { numeric: true })), [releases]);
  // One block per show: its name once, then a line per episode.
  const groups = useMemo(() => {
    const out: { name: string; releases: BatchRelease[] }[] = [];
    for (const release of list) {
      const last = out[out.length - 1];
      if (last?.name === release.name) last.releases.push(release);
      else out.push({ name: release.name, releases: [release] });
    }
    return out;
  }, [list]);
  // A Replace goes as its table says; a download as bankai downloads it, unless its matching was changed.
  const ok = (release: BatchRelease) => {
    const matching = matchings[release.id];
    if (matching?.state !== 'ready') return false;
    return isReplace(release) || matching.changed ? matching.valid : true;
  };
  const settled = (release: BatchRelease) => {
    const planned = plans[release.id];
    if (!planned || planned.state === 'asking') return false;
    if (planned.state === 'failed') return true;
    return ['ready', 'failed'].includes(matchings[release.id]?.state ?? '');
  };
  const waiting = list.filter((release) => !settled(release)).length;
  const picked = list.filter(ok);

  const place = (group: { name: string }, entry: number) => {
    void loadCatalog(entry).then(() => setCommands((current) => ({
      ...current, [group.name]: { seq: (current[group.name]?.seq ?? 0) + 1, entry },
    }))).catch(() => undefined);
  };

  return (
    <Dialog open={releases !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='xl' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>Queue {list.length} German dub{list.length === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            {waiting > 0 ? `Reading ${waiting} torrent${waiting === 1 ? '' : 's'}' files…` : 'Each torrent file and the AniList entry and episode it becomes. Untick what should not go (Shift-click for a run); a show\'s bar changes all of its releases.'}
            {doubled > 0 && ` ${doubled} left out: the same episodes as another ticked release.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='min-h-0 overflow-y-auto'>
          <TickRange className='flex flex-col gap-3'>
            {groups.map((group) => {
              const states = group.releases.map((release) => matchings[release.id]).filter((one): one is Matching => one?.state === 'ready');
              const entries = new Set(states.map((one) => one.entry));
              const taken = states.reduce((sum, one) => sum + one.assignments.length, 0);
              return (
                <section key={group.name} data-group={group.name}>
                  <div className='mb-1 flex flex-wrap items-center justify-between gap-2'>
                    <h3 className='flex items-center gap-2 text-sm font-medium text-foreground'>
                      <GroupTick name={group.name} some={taken > 0} />
                      {group.name}
                      <span className='text-xs font-normal text-muted-foreground'>
                        {group.releases.length} release{group.releases.length === 1 ? '' : 's'}
                      </span>
                    </h3>
                    {states.length > 0 && (
                      <BulkPlace
                        label={group.releases.length > 1 ? 'All of them' : 'All files'}
                        entry={entries.size === 1 ? [...entries][0] : undefined}
                        onEntry={(aid) => place(group, aid)}
                      />
                    )}
                  </div>
                  <div className='rounded-item border border-border/60 py-0.5'>
                    {group.releases.map((release) => {
                      const planned = plans[release.id] ?? { state: 'asking' };
                      const note = 'px-2 py-1 text-xs';
                      const fresh = !isReplace(release);
                      // A batch of several files names its release above them; one file names itself.
                      const heading = (
                        <div className='truncate px-2 pt-1.5 text-[0.7rem] text-muted-foreground' title={release.title}>
                          {release.title}{fresh && <span className='text-info'> · new</span>}
                        </div>
                      );
                      if (planned.state === 'asking') {
                        return <p key={release.id} className={'flex items-center gap-1.5 text-muted-foreground ' + note}><Spinner className='size-3' /> {release.title}</p>;
                      }
                      if (planned.state === 'failed') {
                        return <p key={release.id} className={'truncate text-destructive ' + note} title={release.title}>{release.title}: {planned.error}</p>;
                      }
                      return (
                        <ReleaseMatching
                          key={release.id}
                          bare
                          heading={heading}
                          className={note}
                          magnet={planned.plan.magnet}
                          paths={planned.plan.paths}
                          missing={planned.plan.missing}
                          anilistId={release.anime?.anilist_id ?? null}
                          command={commands[group.name]}
                          onChange={(matching) => setMatchings((current) => ({ ...current, [release.id]: matching }))}
                        />
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </TickRange>
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' onClick={onClose}>Cancel</Button>
          <Button
            disabled={picked.length === 0}
            onClick={() => onQueue(picked.map((release) => {
              const planned = plans[release.id];
              const matching = matchings[release.id];
              // What the table shows is what goes: a Replace's assignments always, a download's once changed.
              return {
                release,
                plan: planned?.state === 'ready' ? planned.plan : undefined,
                assignments: matching?.state === 'ready' && (isReplace(release) || matching.changed) ? matching.assignments : undefined,
              };
            }))}
          >
            {picked.length > 0 && picked.every(isReplace) ? <Replace data-icon='inline-start' /> : <Download data-icon='inline-start' />}
            Queue {picked.length}{waiting > 0 ? ` (${waiting} still being read)` : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A show's "all" box: ticks or unticks every file of its releases. */
function GroupTick({ name, some }: { name: string; some: boolean }) {
  const setAll = useTickAll();
  return (
    <Checkbox
      checked={some}
      aria-label={'Take every file of ' + name}
      onCheckedChange={(next) => setAll(document.querySelector(`section[data-group="${CSS.escape(name)}"]`), Boolean(next))}
    />
  );
}

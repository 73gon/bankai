import { useEffect, useMemo, useState } from 'react';
import { Download, Replace } from 'lucide-react';
import { api, type AnimeGermanRelease, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview } from '@/lib/api';
import { formatSize } from '@/components/library/library-page';
import { QueueTick } from '@/components/queue/queue-page';
import { ReleaseMatching, type Matching } from '@/components/release-matching';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Spinner,
} from '@zonsh/ui';

export type BatchRelease = AnimeGermanRelease & { name: string };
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

/** A download's files, each with the episode it becomes (the library has none of it to pick from). */
function DownloadFiles({ plan, onReady }: { plan: BatchPlan; onReady: (ok: boolean) => void }) {
  const [preview, setPreview] = useState<MagnetPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const since = Date.now();
    const ask = async () => {
      try {
        const data = await api.magnetPreview(plan.magnet, [], 'anime', [], false);
        if (!alive) return;
        if (!data.pending) { setPreview(data); onReady(true); }
        else if (Date.now() - since > 120_000) { setError('No peer answered with its files in two minutes: it may be dead'); onReady(false); }
        else window.setTimeout(() => { if (alive) void ask(); }, 2000);
      } catch (failure: any) {
        if (alive) { setError(String(failure?.message ?? failure)); onReady(false); }
      }
    };
    void ask();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan.magnet]);
  if (error) return <p className='text-xs text-destructive'>{error}</p>;
  if (!preview) return <p className='flex items-center gap-1.5 text-xs text-muted-foreground'><Spinner className='size-3' /> Reading its files…</p>;
  const files = preview.files ?? [];
  const videos = [...files.filter((file) => file.why !== 'not a video')].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (videos.length <= 1) return null;
  return (
    <div className='mt-0.5 flex flex-col'>
      {videos.map((file) => (
        <div key={file.path} className='flex items-baseline gap-2.5 py-0.5 text-xs' title={file.path}>
          <span className='w-14 shrink-0 font-mono font-medium text-foreground'>{file.episode != null ? 'E' + String(file.episode).padStart(2, '0') : '—'}</span>
          <span className='truncate font-mono text-muted-foreground'>{file.name}</span>
        </div>
      ))}
      {files.length > videos.length && <span className='text-[0.68rem] text-muted-foreground'>{files.length - videos.length} other file(s) not taken · {formatSize(preview.size ?? 0)}</span>}
    </div>
  );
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
  const [readable, setReadable] = useState<Record<string, boolean>>({});
  const [unticked, setUnticked] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!releases) return;
    let alive = true;
    setPlans(Object.fromEntries(releases.map((release) => [release.id, { state: 'asking' } as Planned])));
    setMatchings({});
    setReadable({});
    setUnticked(new Set());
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
  const ok = (release: BatchRelease) => (isReplace(release)
    ? matchings[release.id]?.state === 'ready' && matchings[release.id].valid
    : readable[release.id] === true);
  const settled = (release: BatchRelease) => {
    const planned = plans[release.id];
    if (!planned || planned.state === 'asking') return false;
    if (planned.state === 'failed') return true;
    return isReplace(release) ? ['ready', 'failed'].includes(matchings[release.id]?.state ?? '') : readable[release.id] !== undefined;
  };
  const waiting = list.filter((release) => !settled(release)).length;
  const picked = list.filter((release) => ok(release) && !unticked.has(release.id));

  return (
    <Dialog open={releases !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='xl' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>Queue {list.length} German dub{list.length === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            {waiting > 0 ? `Reading ${waiting} torrent${waiting === 1 ? '' : 's'}' files…` : 'Each torrent file and the episode it becomes. Untick what should not go.'}
            {doubled > 0 && ` ${doubled} left out: the same episodes as another ticked release.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='min-h-0 overflow-y-auto'>
          <div className='flex flex-col gap-3'>
            {groups.map((group) => (
              <section key={group.name}>
                <h3 className='mb-1 flex items-baseline gap-2 text-sm font-medium text-foreground'>
                  {group.name}
                  <span className='text-xs font-normal text-muted-foreground'>
                    {group.releases.length} release{group.releases.length === 1 ? '' : 's'}
                  </span>
                </h3>
                <div className='rounded-item border border-border/60 py-0.5'>
                  {group.releases.map((release) => {
                    const planned = plans[release.id] ?? { state: 'asking' };
                    const note = 'px-2 py-1 text-xs';
                    // A batch of several files names its release above them; one file names itself.
                    const heading = <div className='truncate px-2 pt-1.5 text-[0.7rem] text-muted-foreground' title={release.title}>{release.title}</div>;
                    if (planned.state === 'asking') {
                      return <p key={release.id} className={'flex items-center gap-1.5 text-muted-foreground ' + note}><Spinner className='size-3' /> {release.title}</p>;
                    }
                    if (planned.state === 'failed') {
                      return <p key={release.id} className={'truncate text-destructive ' + note} title={release.title}>{release.title}: {planned.error}</p>;
                    }
                    if (isReplace(release)) {
                      return (
                        <ReleaseMatching
                          key={release.id}
                          bare
                          heading={heading}
                          className={note}
                          magnet={planned.plan.magnet}
                          paths={planned.plan.paths}
                          missing={planned.plan.missing}
                          onChange={(matching) => setMatchings((current) => ({ ...current, [release.id]: matching }))}
                        />
                      );
                    }
                    return (
                      <div key={release.id} className='flex items-start gap-2.5 px-2 py-1'>
                        <QueueTick
                          label={'Queue ' + release.title}
                          checked={ok(release) && !unticked.has(release.id)}
                          disabled={!ok(release)}
                          onChange={(on) => setUnticked((current) => { const next = new Set(current); if (on) next.delete(release.id); else next.add(release.id); return next; })}
                        />
                        <div className='min-w-0 flex-1'>
                          <div className='truncate text-xs text-foreground' title={release.title}>{release.title} <span className='text-info'>· new</span></div>
                          <DownloadFiles plan={planned.plan} onReady={(read) => setReadable((current) => ({ ...current, [release.id]: read }))} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' onClick={onClose}>Cancel</Button>
          <Button
            disabled={picked.length === 0}
            onClick={() => onQueue(picked.map((release) => {
              const planned = plans[release.id];
              const matching = matchings[release.id];
              // What the table shows is what goes: its assignments whenever it matched anything.
              return {
                release,
                plan: planned?.state === 'ready' ? planned.plan : undefined,
                assignments: matching?.state === 'ready' ? matching.assignments : undefined,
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

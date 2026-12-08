import { useEffect, useMemo, useState } from 'react';
import { Download, Replace } from 'lucide-react';
import { api, type AnimeGermanRelease, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview } from '@/lib/api';
import { formatSize } from '@/components/library/library-page';
import { StatusTag } from '@/components/status-tag';
import { QueueTick } from '@/components/queue/queue-page';
import { ReleaseMatching, type Matching } from '@/components/release-matching';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Spinner,
} from '@zonsh/ui';

export type BatchRelease = AnimeGermanRelease & { name: string };
export type BatchPlan = { magnet: string; paths: string[]; missing: MagnetMissingEpisode[] };
type Planned = { state: 'asking' } | { state: 'ready'; plan: BatchPlan } | { state: 'failed'; error: string };

const isReplace = (release: BatchRelease) => (release.replaces?.length ?? 0) > 0;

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
  const videos = files.filter((file) => file.why !== 'not a video');
  return (
    <div className='max-h-[32rem] overflow-y-auto rounded-item border border-border/60'>
      <table className='w-full table-fixed text-xs'>
        <colgroup><col /><col className='w-6' /><col className='w-48' /></colgroup>
        <thead className='sticky top-0 bg-[var(--card)] text-left text-muted-foreground'>
          <tr className='border-b border-border/60'>
            <th className='px-2 py-1.5 font-medium'>In the torrent</th><th /><th className='px-2 py-1.5 font-medium'>In the library</th>
          </tr>
        </thead>
        <tbody>
          {videos.map((file) => (
            <tr key={file.path} className='border-b border-border/40 align-top last:border-0'>
              <td className='px-2 py-1.5 font-mono break-all text-foreground' title={file.path}>{file.name}</td>
              <td className='py-1.5 text-center text-muted-foreground'>→</td>
              <td className='px-2 py-1.5'>
                {file.episode != null ? <span className='text-info'>Episode {String(file.episode)}, new</span> : <span className='text-muted-foreground'>no episode number in its name</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {files.length > videos.length && (
        <p className='border-t border-border/40 px-2 py-1 text-[0.68rem] text-muted-foreground'>{files.length - videos.length} other file(s) (subtitles, extras) not taken · {formatSize(preview.size ?? 0)}</p>
      )}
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
  const list = useMemo(() => [...(releases ?? [])].sort((a, b) => a.name.localeCompare(b.name) || a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })), [releases]);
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
          <ul className='flex flex-col divide-y divide-border/60'>
            {list.map((release) => {
              const planned = plans[release.id] ?? { state: 'asking' };
              const replace = isReplace(release);
              return (
                <li key={release.id} className='flex items-start gap-3 py-2 text-sm'>
                  <span className='pt-0.5'>
                    <QueueTick
                      label={'Queue ' + release.title}
                      checked={ok(release) && !unticked.has(release.id)}
                      disabled={!ok(release)}
                      onChange={(on) => setUnticked((current) => { const next = new Set(current); if (on) next.delete(release.id); else next.add(release.id); return next; })}
                    />
                  </span>
                  <div className='flex min-w-0 flex-1 flex-col gap-1.5'>
                    <div>
                      <div className='flex items-center gap-2'>
                        <span className='truncate font-medium text-foreground'>{release.name}</span>
                        <StatusTag variant={replace ? 'info' : 'muted'}>{replace ? 'Replace' : 'Download'}</StatusTag>
                      </div>
                      <div className='truncate font-mono text-xs text-muted-foreground' title={release.title}>{release.title}</div>
                    </div>
                    {planned.state === 'asking' ? (
                      <p className='flex items-center gap-1.5 text-xs text-muted-foreground'><Spinner className='size-3' /> Working out what it replaces…</p>
                    ) : planned.state === 'failed' ? (
                      <p className='text-xs text-destructive'>{planned.error}</p>
                    ) : replace ? (
                      <ReleaseMatching
                        magnet={planned.plan.magnet}
                        paths={planned.plan.paths}
                        missing={planned.plan.missing}
                        onChange={(matching) => setMatchings((current) => ({ ...current, [release.id]: matching }))}
                      />
                    ) : (
                      <DownloadFiles plan={planned.plan} onReady={(read) => setReadable((current) => ({ ...current, [release.id]: read }))} />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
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

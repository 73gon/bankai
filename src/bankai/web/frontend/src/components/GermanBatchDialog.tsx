import { useEffect, useState } from 'react';
import { Download, Replace, SlidersHorizontal } from 'lucide-react';
import { api, type AnimeGermanRelease, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview } from '@/lib/api';
import { AdjustTable, assignmentsOf, initialPicks, pickedTwice, type Pick } from '@/components/MagnetReplaceDialog';
import { formatSize } from '@/components/library/library-page';
import { StatusTag } from '@/components/status-tag';
import { QueueTick } from '@/components/queue/queue-page';
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Spinner,
} from '@zonsh/ui';

/** A release of the batch and what it would do, once known. */
export type BatchRelease = AnimeGermanRelease & { name: string };
export type BatchPlan = { magnet: string; paths: string[]; missing: MagnetMissingEpisode[] };
/** A release's matching opened for adjusting: the library's episodes to pick from, and each file's pick. */
type Adjusting = { state: 'loading' } | { state: 'ready'; preview: MagnetPreview; picks: Record<string, Pick> } | { state: 'failed'; error: string };
type Check =
  | { state: 'asking' }
  | { state: 'ready'; plan?: BatchPlan; preview?: MagnetPreview }
  | { state: 'failed'; error: string };

const SWARM_SECONDS = 120;

/** Its plan, then its files matched (read ahead in the background, else asked of the swarm, two minutes at most). */
async function check(release: BatchRelease, alive: () => boolean): Promise<Check> {
  const plan = await api.animeGermanPlan(release.id);
  const since = Date.now();
  for (;;) {
    if (!alive()) return { state: 'failed', error: 'closed' };
    const preview = await api.magnetPreview(plan.magnet, plan.paths, 'anime', plan.missing, false);
    if (!preview.pending) return { state: 'ready', plan, preview };
    if (Date.now() - since > SWARM_SECONDS * 1000) return { state: 'failed', error: 'No peer answered with its files in two minutes: it may be dead' };
    await new Promise((resolve) => window.setTimeout(resolve, 2000));
  }
}

/** What a ready release does, in a few words; and whether it does anything at all. */
function effect(release: BatchRelease, result: Check): { text: string; ok: boolean; warn?: string } {
  if (result.state !== 'ready' || !result.preview) return { text: '', ok: false };
  const data = result.preview;
  const videos = (data.files ?? []).filter((file) => file.why !== 'not a video');
  if ((release.replaces?.length ?? 0) === 0) {
    return { text: `Download: ${videos.length} video${videos.length === 1 ? '' : 's'} · ${formatSize(data.size ?? release.size_bytes)}`, ok: videos.length > 0 };
  }
  const filled = data.filled ?? 0;
  const replaced = (data.covered ?? 0) - filled;
  if (!data.covered) return { text: 'None of its files is one of the episodes: nothing would be taken', ok: false };
  const parts = [replaced > 0 && `replaces ${replaced}`, filled > 0 && `adds ${filled}`].filter(Boolean).join(', ');
  const uncovered = data.uncovered?.length ?? 0;
  return {
    text: `${parts.charAt(0).toUpperCase()}${parts.slice(1)} of ${data.ticked} episode${data.ticked === 1 ? '' : 's'}`,
    ok: true,
    warn: uncovered ? `Not in it: ${data.uncovered!.join(', ')}` : undefined,
  };
}

/** "S01E05" in a library file's name, else the name. */
function codeOf(name: string): string | null {
  const found = /S(\d{1,2})E(\d{1,4})/i.exec(name);
  return found ? `S${found[1].padStart(2, '0')}E${found[2].padStart(2, '0')}` : null;
}

/** The torrent's files on the left, what each becomes in the library on the right. */
function FilePairs({ release, preview }: { release: BatchRelease; preview: MagnetPreview }) {
  const replace = (release.replaces?.length ?? 0) > 0;
  const files = preview.files ?? [];
  const videos = files.filter((file) => file.why !== 'not a video');
  const others = files.length - videos.length;
  if (videos.length === 0) return <p className='px-2 py-1.5 text-xs text-warning'>No video files in it.</p>;
  return (
    <div className='overflow-hidden rounded-item border border-border/60'>
      <table className='w-full table-fixed text-xs'>
        <colgroup>
          <col className='w-14' />
          <col />
          <col className='w-20' />
          <col className='w-6' />
          <col className='w-20' />
          <col />
        </colgroup>
        <thead className='bg-(--secondary) text-left text-muted-foreground'>
          <tr>
            <th className='px-2 py-1 font-medium'>Ep</th>
            <th className='px-2 py-1 font-medium'>File in the torrent</th>
            <th className='px-2 py-1 text-right font-medium'>Size</th>
            <th />
            <th className='px-2 py-1 font-medium' colSpan={2}>{replace ? 'Replaces in the library' : 'Becomes'}</th>
          </tr>
        </thead>
        <tbody>
          {videos.map((file) => {
            const taken = replace ? Boolean(file.replaces) : file.episode != null;
            return (
              <tr key={file.path} className={'border-t border-border/40 ' + (taken ? '' : 'text-muted-foreground')}>
                <td className='px-2 py-1 font-mono font-medium tabular-nums text-foreground'>{file.episode != null ? String(file.episode) : '–'}</td>
                <td className='truncate px-2 py-1 font-mono' title={file.path}>{file.name}</td>
                <td className='whitespace-nowrap px-2 py-1 text-right font-mono tabular-nums'>{formatSize(file.size)}</td>
                <td className={'text-center ' + (taken ? 'text-foreground' : 'text-muted-foreground/50')}>{taken ? '→' : '·'}</td>
                {replace ? (
                  file.replaces ? (
                    <>
                      <td className={'px-2 py-1 font-mono font-medium ' + (file.fills ? 'text-info' : 'text-foreground')}>{codeOf(file.replaces) ?? '–'}</td>
                      <td className='truncate px-2 py-1 font-mono' title={file.replaces}>
                        {file.fills ? <span className='text-info'>new, not in the library yet</span> : file.replaces}
                      </td>
                    </>
                  ) : (
                    <td colSpan={2} className='truncate px-2 py-1' title={file.why ?? ''}>Left out: {file.why}</td>
                  )
                ) : file.episode != null ? (
                  <td colSpan={2} className='px-2 py-1 text-foreground'>Episode {String(file.episode)}, new</td>
                ) : (
                  <td colSpan={2} className='px-2 py-1'>No episode number in its name</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {others > 0 && <p className='border-t border-border/40 px-2 py-1 text-[0.68rem] text-muted-foreground'>{others} other file{others === 1 ? '' : 's'} (subtitles, extras) not taken</p>}
    </div>
  );
}

/**
 * Every ticked German dub at once, checked before it goes: each Replace's torrent is asked of the swarm for
 * its files (all at the same time) and matched to the episodes it replaces, as the one-release dialog does.
 * One button then queues the ones ticked here -- those that check out, unless unticked.
 */
export function GermanBatchDialog({ releases, doubled, onClose, onQueue }: {
  releases: BatchRelease[] | null;
  /** Releases left out: the same episodes as another ticked one. */
  doubled: number;
  onClose: () => void;
  onQueue: (chosen: { release: BatchRelease; plan?: BatchPlan; assignments?: MagnetAssignment[] }[]) => void;
}) {
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [adjusting, setAdjusting] = useState<Record<string, Adjusting>>({});

  // The matching opened for adjusting: the preview again, with the episodes of the seasons to pick from.
  async function openAdjust(release: BatchRelease) {
    const result = checks[release.id];
    if (result?.state !== 'ready' || !result.plan) return;
    setAdjusting((current) => ({ ...current, [release.id]: { state: 'loading' } }));
    try {
      const preview = await api.magnetPreview(result.plan.magnet, result.plan.paths, 'anime', result.plan.missing, true);
      if (!preview.targets?.length) throw new Error('the library has no episodes of its seasons to pick from');
      setAdjusting((current) => ({ ...current, [release.id]: { state: 'ready', preview, picks: initialPicks(preview) } }));
    } catch (error: any) {
      setAdjusting((current) => ({ ...current, [release.id]: { state: 'failed', error: String(error?.message ?? error) } }));
    }
  }

  function pick(releaseId: string, file: string, change: Partial<Pick>) {
    setAdjusting((current) => {
      const one = current[releaseId];
      if (one?.state !== 'ready') return current;
      const before = one.picks[file] ?? { on: false, target: '' };
      return { ...current, [releaseId]: { ...one, picks: { ...one.picks, [file]: { ...before, ...change } } } };
    });
  }

  useEffect(() => {
    if (!releases) return;
    let alive = true;
    setChecks(Object.fromEntries(releases.map((release) => [release.id, { state: 'asking' } as Check])));
    setChosen(new Set());
    setAdjusting({});
    releases.forEach((release) => {
      void check(release, () => alive)
        .catch((error: any): Check => ({ state: 'failed', error: String(error?.message ?? error) }))
        .then((result) => {
          if (!alive) return;
          setChecks((current) => ({ ...current, [release.id]: result }));
          if (effect(release, result).ok) setChosen((current) => new Set(current).add(release.id));
        });
    });
    return () => { alive = false; };
  }, [releases]);

  const list = releases ?? [];
  const asking = list.filter((release) => checks[release.id]?.state === 'asking').length;
  const picked = list.filter((release) => chosen.has(release.id));
  // An adjusted matching goes as it was set; one with no file taken, or an episode picked twice, holds the queue.
  const assignmentsFor = (id: string) => {
    const one = adjusting[id];
    return one?.state === 'ready' ? assignmentsOf(one.picks) : undefined;
  };
  const blocked = picked.filter((release) => {
    const assignments = assignmentsFor(release.id);
    return assignments !== undefined && (assignments.length === 0 || pickedTwice(assignments).size > 0);
  });

  return (
    <Dialog open={releases !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='xl' className='max-h-[85dvh]'>
        <DialogHeader>
          <DialogTitle>Queue {list.length} German dub{list.length === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            {asking > 0 ? `Reading ${asking} torrent${asking === 1 ? '' : 's'}' files…` : 'Each torrent file and what it becomes in the library. Untick what should not go.'}
            {doubled > 0 && ` ${doubled} left out: the same episodes as another ticked release.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='min-h-0 overflow-y-auto'>
          <ul className='flex flex-col divide-y divide-border/60'>
            {list.map((release) => {
              const result = checks[release.id] ?? { state: 'asking' };
              const said = effect(release, result);
              const replace = (release.replaces?.length ?? 0) > 0;
              return (
                <li key={release.id} className='flex items-start gap-3 py-2 text-sm'>
                  <span className='pt-0.5'>
                    <QueueTick
                      label={'Queue ' + release.title}
                      checked={chosen.has(release.id)}
                      disabled={!said.ok}
                      onChange={(on) => setChosen((current) => { const next = new Set(current); if (on) next.add(release.id); else next.delete(release.id); return next; })}
                    />
                  </span>
                  <div className='min-w-0 flex-1'>
                    <div className='flex items-center gap-2'>
                      <span className='truncate font-medium text-foreground'>{release.name}</span>
                      <StatusTag variant={replace ? 'info' : 'muted'}>{replace ? 'Replace' : 'Download'}</StatusTag>
                    </div>
                    <div className='truncate font-mono text-xs text-muted-foreground' title={release.title}>{release.title}</div>
                    <div className='text-xs'>
                      {result.state === 'asking' ? (
                        <span className='flex items-center gap-1.5 text-muted-foreground'><Spinner className='size-3' /> Reading its files…</span>
                      ) : result.state === 'failed' ? (
                        <span className='text-destructive'>{result.error}</span>
                      ) : (
                        <>
                          <span className={said.ok ? 'text-success' : 'text-warning'}>{said.text}</span>
                          {said.warn && <span className='ml-2 text-warning' title={said.warn}>{said.warn}</span>}
                        </>
                      )}
                    </div>
                    {result.state === 'ready' && result.preview && (() => {
                      const one = adjusting[release.id];
                      if (one?.state === 'ready') {
                        const assignments = assignmentsOf(one.picks);
                        return (
                          <div className='mt-1.5 flex max-h-[28rem] flex-col gap-1.5'>
                            <AdjustTable
                              files={(one.preview.files ?? []).filter((file) => file.why !== 'not a video')}
                              targets={one.preview.targets ?? []}
                              picks={one.picks}
                              twice={pickedTwice(assignments)}
                              onPick={(file, change) => pick(release.id, file, change)}
                            />
                            <div>
                              <Button size='sm' variant='ghost' onClick={() => setAdjusting((current) => { const next = { ...current }; delete next[release.id]; return next; })}>
                                Back to the automatic matching
                              </Button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div className='mt-1.5 flex flex-col gap-1'>
                          <FilePairs release={release} preview={result.preview} />
                          {replace && result.plan && (
                            <div className='flex items-center gap-2'>
                              <Button size='sm' variant='secondary' disabled={one?.state === 'loading'} onClick={() => void openAdjust(release)}>
                                {one?.state === 'loading' ? <Spinner className='size-3.5' /> : <SlidersHorizontal data-icon='inline-start' />} Adjust the matching
                              </Button>
                              {one?.state === 'failed' && <span className='text-xs text-destructive'>{one.error}</span>}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                </li>
              );
            })}
          </ul>
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' onClick={onClose}>Cancel</Button>
          <Button
            disabled={picked.length === 0 || blocked.length > 0}
            title={blocked.length ? 'An adjusted matching takes no file, or picks an episode twice' : undefined}
            onClick={() => onQueue(picked.map((release) => {
              const result = checks[release.id];
              return { release, plan: result?.state === 'ready' ? result.plan : undefined, assignments: assignmentsFor(release.id) };
            }))}
          >
            {picked.every((release) => (release.replaces?.length ?? 0) > 0) && picked.length > 0 ? <Replace data-icon='inline-start' /> : <Download data-icon='inline-start' />}
            Queue {picked.length}{asking > 0 ? ` (${asking} still being checked)` : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

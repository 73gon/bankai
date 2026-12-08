import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview } from '@/lib/api';
import { AdjustTable, assignmentsOf, initialPicks, pickedTwice, type Pick } from '@/components/MagnetReplaceDialog';
import { Spinner } from '@zonsh/ui';

/** What a release's matching says, for the dialog around it to act on. */
export type Matching = {
  state: 'loading' | 'ready' | 'failed';
  error?: string;
  /** Each file taken and the episode it is: what a changed matching is queued with. */
  assignments: MagnetAssignment[];
  /** Changed by hand from what bankai matched: then queued as these assignments. */
  changed: boolean;
  /** Something is taken and no episode twice. */
  valid: boolean;
  /** Files taken that replace a library file, and that fill an episode not on disk. */
  replaces: number;
  adds: number;
};

const SWARM_SECONDS = 120;

/**
 * A release's files beside the library episodes they become, editable -- the one matching every Replace and
 * upgrade shows (German dubs, Erai-raws, HEVC upgrades): the torrent's files (read ahead, else asked of the
 * swarm) and, per file, the episode it is, picked by title, with the library file it replaces under it.
 * ``paths``: the library files it replaces; ``missing``: episodes not on disk it fills.
 */
export function ReleaseMatching({ magnet, paths, missing = [], onChange, className, bare = false, heading }: {
  magnet: string | null;
  paths: string[];
  missing?: MagnetMissingEpisode[];
  onChange?: (matching: Matching) => void;
  className?: string;
  /** Rows only, in its caller's list; ``heading`` goes above them when the release has more than one file. */
  bare?: boolean;
  heading?: React.ReactNode;
}) {
  const [preview, setPreview] = useState<MagnetPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [initial, setInitial] = useState('');
  const key = `${magnet}\n${paths.join('\n')}\n${JSON.stringify(missing)}`;

  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!magnet) {
      setError('No magnet for it: its files cannot be read before it is downloaded');
      return;
    }
    let alive = true;
    const since = Date.now();
    const ask = async () => {
      try {
        const data = await api.magnetPreview(magnet, paths, 'anime', missing, true);
        if (!alive) return;
        if (!data.pending) {
          const first = initialPicks(data);
          setPreview(data);
          setPicks(first);
          setInitial(JSON.stringify(first));
        } else if (Date.now() - since > SWARM_SECONDS * 1000) setError('No peer answered with its files in two minutes: it may be dead');
        else window.setTimeout(() => { if (alive) void ask(); }, 2000);
      } catch (failure: any) {
        if (alive) setError(String(failure?.message ?? failure));
      }
    };
    void ask();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const targets = useMemo(() => preview?.targets ?? [], [preview]);
  const videos = useMemo(() => (preview?.files ?? []).filter((file) => file.why !== 'not a video'), [preview]);
  const assignments = useMemo(() => assignmentsOf(picks), [picks]);
  const twice = useMemo(() => pickedTwice(assignments), [assignments]);

  const report = useRef(onChange);
  report.current = onChange;
  useEffect(() => {
    const byKey = new Map(targets.map((target) => [target.key, target]));
    const replaces = assignments.filter((row) => byKey.get(`${row.anilist_id}:${row.anilist_episode}`)?.file).length;
    report.current?.({
      state: error ? 'failed' : preview ? 'ready' : 'loading',
      error: error ?? undefined,
      assignments,
      changed: preview !== null && JSON.stringify(picks) !== initial,
      valid: assignments.length > 0 && twice.size === 0,
      replaces,
      adds: assignments.length - replaces,
    });
  }, [preview, error, picks, initial, assignments, twice, targets]);

  if (error) return <p className={'text-xs text-destructive ' + (className ?? '')}>{error}</p>;
  if (!preview) {
    return <p className={'flex items-center gap-1.5 text-xs text-muted-foreground ' + (className ?? '')}><Spinner className='size-3' /> Reading its files…</p>;
  }
  if (targets.length === 0) {
    return <p className={'text-xs text-warning ' + (className ?? '')}>The library has no episodes of its seasons to match its {videos.length} file{videos.length === 1 ? '' : 's'} to.</p>;
  }
  return (
    <div className={bare ? (className ?? '') : 'flex max-h-[32rem] flex-col gap-1.5 ' + (className ?? '')}>
      {videos.length > 1 && heading}
      <AdjustTable
        bare={bare}
        files={videos}
        targets={targets}
        picks={picks}
        twice={twice}
        onPick={(file, change) => setPicks((current) => ({ ...current, [file]: { ...(current[file] ?? { on: false, target: '' }), ...change } }))}
      />
    </div>
  );
}

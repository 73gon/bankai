import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview } from '@/lib/api';
import { AdjustTable, assignmentsOf, initialPicks, pickedTwice, placeOf, targetOf, type Pick } from '@/components/MagnetReplaceDialog';
import { catalogOf, loadCatalog, remap, seasonOfEntry, seasonTargets } from '@/lib/match-catalog';

const videosOf = (data: MagnetPreview) => (data.files ?? []).filter((file) => file.why !== 'not a video');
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
  /** The anime and season every file is in, when they agree: what a header over many releases shows. */
  show?: number;
  season?: number;
};

/** Put every file of the release in this anime (and season): sent by a header over several releases. */
export type PlaceCommand = { seq: number; show: number; season?: number };

const SWARM_SECONDS = 120;

/**
 * A release's files beside the library episodes they become, editable -- the one matching every Replace and
 * upgrade shows (German dubs, Erai-raws, HEVC upgrades): the torrent's files (read ahead, else asked of the
 * swarm) and, per file, the episode it is, picked by title, with the library file it replaces under it.
 * ``paths``: the library files it replaces; ``missing``: episodes not on disk it fills.
 */
export function ReleaseMatching({ magnet, paths, missing = [], onChange, className, bare = false, heading, anilistId, command }: {
  magnet: string | null;
  /** The anime a release is of, for one that replaces nothing (a download): its files matched in it. */
  anilistId?: number | null;
  command?: PlaceCommand;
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
          let first = initialPicks(data);
          if (!(data.targets ?? []).length && anilistId) {
            // Nothing in the library to replace: each file as the episode its name says in the entry's season.
            const catalog = await loadCatalog(anilistId);
            const season = seasonOfEntry(catalog, anilistId) ?? 1;
            first = Object.fromEntries(videosOf(data).map((file) => {
              const only = seasonTargets(catalog, season);
              // A film: its one file is its one "episode", whatever its name says.
              const key = remap(catalog, season, file) || (only.length === 1 && videosOf(data).length === 1 ? only[0].key : '');
              return [file.path, { on: Boolean(key), target: key, show: anilistId, season }];
            }));
            if (!alive) return;
          }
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
    const replaces = assignments.filter((row) => targetOf(`${row.anilist_id}:${row.anilist_episode}`, targets)?.file).length;
    const places = videos.map((file) => placeOf(picks[file.path], anilistId ?? targets[0]?.anilist_id, targets));
    const shows = new Set(places.map((place) => place.show));
    const seasons = new Set(places.map((place) => place.season));
    report.current?.({
      state: error ? 'failed' : preview ? 'ready' : 'loading',
      error: error ?? undefined,
      assignments,
      changed: preview !== null && JSON.stringify(picks) !== initial,
      valid: assignments.length > 0 && twice.size === 0,
      replaces,
      adds: assignments.length - replaces,
      show: shows.size === 1 ? [...shows][0] : undefined,
      season: seasons.size === 1 ? [...seasons][0] : undefined,
    });
  }, [preview, error, picks, initial, assignments, twice, targets, videos, anilistId]);

  // A header's "all of them in this anime / season": each file as the episode its name says there.
  const applied = useRef(0);
  useEffect(() => {
    if (!command || command.seq === applied.current || !preview) return;
    applied.current = command.seq;
    const catalog = catalogOf(command.show);
    if (!catalog) return;
    const season = command.season ?? seasonOfEntry(catalog, command.show) ?? 1;
    setPicks((current) => Object.fromEntries(videos.map((file) => {
      const key = remap(catalog, season, file);
      return [file.path, { ...(current[file.path] ?? {}), on: Boolean(key), target: key, show: command.show, season }];
    })));
  }, [command, preview, videos]);

  if (error) return <p className={'text-xs text-destructive ' + (className ?? '')}>{error}</p>;
  if (!preview) {
    return <p className={'flex items-center gap-1.5 text-xs text-muted-foreground ' + (className ?? '')}><Spinner className='size-3' /> Reading its files…</p>;
  }
  if (targets.length === 0 && !anilistId) {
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
        defaultShow={anilistId ?? undefined}
        onPick={(file, change) => setPicks((current) => ({ ...current, [file]: { ...(current[file] ?? { on: false, target: '' }), ...change } }))}
      />
    </div>
  );
}

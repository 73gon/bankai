import { useEffect, useMemo, useState } from 'react';
import { Magnet } from 'lucide-react';
import { StatusTag } from '@/components/status-tag';
import { api, type MagnetAssignment, type MagnetMissingEpisode, type MagnetPreview, type MagnetTarget } from '@/lib/api';
import { formatBytes, timeAgo } from '@/lib/utils';
import { Button, Checkbox, Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { TorrentLinkField } from '@/components/torrent-link-field';

/**
 * Replace ticked library files with a magnet link's torrent. ``onSubmit`` queues it and returns
 * whether it went; a refusal that can be confirmed (files with German would go) is answered by
 * ``confirm`` being set, and the second press sends ``force``.
 */
export type MagnetMissing = MagnetMissingEpisode;

export function MagnetReplaceDialog({ open, count, what, paths, missing = [], scope, initialMagnet, onClose, onSubmit }: {
  open: boolean;
  /** A magnet to start with (a release picked elsewhere: Anime -> German dubs), its preview shown at once. */
  initialMagnet?: string;
  /** The ticked files. */
  count: number;
  /** Ticked anime episodes with no file: downloaded from the same torrent. */
  missing?: MagnetMissingEpisode[];
  /** The ticked files and their library: with them the dialog shows what the magnet is and what each of
   *  its files would replace, read from the swarm before anything is downloaded. */
  paths?: string[];
  scope?: 'anime' | 'show' | 'movie';
  /** "episode", "file": what is ticked, for the wording. */
  what: string;
  onClose: () => void;
  /** ``assignments``: the matching as adjusted in the dialog (anime): each picked file and its episode. */
  onSubmit: (magnet: string, force: boolean, assignments?: MagnetAssignment[]) => Promise<{ ok: boolean; confirm?: string }>;
}) {
  const [magnet, setMagnet] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setMagnet(initialMagnet ?? '');
      setConfirm(null);
    }
  }, [open, initialMagnet]);

  const valid = /^magnet:\?.*xt=urn:btih:/i.test(magnet.trim());
  const preview = useMagnetPreview(open && valid && scope ? magnet.trim() : '', paths ?? [], scope ?? 'anime', missing);
  // The matching, adjustable (anime): each video file of the torrent, taken or not, and the episode it is.
  const data = preview.state === 'ready' ? preview.data : null;
  const targets = useMemo(() => data?.targets ?? [], [data]);
  const adjustable = scope === 'anime' && targets.length > 0;
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  useEffect(() => {
    if (!data || !adjustable) {
      setPicks({});
      return;
    }
    setPicks(initialPicks(data));
  }, [data, adjustable, targets]);
  const assignments = useMemo(() => assignmentsOf(picks), [picks]);
  const twice = useMemo(() => pickedTwice(assignments), [assignments]);
  const filling = missing.length;
  const heading = count && filling
    ? `Replace ${count} ${what}${count === 1 ? '' : 's'} and download ${filling} with a magnet link or .torrent`
    : filling
      ? `Download ${filling} missing ${what}${filling === 1 ? '' : 's'} with a magnet link or .torrent`
      : `Replace ${count} ${what}${count === 1 ? '' : 's'} with a magnet link or .torrent`;
  async function submit() {
    setBusy(true);
    try {
      const result = await onSubmit(magnet.trim(), confirm !== null, adjustable ? assignments : undefined);
      if (result.ok) onClose();
      else if (result.confirm) setConfirm(result.confirm);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent size='xl'>
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription>
            Paste the magnet link, or drop the .torrent file, of a torrent that holds {count + filling === 1 ? `this ${what}` : `these ${what}s`} — one episode for one
            episode, a season pack for a season. Each file of the torrent replaces the ticked one of its episode{filling ? ', or fills a ticked missing one' : ''};
            the rest of the torrent is left out. The old files go once the new ones are in the library.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-3'>
          <TorrentLinkField
            multiline
            autoFocus
            value={magnet}
            onChange={(next) => { setMagnet(next); setConfirm(null); }}
            disabled={busy}
          />
          {magnet.trim() && !valid && <p className='text-xs text-warning'>That is not a magnet link (magnet:?xt=urn:btih:…).</p>}
          {preview.state !== 'idle' && (
            <PreviewPanel
              preview={preview}
              adjustable={adjustable}
              targets={targets}
              picks={picks}
              twice={twice}
              onPick={(file, pick) => setPicks((current) => ({ ...current, [file]: { ...current[file], ...pick } }))}
            />
          )}
          {confirm && <p className='text-sm text-warning'>{confirm}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant='ghost' onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant={confirm ? 'destructive' : 'primary'} onClick={() => void submit()}
            disabled={!valid || busy || (adjustable && (assignments.length === 0 || twice.size > 0))}>
            <Magnet data-icon='inline-start' /> {confirm ? 'Replace anyway' : count ? 'Replace' : 'Download'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type PreviewState =
  | { state: 'idle' }
  | { state: 'asking'; since: number; name?: string }
  | { state: 'ready'; data: MagnetPreview }
  | { state: 'failed'; error: string };

/** The magnet looked at, asked again every few seconds while the swarm has not answered (up to two minutes). */
function useMagnetPreview(magnet: string, paths: string[], scope: 'anime' | 'show' | 'movie', missing: MagnetMissingEpisode[] = []): PreviewState {
  const [result, setResult] = useState<PreviewState>({ state: 'idle' });
  const key = paths.join('\n') + '|' + missing.map((row) => `${row.anilist_id}:${row.anilist_episode}`).join(',');
  useEffect(() => {
    if (!magnet) {
      setResult({ state: 'idle' });
      return;
    }
    let alive = true;
    const since = Date.now();
    setResult({ state: 'asking', since });
    const ask = async () => {
      try {
        const data = await api.magnetPreview(magnet, paths, scope, missing);
        if (!alive) return;
        if (!data.pending) setResult({ state: 'ready', data });
        else if (Date.now() - since > 120_000) setResult({ state: 'failed', error: 'No peer answered with the torrent\'s files in two minutes: it may be dead.' });
        else {
          setResult({ state: 'asking', since, name: data.name });
          window.setTimeout(() => { if (alive) void ask(); }, 2000);
        }
      } catch (error: any) {
        if (alive) setResult({ state: 'failed', error: error.message });
      }
    };
    const timer = window.setTimeout(() => void ask(), 400);
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [magnet, key, scope]);
  return result;
}

export type Pick = { on: boolean; target: string };

/** "S02E14" in a file's name. */
/** The automatic matches taken; the other videos preset to the episode their name says, not taken. */
export function initialPicks(data: MagnetPreview): Record<string, Pick> {
  const byLabel = new Map((data.targets ?? []).map((target) => [target.label, target.key]));
  const next: Record<string, Pick> = {};
  for (const file of data.files ?? []) {
    if (file.why === 'not a video') continue;
    next[file.path] = { on: Boolean(file.target), target: file.target ?? byLabel.get(codeOf(file.name) ?? '') ?? '' };
  }
  return next;
}

/** The ticked files, each with the episode picked for it: what the server takes (``--file-map``). */
export function assignmentsOf(picks: Record<string, Pick>): MagnetAssignment[] {
  return Object.entries(picks)
    .filter(([, pick]) => pick.on && pick.target)
    .map(([file, pick]) => {
      const [aid, episode] = pick.target.split(':').map(Number);
      return { file, anilist_id: aid, anilist_episode: episode };
    });
}

/** Episodes two files are picked for ("AID:EP"). */
export function pickedTwice(assignments: MagnetAssignment[]): Set<string> {
  const seen = new Map<string, number>();
  assignments.forEach((row) => seen.set(`${row.anilist_id}:${row.anilist_episode}`, (seen.get(`${row.anilist_id}:${row.anilist_episode}`) ?? 0) + 1));
  return new Set([...seen.entries()].filter(([, n]) => n > 1).map(([key]) => key));
}

export function codeOf(name: string): string | null {
  const found = /S(\d{1,2})E(\d{1,4})/i.exec(name);
  return found ? `S${found[1].padStart(2, '0')}E${found[2].padStart(2, '0')}` : null;
}

function PreviewPanel({ preview, adjustable = false, targets = [], picks = {}, twice = new Set(), onPick }: {
  preview: PreviewState;
  adjustable?: boolean;
  targets?: MagnetTarget[];
  picks?: Record<string, Pick>;
  twice?: Set<string>;
  onPick?: (file: string, pick: Partial<Pick>) => void;
}) {
  if (preview.state === 'asking') {
    return (
      <p className='flex items-center gap-2 text-sm text-muted-foreground'>
        <Spinner className='size-4' /> Asking the swarm for the torrent's files{preview.name ? ' — ' + preview.name : ''}…
      </p>
    );
  }
  if (preview.state === 'failed') return <p className='text-sm text-warning'>{preview.error}</p>;
  if (preview.state !== 'ready') return null;
  const data = preview.data;
  const files = data.files ?? [];
  const replacing = files.filter((file) => file.replaces);
  const erai = data.known?.erai;
  return (
    <div className='flex min-h-0 flex-1 flex-col gap-2 rounded-control surface-container p-3 text-sm'>
      <p className='break-all font-medium text-foreground'>{data.name}</p>
      <p className='flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground'>
        <span>{formatBytes(data.size ?? 0)}</span>
        <span>{files.length} file{files.length === 1 ? '' : 's'}</span>
        <span className='font-mono'>{data.info_hash.slice(0, 12)}…</span>
        {data.private && <StatusTag variant='warning'>Private torrent</StatusTag>}
        {erai && <span>Erai-raws{erai.resolution ? ' · ' + erai.resolution : ''}{erai.published ? ' · ' + timeAgo(erai.published) : ''}</span>}
        {erai && <StatusTag variant={erai.german ? 'success' : 'warning'} title={erai.subtitles.join(', ')}>{erai.german ? 'German subtitles' : 'No German subtitles'}</StatusTag>}
        {data.known?.release && <StatusTag variant='muted' title={data.known.release.title}>bankai: {data.known.release.status}</StatusTag>}
      </p>
      {data.disc_image && (
        <p className='text-xs text-warning'>
          A Blu-ray disc image: {data.disc_image.discs} disc{data.disc_image.discs === 1 ? '' : 's'}, {data.disc_image.long_streams} stream{data.disc_image.long_streams === 1 ? '' : 's'} of a GiB
          or more (episodes and extras), none with an episode in its name. It downloads whole ({formatBytes(data.size ?? 0)}); then its
          episodes are read from the discs' playlists — every one of 15 minutes or more, numbered on across the discs — and
          the {data.ticked} ticked episode{data.ticked === 1 ? '' : 's'} taken by those numbers. An extra that long before an
          episode shifts the numbers: the episode check marks such files as wrong episodes.
        </p>
      )}
      {adjustable && !data.disc_image ? (
        <AdjustTable files={files.filter((file) => file.why !== 'not a video')} targets={targets} picks={picks} twice={twice} onPick={onPick!} />
      ) : (
        <>
      {!data.disc_image && (
        <div className='flex flex-wrap items-center gap-1.5 text-xs'>
          {replacing.length ? (
            <>
              {data.covered! - (data.filled ?? 0) > 0 && <StatusTag variant='success'>Replaces {data.covered! - (data.filled ?? 0)}</StatusTag>}
              {(data.filled ?? 0) > 0 && <StatusTag variant='info'>Adds {data.filled}</StatusTag>}
              <span className='text-muted-foreground'>of the {data.ticked} ticked episode{data.ticked === 1 ? '' : 's'}</span>
              {(data.uncovered?.length ?? 0) > 0 && <StatusTag variant='warning' title={data.uncovered!.join(', ')}>Not in it: {data.uncovered!.length}</StatusTag>}
            </>
          ) : (
            <span className='text-warning'>None of its files is one of the ticked episodes: nothing would be taken.</span>
          )}
        </div>
      )}
      {/* What it takes, a row each: the episode, the torrent's file, the library file it replaces or fills.
          Fills the dialog (80% of the window); what it leaves out is folded away below. */}
      {replacing.length > 0 && (
        <div className='min-h-40 flex-1 overflow-y-auto rounded-item border border-border/60'>
          <table className='w-full table-fixed text-xs'>
            <colgroup>
              <col className='w-20' />
              <col />
              <col className='w-6' />
              <col />
              <col className='w-20' />
            </colgroup>
            <thead className='sticky top-0 bg-[var(--card)] text-left text-muted-foreground'>
              <tr className='border-b border-border/60'>
                <th className='px-2 py-1.5 font-medium'>Episode</th>
                <th className='px-2 py-1.5 font-medium'>In the torrent</th>
                <th />
                <th className='px-2 py-1.5 font-medium'>In the library</th>
                <th className='px-2 py-1.5 text-right font-medium'>Size</th>
              </tr>
            </thead>
            <tbody>
              {replacing.map((file) => (
                <tr key={file.path} className='border-b border-border/40 last:border-0 hover:bg-control-hover'>
                  <td className='px-2 py-1'><StatusTag variant={file.fills ? 'info' : 'success'}>{episodeCode(file)}</StatusTag></td>
                  <td className='truncate px-2 py-1 font-mono text-foreground' title={file.path}>{file.name}</td>
                  <td className='text-center text-muted-foreground'>→</td>
                  <td className='truncate px-2 py-1 text-foreground' title={file.replaces ?? ''}>
                    {file.replaces}{file.fills && <span className='text-muted-foreground'> (new)</span>}
                  </td>
                  <td className='px-2 py-1 text-right font-mono tabular-nums text-muted-foreground'>{formatBytes(file.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
        </>
      )}
      <LeftOut files={files.filter((file) => (adjustable ? file.why === 'not a video' : !file.replaces))} />
    </div>
  );
}

/** The episode a taken file is: the library file's SxxEyy, else the torrent file's own number. */
function episodeCode(file: { replaces: string | null; episode?: number | string | null; name: string }): string {
  const code = /S\d{1,2}E\d{1,4}/i.exec(file.replaces ?? '') ?? /S\d{1,2}E\d{1,4}/i.exec(file.name);
  return code ? code[0].toUpperCase() : file.episode != null ? `E${file.episode}` : '—';
}

/** The torrent's files it does not take, folded away: how many, and why, grouped. */
function LeftOut({ files }: { files: Array<{ path: string; name: string; size: number; why?: string }> }) {
  if (!files.length) return null;
  const reasons = new Map<string, typeof files>();
  for (const file of files) {
    const why = file.why || 'left out';
    reasons.set(why, [...(reasons.get(why) ?? []), file]);
  }
  return (
    <details className='text-xs text-muted-foreground'>
      <summary className='cursor-pointer select-none hover:text-foreground'>
        {files.length} other file{files.length === 1 ? '' : 's'} left out —{' '}
        {[...reasons.entries()].map(([why, rows]) => `${rows.length} ${why}`).join(' · ')}
      </summary>
      <ul className='mt-1.5 flex max-h-48 flex-col gap-0.5 overflow-y-auto'>
        {files.map((file) => (
          <li key={file.path} className='flex gap-3'>
            <span className='min-w-0 flex-1 truncate font-mono' title={file.path}>{file.name}</span>
            <span className='shrink-0'>{file.why}</span>
            <span className='w-16 shrink-0 text-right font-mono tabular-nums'>{formatBytes(file.size)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The matching, adjustable: every video of the torrent, taken or not, and the episode it is -- preset to the
 *  automatic match, every episode of the ticked season to pick from (on disk or not). */
/**
 * Which episode each of a torrent's files becomes: the one matching table of every Replace (the magnet
 * dialog, the German dubs' batch check). Two sides: the torrent's file, and the library's episode it is --
 * picked by title, the file it replaces named under the pick (or "new" when the library has none). A tick
 * takes the file or leaves it out.
 */
/** The episode a torrent file's name says it is ("S01E42", else "E05"), shown before the name. */
function episodeTag(name: string, episode?: unknown): string | null {
  const marked = /S\d{1,2}E\d{1,4}/i.exec(name);
  if (marked) return marked[0].toUpperCase();
  return typeof episode === 'number' ? 'E' + String(episode).padStart(2, '0') : null;
}

const NONE = '';

/**
 * A release's files and the library episode each becomes: one row per file -- what its name says, then the
 * episode it is taken for, picked from the library's episodes by title. A "new" or "German" tag marks the
 * exceptions; everything else is plain. The full names are on hover.
 */
export function AdjustTable({ files, targets, picks, twice, onPick, bare = false }: {
  files: Array<{ path: string; name: string; size: number; episode?: unknown }>;
  targets: MagnetTarget[];
  picks: Record<string, Pick>;
  twice: Set<string>;
  onPick: (file: string, pick: Partial<Pick>) => void;
  /** Rows only, inside a list of its caller's (the German dubs batch). */
  bare?: boolean;
}) {
  const byKey = useMemo(() => new Map(targets.map((target) => [target.key, target])), [targets]);
  const items = useMemo(() => [
    { value: NONE, label: 'Not taken' },
    ...targets.map((target) => ({ value: target.key, label: target.label + (target.title ? ' · ' + target.title : '') })),
  ], [targets]);
  // In episode order, to be read down at a glance.
  const rows = useMemo(() => [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })), [files]);
  const taken = files.filter((file) => picks[file.path]?.on && picks[file.path]?.target);
  const german = taken.filter((file) => byKey.get(picks[file.path].target)?.german).length;
  return (
    <>
      <div className={bare ? '' : 'min-h-0 flex-1 overflow-y-auto rounded-item border border-border/60'}>
        {rows.map((file) => {
          const pick = picks[file.path] ?? { on: false, target: '' };
          const target = pick.on ? byKey.get(pick.target) : undefined;
          const clash = pick.on && twice.has(pick.target);
          const tag = episodeTag(file.name, file.episode);
          return (
            <div key={file.path} className={'flex items-center gap-2.5 px-2 py-1 text-xs ' + (bare ? '' : 'border-b border-border/40 last:border-0 ') + (pick.on ? '' : 'opacity-55')}>
              <Checkbox checked={pick.on} onCheckedChange={(next) => onPick(file.path, { on: Boolean(next) })} aria-label={'Take ' + file.name} />
              <div className='flex min-w-0 flex-1 items-baseline gap-2' title={file.path}>
                {tag && <span className='w-14 shrink-0 font-mono font-medium text-foreground'>{tag}</span>}
                <span className='truncate font-mono text-muted-foreground'>{file.name}</span>
              </div>
              <span className='shrink-0 text-muted-foreground'>→</span>
              <div className='flex w-[min(45%,24rem)] shrink-0 items-center gap-1.5'>
                <Select
                  items={items}
                  value={pick.on ? pick.target : NONE}
                  onValueChange={(value) => onPick(file.path, { target: value ?? NONE, on: Boolean(value) })}
                >
                  <SelectTrigger size='sm' className={'min-w-0 flex-1 ' + (clash ? 'border-destructive text-destructive' : '')} aria-label={'Episode of ' + file.name} title={target?.file ?? ''}>
                    <SelectValue className='truncate' />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {items.map((item) => {
                        const option = byKey.get(item.value);
                        return (
                          <SelectItem key={item.value || 'none'} value={item.value}>
                            <span className='truncate'>{item.label}</span>
                            {option && !option.file && <span className='ml-auto pl-2 text-[0.68rem] text-info'>new</span>}
                            {option?.german && <span className='ml-auto pl-2 text-[0.68rem] text-warning'>German</span>}
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                {target && !target.file && <StatusTag variant='info'>new</StatusTag>}
                {target?.german && <StatusTag variant='warning' title='This episode has German audio now'>German</StatusTag>}
              </div>
            </div>
          );
        })}
      </div>
      {(twice.size > 0 || german > 0 || taken.length < files.length) && (
        <p className='text-[0.7rem] text-muted-foreground'>
          {taken.length} of {files.length} taken
          {german > 0 && <span className='text-warning'> · {german} with German audio replaced</span>}
          {twice.size > 0 && <span className='text-destructive'> · an episode is picked twice</span>}
        </p>
      )}
    </>
  );
}

import { usePolled } from '@/lib/polling';
import { createPortal } from 'react-dom';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Download, ExternalLink, HardDrive, Magnet, RefreshCw, Search, Trash2 } from '@/icons';
import { toast } from '@/lib/toast';
import {
  api,
  type DirectDownloadBody,
  type DirectRelease,
  type DirectSearch,
  type DirectTarget,
  type FollowDetail,
  type FollowEpisode,
  type FollowPreview,
  type FollowQuality,
  type FollowRoots,
  type FollowState,
  type MovieReleases,
} from '@/lib/api';
import { codecName, formatBytes, timeAgo } from '@/lib/utils';
import { StatusTag, type StatusVariant } from '@/components/status-tag';
import { Button } from '@zonsh/ui';
import { Checkbox } from '@zonsh/ui';
import { cn } from '@zonsh/ui';
import { Seeds } from '@/components/find/find-bar';
import { SelectionBar } from '@/components/selection-bar';
import { MagnetReplaceDialog } from '@/components/MagnetReplaceDialog';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@zonsh/ui';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { Tabs, TabsList, TabsPanel, TabsTab, ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { DialogSearch } from '@/components/find/dialog-search';

const QUALITIES: FollowQuality[] = ['2160p', '1080p', '720p', '480p'];
const QUALITY_ITEMS = QUALITIES.map((value) => ({ value, label: value }));

const STATE_LABEL: Record<FollowState, string> = {
  german: 'German',
  english: 'English',
  downloading: 'Downloading',
  missing: 'Missing',
  upcoming: 'Not aired',
};
const STATE_VARIANT: Record<FollowState, StatusVariant> = {
  german: 'success',
  english: 'info',
  downloading: 'torrent',
  missing: 'warning',
  upcoming: 'muted',
};

const code = (season: number, episode?: number | null) =>
  'S' + String(season).padStart(2, '0') + (episode ? 'E' + String(episode).padStart(2, '0') : '');

function FolderSelect({ label, value, targets, onChange }: { label: string; value: string | undefined; targets: DirectTarget[]; onChange: (root: string) => void }) {
  const items = targets.map((row) => ({ value: row.root, label: row.label.replace(' · ', ', ') }));
  return (
    <label className='flex min-w-0 flex-col gap-1 text-13 text-muted-foreground'>
      {label}
      <Select items={items} value={value ?? ''} onValueChange={(next) => next && onChange(next)}>
        <SelectTrigger className='w-full min-w-0' aria-label={label}><SelectValue placeholder='Pick a folder' /></SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {targets.map((row) => (
              <SelectItem key={row.root} value={row.root} disabled={!row.exists}>{row.label.replace(' · ', ', ')} <span className='font-mono text-12 text-muted-foreground'>{row.root}</span></SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </label>
  );
}

function QualitySelect({ value, onChange }: { value: FollowQuality; onChange: (value: FollowQuality) => void }) {
  return (
    <label className='flex flex-col gap-1 text-13 text-muted-foreground'>
      Quality
      <Select items={QUALITY_ITEMS} value={value} onValueChange={(next) => next && onChange(next as FollowQuality)}>
        <SelectTrigger className='w-28' aria-label='Quality'><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectGroup>{QUALITY_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup>
        </SelectContent>
      </Select>
    </label>
  );
}

/**
 * Following a show in English: its seasons and episodes, what the library has,
 * an estimate of what downloading the rest takes, and the two folders it goes to.
 */
export function FollowPanel({ tmdbId, onChange }: { tmdbId: number; onChange?: () => void }) {
  const [quality, setQuality] = useState<FollowQuality>('1080p');
  const [preview, setPreview] = useState<FollowPreview | null>(null);
  const [tries, setTries] = useState(0);
  const [loading, setLoading] = useState(true);
  const [roots, setRoots] = useState<FollowRoots>({});
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.followPreview(tmdbId, quality)
      .then((answer) => {
        if (cancelled) return;
        setPreview(answer);
        setRoots((old) => (old.German && old.English ? old : answer.roots));
        if (answer.followed && answer.followed.quality !== quality && !preview) setQuality(answer.followed.quality);
      })
      .catch((error: any) => !cancelled && toast.error(error.message))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tmdbId, quality, tries]);

  const targets = preview?.targets ?? [];
  const byLanguage = (language: string) => targets.filter((row) => row.language === language);

  async function save() {
    if (!roots.German || !roots.English) return;
    setBusy(true);
    try {
      const row = await api.follow({ tmdb_id: tmdbId, quality, root_german: roots.German, root_english: roots.English });
      toast.success(preview?.followed ? 'Saved' : `Following ${preview?.title} — the first downloads start in a moment`);
      // The answer is all that changed: asking for the preview again would search the indexers once more.
      setPreview((old) => (old ? { ...old, followed: row, roots: row.roots } : old));
      onChange?.();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    try {
      await api.unfollow(tmdbId);
      toast.success('No longer followed; the files stay');
      onChange?.();
      setPreview(await api.followPreview(tmdbId, quality));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  if (loading && !preview) {
    return (
      <p className='flex items-center gap-2 py-6 text-13 text-muted-foreground'><Spinner className='size-4' /> Counting episodes and releases</p>
    );
  }
  if (!preview) return <p className='flex items-center gap-2 text-13 text-destructive'>The indexers did not answer. <Button size='sm' variant='secondary' onClick={() => setTries((n) => n + 1)}>Again</Button></p>;
  const { counts, estimate } = preview;
  const toGet = counts.missing;
  const stored = preview.followed;
  const changed = !!stored && (stored.quality !== quality || stored.roots.German !== roots.German || stored.roots.English !== roots.English);

  const held = counts.german + counts.english;
  return (
    // As tall as what it holds, so its dialog scrolls and not the table in it, and the foot stays in view.
    <div className='flex flex-1 flex-col gap-4'>
      <div className='flex flex-wrap items-end gap-x-10 gap-y-3'>
        <Figure value={toGet} of='to download' note={`≈ ${formatBytes(estimate.bytes)}, ${formatBytes(estimate.per_episode)} each`} title={estimate.basis === 'releases' ? `From ${estimate.samples} ${quality} releases` : 'From the running time: too few releases to go by'} strong />
        <Figure value={held} of={`of ${counts.aired} held`} note={`${counts.german} German, ${counts.english} English${counts.downloading ? `, ${counts.downloading} coming` : ''}`} />
        <Figure value={preview.seasons.length} of={preview.seasons.length === 1 ? 'season' : 'seasons'} note={`${counts.episodes} episodes${preview.status ? `, ${preview.status.toLowerCase()}` : ''}`} />
      </div>
      {preview.problem && <p className='text-13 text-warning'>{preview.problem}</p>}

      <div className='grid gap-3 sm:grid-cols-[auto_1fr_1fr]'>
        <QualitySelect value={quality} onChange={setQuality} />
        <FolderSelect label='German audio goes to' value={roots.German} targets={byLanguage('German')} onChange={(root) => setRoots((old) => ({ ...old, German: root }))} />
        <FolderSelect label='English only goes to' value={roots.English} targets={byLanguage('English')} onChange={(root) => setRoots((old) => ({ ...old, English: root }))} />
      </div>

      <Table variant='plain' size='sm' className='max-sm:[&_:is(th,td):not(:first-child)]:pl-1.5 max-sm:[&_:is(th,td):not(:last-child)]:pr-1.5' containerProps={{ className: 'mx-0 w-full shrink-0' }}>
        <TableHeader>
          <TableRow>
            <TableHead className='w-full'>Season</TableHead>
            <TableHead numeric>Episodes</TableHead>
            <TableHead numeric>German</TableHead>
            <TableHead numeric>English</TableHead>
            <TableHead numeric>To download</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {preview.seasons.map((row) => (
            <TableRow key={row.season}>
              <TableCell className='py-1 font-mono'>{code(row.season)}</TableCell>
              <TableCell numeric className='py-1 text-muted-foreground'>{row.aired < row.episodes ? `${row.aired}/${row.episodes}` : row.episodes}</TableCell>
              <TableCell numeric className='py-1'>{row.german || '–'}</TableCell>
              <TableCell numeric className='py-1'>{row.english || '–'}</TableCell>
              <TableCell numeric className={cn('py-1', row.missing > 0 && 'font-semibold text-brand')}>{row.missing || '–'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <div className='sticky bottom-0 mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-border bg-popover pt-3'>
        {stored ? (
          <>
            <span className='mr-auto flex items-center gap-1.5 text-13 text-success'><Check className='size-3.5' /> Followed</span>
            <Button variant='ghost' onClick={stop} disabled={busy} title='The files stay'><Trash2 data-icon='inline-start' /> Unfollow</Button>
            {changed && <Button variant='secondary' onClick={save} disabled={busy || loading || !roots.German || !roots.English}>{busy && <Spinner />} Save</Button>}
            <Button onClick={() => navigate(`/mas/library?follow=${tmdbId}`)}><HardDrive data-icon='inline-start' /> Open in library</Button>
          </>
        ) : (
          <Button onClick={save} disabled={busy || loading || !roots.German || !roots.English} title='New episodes come as they air; German replaces English once there is one'>
            {busy ? <Spinner /> : <Download data-icon='inline-start' />}
            {toGet ? `Follow and download ${toGet}` : 'Follow'}
          </Button>
        )}
      </div>
    </div>
  );
}

function Figure({ value, of, note, title, strong = false }: { value: number; of: string; note: string; title?: string; strong?: boolean }) {
  return (
    <div className='flex flex-col' title={title}>
      <span className='flex items-baseline gap-2'>
        <span className={cn('font-display text-28 leading-none tabular-nums', strong && value > 0 && 'text-brand')}>{value.toLocaleString('en')}</span>
        <span className='text-13'>{of}</span>
      </span>
      <span className='mt-1 font-mono text-12 text-muted-foreground'>{note}</span>
    </div>
  );
}

/** A film's releases, the best first: one click downloads it into the German or English folder by its audio. */
export function MovieTorrentPanel({ tmdbId }: { tmdbId: number }) {
  const [quality, setQuality] = useState<FollowQuality>('1080p');
  const [answer, setAnswer] = useState<MovieReleases | null>(null);
  const [tries, setTries] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.movieReleases(tmdbId, quality)
      .then((result) => !cancelled && setAnswer(result))
      .catch((error: any) => !cancelled && toast.error(error.message))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [tmdbId, quality, tries]);

  async function download(row: DirectRelease) {
    if (!answer) return;
    setBusy(row.id);
    try {
      const job = await api.directDownload({
        id: row.id, kind: 'movie', root: 'by-language', title: answer.title, year: answer.year, season: null,
        names: answer.german_title ? [answer.german_title] : [],
      });
      toast.success(job.status === 'duplicate' ? 'Already queued' : `Downloading ${row.title}`);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(null);
    }
  }

  const held = answer ? [...answer.held.German.map((path) => ['German', path]), ...answer.held.English.map((path) => ['English', path])] : [];

  // The one to take stands first.
  const rows = [...(answer?.items ?? [])].sort((a, b) => Number(b.id === answer?.best) - Number(a.id === answer?.best)).slice(0, 25);
  return (
    <div className='flex flex-col gap-3'>
      <div className='flex flex-wrap items-center gap-x-6 gap-y-2'>
        <ToggleGroup<FollowQuality> aria-label='Quality' value={[quality]} onValueChange={(values) => values[0] && setQuality(values[0])}>
          {QUALITIES.map((value) => <ToggleGroupItem<FollowQuality> key={value} value={value}>{value}</ToggleGroupItem>)}
        </ToggleGroup>
        {loading && <Spinner className='size-4' />}
        {held.map(([language, path]) => (
          <span key={path} className='flex min-w-0 items-center gap-2 text-13' title={path}>
            Have it in <StatusTag variant={language === 'German' ? 'success' : 'info'}>{language}</StatusTag>
          </span>
        ))}
      </div>
      {loading && !answer ? <p className='text-13 text-muted-foreground'>Asking every indexer</p>
        : !answer ? <p className='flex items-center gap-2 text-13 text-destructive'>The indexers did not answer. <Button size='sm' variant='secondary' onClick={() => setTries((n) => n + 1)}>Again</Button></p>
        : answer.items.length === 0 ? <p className='py-4 text-13 text-muted-foreground'>{answer.problem ?? `None of ${answer.found} releases is this film.`}</p>
          : <ReleaseTable rows={rows} best={answer.best ?? null} busy={busy} onDownload={download} />}
    </div>
  );
}

const picture = (row: DirectRelease) => [row.resolution, row.source, codecName(row.codec)].filter(Boolean).join(' ');

/** Releases to take one of; the best is lit and has the filled button. German audio goes into the German folder, English into the other. */
function ReleaseTable({ rows, best, busy, onDownload }: { rows: (DirectRelease & { german?: boolean; fits?: boolean })[]; best: string | null; busy: string | null; onDownload: (row: DirectRelease) => void }) {
  return (
    <Table variant='plain' size='sm' containerProps={{ className: 'mx-0 w-full' }}>
      <TableHeader>
        <TableRow>
          <TableHead className='w-full'>Release</TableHead>
          <TableHead className='max-md:hidden'>Picture</TableHead>
          <TableHead numeric className='max-md:hidden'>Size</TableHead>
          <TableHead numeric>Seeds</TableHead>
          <TableHead className='max-lg:hidden'>Indexer</TableHead>
          <TableHead><span className='sr-only'>Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id} className={cn('data-row', row.id === best && 'bg-raised', row.fits === false && 'opacity-55')}>
            <TableCell className='max-w-0 py-1.5'>
              <span className='flex items-center gap-2'>
                <span className='truncate font-medium text-foreground' title={row.title}>{row.title}</span>
                {row.languages.includes('German') && <StatusTag variant='success' className='max-md:hidden'>German</StatusTag>}
              </span>
              <span className='block truncate font-mono text-12 text-muted-foreground md:hidden'>
                {row.languages.includes('German') && <span className='mr-1.5 font-semibold text-success'>German</span>}{[picture(row), formatBytes(row.size_bytes)].filter(Boolean).join(', ')}
              </span>
            </TableCell>
            <TableCell className='whitespace-nowrap py-1.5 font-mono text-13 max-md:hidden'>{picture(row) || <span className='text-muted-foreground'>–</span>}</TableCell>
            <TableCell numeric className='whitespace-nowrap py-1.5 max-md:hidden'>{formatBytes(row.size_bytes)}</TableCell>
            <TableCell numeric className='py-1.5'><Seeds count={row.seeders} /></TableCell>
            <TableCell className='whitespace-nowrap py-1.5 text-13 text-muted-foreground max-lg:hidden'>{row.indexer}</TableCell>
            <TableCell className='py-1'>
              <div className='flex items-center justify-end gap-0.5'>
                {row.id === best
                  ? <Button size='sm' className='max-sm:w-(--control-h-sm) max-sm:px-0' aria-label={'Download ' + row.title} onClick={() => onDownload(row)} disabled={busy !== null}>{busy === row.id ? <Spinner /> : <Download />} <span className='max-sm:hidden'>Download</span></Button>
                  : <Button size='icon-sm' variant='ghost' aria-label={'Download ' + row.title} title='Download' onClick={() => onDownload(row)} disabled={busy !== null}>{busy === row.id ? <Spinner /> : <Download />}</Button>}
                <Button size='icon-sm' variant='ghost' className='max-sm:hidden' aria-label='On the indexer' title='On the indexer' disabled={!row.info_url} nativeButton={false} render={<a href={row.info_url ?? undefined} target='_blank' rel='noreferrer' />}><ExternalLink /></Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** A Prowlarr search for one episode or season of a followed show; the release picked is filed by language. */
export function TorrentPickerDialog({ open, onClose, query, download, title }: {
  open: boolean;
  onClose: () => void;
  query: string;
  download: Omit<DirectDownloadBody, 'id'>;
  title: string;
}) {
  const [draft, setDraft] = useState(query);
  const [result, setResult] = useState<DirectSearch | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  async function search(text: string) {
    if (!text.trim()) return;
    setLoading(true);
    try {
      setResult(await api.directSearch(text.trim(), 'show', { minSeeders: 1 }));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setDraft(query);
    setResult(null);
    void search(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query]);

  const rows = useMemo(() => {
    const items = result?.items ?? [];
    // German first, then seeders: the order the automation picks in.
    return [...items].sort((a, b) => Number(b.languages.includes('German')) - Number(a.languages.includes('German')) || b.seeders - a.seeders);
  }, [result]);

  async function pick(row: DirectRelease) {
    setBusy(row.id);
    try {
      const job = await api.directDownload({ ...download, id: row.id });
      toast.success(job.status === 'duplicate' ? 'Already queued' : `Downloading ${row.title}`);
      onClose();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size='lg' className='max-w-6xl'>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <DialogBody className='flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto'>
          <DialogSearch label='Search torrents' value={draft} onChange={setDraft} busy={loading} onSearch={() => void search(draft)} />
          {loading && !result ? <p className='py-4 text-13 text-muted-foreground'>Asking every indexer</p>
            : result && rows.length === 0 ? <p className='py-4 text-13 text-muted-foreground'>{result.problem ?? 'Nothing found'}</p>
              : <ReleaseTable rows={rows.slice(0, 40)} best={rows[0]?.id ?? null} busy={busy} onDownload={pick} />}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A followed show's episodes by season. ``actions``: an element (the drawer header's button row)
 * its Search season / Look now / Settings buttons are drawn into, beside Artwork and TMDB.
 */
export function FollowedShowView({ tmdbId, onChanged, actions, cardKey }: { tmdbId: number; onChanged?: () => void; actions?: HTMLElement | null; cardKey?: string | null }) {
  const [tab, setTab] = useState<string | null>(null);
  // Files ticked for Replace with magnet link (only with the library card they are on).
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [magnetOpen, setMagnetOpen] = useState(false);
  const [picker, setPicker] = useState<{ query: string; title: string; season: number; episodes: string[] } | null>(null);
  const [settings, setSettings] = useState(false);

  const [detail, , load] = usePolled<FollowDetail>(() => api.followDetail(tmdbId), 30_000, [tmdbId]);

  async function lookNow() {
    try {
      await api.followRun(tmdbId);
      toast.success('Looking for the missing episodes now');
      window.setTimeout(() => void load(), 15_000);
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  const seasons = useMemo(() => [...new Set((detail?.episodes ?? []).map((row) => row.season))].sort((a, b) => a - b), [detail]);
  if (!detail) return <div className='flex min-h-40 items-center justify-center'><Spinner /></div>;
  const show = detail.show;
  const current = tab && seasons.map(String).includes(tab) ? Number(tab) : (seasons.find((season) => season > 0) ?? seasons[0]);
  function pick(paths: string[], on: boolean) {
    setPicked((before) => {
      const next = new Set(before);
      for (const path of paths) {
        if (on) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }
  const tick = cardKey ? (paths: string[], label: string) => (
    <Checkbox
      nativeButton
      render={<button type='button' />}
      className='align-middle'
      aria-label={label}
      checked={paths.length > 0 && paths.every((path) => picked.has(path))}
      indeterminate={paths.some((path) => picked.has(path)) && !paths.every((path) => picked.has(path))}
      onCheckedChange={(on) => pick(paths, on)}
    />
  ) : null;

  function searchFor(season: number, episode?: number) {
    const wanted = detail!.episodes
      .filter((row) => row.season === season && (episode ? row.episode === episode : row.state === 'missing' || row.state === 'english'))
      .map((row) => code(row.season, row.episode));
    setPicker({
      query: `${show.title} ${code(season, episode)}`,
      title: `${show.title} ${code(season, episode)}`,
      season,
      episodes: wanted,
    });
  }

  function lastSearch(season: number) {
    const rows = Object.entries(detail!.searches).filter(([key]) => key.startsWith(code(season)));
    if (!rows.length) return null;
    const [key, last] = rows.sort((a, b) => b[1].at - a[1].at)[0];
    return `${key} searched ${timeAgo(last.at)}: ${last.found ? (last.held ? `${last.release} , held: ${last.held}` : last.release) : 'nothing found'}`;
  }

  return (
    <div className='flex min-h-0 flex-1 flex-col gap-3'>
      {/* Each episode row says its language and quality, so no summary of them here; the buttons
          sit in the drawer's header, beside Artwork and TMDB. */}
      {actions && createPortal(
        <>
          {current !== undefined && current > 0 && (() => {
            const open = detail.episodes.filter((row) => row.season === current && (row.state === 'missing' || row.state === 'english')).length;
            return (
              <Button
                size='sm'
                variant='secondary'
                onClick={() => searchFor(current)}
                disabled={open === 0}
                title={lastSearch(current) ?? `Search for a release of season ${current}: its missing episodes, or better copies of the English ones`}
              >
                <Search data-icon='inline-start' /> Season {current}
              </Button>
            );
          })()}
          <Button size='sm' variant='secondary' onClick={lookNow} title='Look for the missing episodes now'><RefreshCw data-icon='inline-start' /> Look now</Button>
          <Button size='sm' variant='ghost' onClick={() => setSettings(true)}>Follow settings</Button>
        </>,
        actions,
      )}
      {detail.active.length > 0 && (
        <ul className='flex flex-col gap-1 border-t border-border pt-2 font-mono text-13'>
          {detail.active.map((job) => (
            <li key={job.id} className='flex items-center gap-2'>
              <StatusTag variant='torrent'>{job.status}</StatusTag>
              <span className='truncate text-muted-foreground' title={job.release}>{job.release}</span>
            </li>
          ))}
        </ul>
      )}
      {detail.failed.length > 0 && (
        <ul className='flex flex-col gap-1 border-t border-border pt-2 font-mono text-13'>
          {detail.failed.map((job) => (
            <li key={job.id} className='flex items-center gap-2'>
              <StatusTag variant='destructive'>failed</StatusTag>
              <span className='min-w-0 truncate text-muted-foreground' title={job.release}>{job.release}</span>
              {job.reason && <span className='ml-auto shrink-0 truncate text-muted-foreground/70' title={job.reason}>{job.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      {seasons.length === 0 ? (
        <p className='text-13 text-muted-foreground'>TMDB lists no episodes.</p>
      ) : (
        <Tabs key={tmdbId} value={String(current)} onValueChange={(value) => setTab(String(value))} className='flex min-h-0 flex-1 flex-col gap-3'>
          <TabsList className='h-auto max-w-full flex-wrap'>
            {seasons.map((season) => (
              <TabsTab key={season} value={String(season)}>{season === 0 ? 'Specials' : 'Season ' + season}</TabsTab>
            ))}
          </TabsList>
          {seasons.map((season) => {
            const rows = detail.episodes.filter((row) => row.season === season);
            const files = [...new Set(rows.flatMap((row) => row.paths))];
            return (
              <TabsPanel key={season} value={String(season)} className='flex min-h-0 flex-1 flex-col gap-2'>
                {tick && files.length > 0 && (
                  <label className='flex items-center gap-2 text-13 text-muted-foreground'>{tick(files, 'Select every file of this season')} All</label>
                )}
                <table className='w-full border-collapse text-13'>
                  <tbody>
                    {rows.map((row) => (
                      <EpisodeRow
                        key={`${row.season}:${row.episode}`}
                        row={row}
                        onSearch={() => searchFor(row.season, row.episode)}
                        tick={tick && row.paths.length ? tick(row.paths, `Select ${code(row.season, row.episode)}`) : null}
                      />
                    ))}
                  </tbody>
                </table>
              </TabsPanel>
            );
          })}
        </Tabs>
      )}
      <TorrentPickerDialog
        open={picker !== null}
        onClose={() => { setPicker(null); window.setTimeout(() => void load(), 3000); }}
        query={picker?.query ?? ''}
        title={picker?.title ?? ''}
        download={{
          kind: 'show', root: 'by-language', title: show.title, year: show.year, season: picker?.season ?? null,
          follow: show.tmdb_id, episodes: picker?.episodes ?? [], names: show.names,
        }}
      />
      <SelectionBar count={picked.size} noun='file' onClear={() => setPicked(new Set())}>
        <Button size='sm' onClick={() => setMagnetOpen(true)}><Magnet data-icon='inline-start' /> Replace with a torrent</Button>
      </SelectionBar>
      <MagnetReplaceDialog
        open={magnetOpen}
        count={picked.size}
        what='file'
        paths={[...picked]}
        scope='show'
        onClose={() => setMagnetOpen(false)}
        onSubmit={async (magnet) => {
          if (!cardKey) return { ok: false };
          try {
            await api.masReplaceMagnet('show', cardKey, [...picked], magnet);
            toast.success(`${show.title}: the torrent is queued; each file it brings replaces the selected one of its episode`);
            setPicked(new Set());
            window.setTimeout(() => void load(), 3000);
            return { ok: true };
          } catch (error: any) {
            toast.error(error.message);
            return { ok: false };
          }
        }}
      />
      <Dialog open={settings} onOpenChange={setSettings}>
        <DialogContent size='lg' className='max-w-4xl'>
          <DialogHeader><DialogTitle>{show.title}</DialogTitle></DialogHeader>
          <DialogBody className='flex min-h-0 flex-1 flex-col overflow-y-auto'>
            <FollowPanel tmdbId={tmdbId} onChange={() => { void load(); onChanged?.(); }} />
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function EpisodeRow({ row, onSearch, tick }: { row: FollowEpisode; onSearch: () => void; tick?: React.ReactNode }) {
  const file = row.paths[0]?.split('/').pop();
  return (
    <tr className='h-8 shadow-line hover:bg-raised'>
      <td className='w-7 pr-1'>{tick}</td>
      <td className='w-8 pr-2.5 text-right font-mono text-foreground-soft'>{row.episode}</td>
      <td className='max-w-0 pr-3' title={row.paths[0]}>
        <span className='flex items-baseline gap-3'>
          <span className={cn('truncate', row.state === 'upcoming' && 'text-muted-foreground')}>{row.name || file || 'Episode ' + row.episode}</span>
          {!file && row.aired && <span className='shrink-0 font-mono text-12 text-muted-foreground'>{row.aired}</span>}
        </span>
      </td>
      <td className='w-16 pl-3 text-right font-mono text-13 text-foreground-soft'>{row.quality ?? ''}</td>
      <td className='w-40 pl-3 text-right'>
        <span className='inline-flex items-center gap-1.5'>
          {row.state === 'english' && row.english_subs === false && (
            <StatusTag variant='warning' title='English audio without English subtitles: a release that has them is looked for'>No subtitles</StatusTag>
          )}
          <StatusTag variant={STATE_VARIANT[row.state]}>{STATE_LABEL[row.state]}</StatusTag>
        </span>
      </td>
      <td className='w-9 pl-1 text-right'>
        {(row.state === 'missing' || row.state === 'english') && row.season > 0 && (
          <Button size='icon-sm' variant='ghost' aria-label={row.state === 'english' ? 'Search for a German release' : 'Search for this episode'} title={row.state === 'english' ? 'Search for a German release' : 'Search for this episode'} onClick={onSearch}>
            <Search />
          </Button>
        )}
      </td>
    </tr>
  );
}

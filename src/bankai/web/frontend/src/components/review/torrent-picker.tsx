/** Choosing the HQ torrent a dub is laid under: the candidates and their filters; the queue and the studio both use it. */
import { TorrentLinkField } from '@/components/torrent-link-field';
import { useState } from 'react';
import { Download, ExternalLink, Magnet, Search, Sparkles } from 'lucide-react';
import { type TitleRow, type TorrentCandidate } from '@/lib/api';
import { Button, Input, Spinner, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { StatusTag } from '@/components/status-tag';
import { formatBytes } from '@/lib/utils';

export const QUALITY_ITEMS = [
  { value: '360', label: '360p' },
  { value: '480', label: '480p' },
  { value: '720', label: '720p' },
  { value: '1080', label: '1080p' },
];

export interface TorrentFilters {
  minSeeders: string;
  maxSeeders: string;
  minSizeGib: string;
  maxSizeGib: string;
  magnet: string;
}

export const EMPTY_TORRENT_FILTERS: TorrentFilters = {
  minSeeders: '',
  maxSeeders: '',
  minSizeGib: '',
  maxSizeGib: '',
  magnet: '',
};

export function nullableNumber(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The releases a video can come from: what they must have in one line, a magnet or .torrent instead, and the list.
 * A release outside the rules is marked, not hidden. `onAuto`: let bankai take the best one.
 */
export function TorrentPicker({ filters, onChange, onSearch, onMagnet, onSelect, onAuto, candidates, searching, busy }: {
  filters: TorrentFilters;
  onChange: (next: TorrentFilters) => void;
  onSearch: () => void | Promise<void>;
  onMagnet: (magnet: string) => void | Promise<void>;
  onSelect: (candidate: TorrentCandidate) => void | Promise<void>;
  onAuto?: () => void;
  candidates: TorrentCandidate[];
  searching: boolean;
  /** A choice is on its way. */
  busy: boolean;
}) {
  const [own, setOwn] = useState(false);
  const locked = busy || searching;
  const field = (key: keyof Omit<TorrentFilters, 'magnet'>, label: string, placeholder: string) => (
    <Input
      type='number'
      min='0'
      step={key.includes('Size') ? '0.1' : '1'}
      value={filters[key]}
      onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
      placeholder={placeholder}
      aria-label={label}
      className='w-18'
      size='sm'
    />
  );
  return (
    <div className='flex min-h-0 flex-1 flex-col gap-2.5'>
      <form className='flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground' onSubmit={(event) => { event.preventDefault(); void onSearch(); }}>
        <span className='flex items-center gap-1.5'>Seeds {field('minSeeders', 'Least seeders', 'from')} {field('maxSeeders', 'Most seeders', 'to')}</span>
        <span className='flex items-center gap-1.5'>GB {field('minSizeGib', 'Least size in GB', 'from')} {field('maxSizeGib', 'Most size in GB', 'to')}</span>
        <Button size='sm' variant='secondary' type='submit' disabled={locked}>
          {searching ? <Spinner className='size-3.5' /> : <Search data-icon='inline-start' />} Search
        </Button>
        <span className='flex items-center gap-1.5 md:ml-auto'>
          <Button size='sm' variant='ghost' type='button' aria-expanded={own} onClick={() => setOwn((on) => !on)}><Magnet data-icon='inline-start' /> Magnet or .torrent</Button>
          {onAuto && <Button size='sm' type='button' disabled={busy} onClick={onAuto} title='The best one near the German length, else the one with the most seeds'>{busy ? <Spinner className='size-3.5' /> : <Sparkles data-icon='inline-start' />} Pick for me</Button>}
        </span>
      </form>
      {own && (
        <div className='flex shrink-0 items-start gap-2'>
          <TorrentLinkField className='flex-1' value={filters.magnet} onChange={(magnet) => onChange({ ...filters, magnet })} disabled={locked} />
          <Button onClick={() => onMagnet(filters.magnet)} disabled={locked || !filters.magnet.trim()}><Download data-icon='inline-start' /> Use it</Button>
        </div>
      )}
      {searching && candidates.length === 0 ? (
        <div className='flex flex-1 items-center justify-center py-10'><Spinner /></div>
      ) : candidates.length === 0 ? (
        <div className='flex flex-1 flex-col items-center justify-center gap-2 py-10 text-muted-foreground'>
          <span className='font-kanji text-[56px] text-lifted' aria-hidden='true'>無</span>No release
        </div>
      ) : (
        <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 flex-1 overflow-auto' }} className='min-w-[46rem] table-fixed'>
          <TableHeader className='sticky top-0 z-10 bg-popover'>
            <TableRow>
              <TableHead>Release</TableHead>
              <TableHead numeric className='w-20'>Seeds</TableHead>
              <TableHead numeric className='w-24'>Size</TableHead>
              <TableHead numeric className='w-24'>Length</TableHead>
              <TableHead className='w-36'>Indexer</TableHead>
              <TableHead className='w-28'><span className='sr-only'>Take</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {candidates.map((candidate) => (
              <TableRow key={candidate.id}>
                <TableCell>
                  <span className='flex items-center gap-2'>
                    <span className='truncate font-mono text-foreground' title={candidate.title}>{candidate.title}</span>
                    {!candidate.eligible && <StatusTag variant='warning' title='Outside the quality, size or seeder rules'>outside the rules</StatusTag>}
                  </span>
                </TableCell>
                <TableCell numeric>{candidate.seeders}</TableCell>
                <TableCell numeric>{formatBytes(candidate.size_bytes)}</TableCell>
                <TableCell numeric>{candidate.runtime_seconds ? `${Math.round(candidate.runtime_seconds / 60)} min` : '–'}</TableCell>
                <TableCell className='truncate font-mono text-muted-foreground'>{candidate.indexer || '–'}</TableCell>
                <TableCell>
                  <span className='flex items-center justify-end gap-1'>
                    {candidate.info_url && (
                      <Button size='icon-sm' variant='ghost' nativeButton={false} render={<a href={candidate.info_url} target='_blank' rel='noreferrer' aria-label={`Open ${candidate.title}`} title='Its page' />}><ExternalLink /></Button>
                    )}
                    <Button size='sm' variant='secondary' disabled={busy} onClick={() => onSelect(candidate)}>Take</Button>
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export function titleWithYear(r: TitleRow): string {
  return r.year ? `${r.title} (${r.year})` : r.title;
}

export function torrentContext(r: TitleRow) {
  const match = /S(\d{1,2})E(\d{1,3})/i.exec(r.name || r.title);
  const season = r.season ?? (match ? Number(match[1]) : null);
  const episode = match ? Number(match[2]) : null;
  const seriesTitle = r.series || r.title.replace(/\s*[-–—]?\s*S\d{1,2}E\d{1,3}.*$/i, '').trim();
  if (r.kind === 'episode') {
    return {
      query: `${seriesTitle} S${String(season ?? 1).padStart(2, '0')}E${String(episode ?? 1).padStart(2, '0')}`,
      kind: 'episode' as const,
      seriesTitle,
      season,
      episode,
    };
  }
  return {
    query: titleWithYear(r),
    kind: 'movie' as const,
    seriesTitle: null,
    season: null,
    episode: null,
  };
}

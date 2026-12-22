/** Choosing the HQ torrent a dub is laid under: the candidates and their filters; the queue and the studio both use it. */
import { TorrentLinkField } from '@/components/torrent-link-field';
import { Loader2, RefreshCw, Download, ExternalLink } from 'lucide-react';
import { type TitleRow, type TorrentCandidate } from '@/lib/api';
import { Button } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { StatusTag } from '@/components/status-tag';
import { formatBytes } from '@/lib/utils';
import { cn } from '@zonsh/ui';

export const QUALITY_ITEMS = [
  { value: '360', label: '360p' },
  { value: '480', label: '480p' },
  { value: '720', label: '720p' },
  { value: '1080', label: '1080p' },
];

// zon's Empty, composed the way the old EmptyState took its props.
export function EmptyNote({ icon: Icon, title, description }: { icon: React.ComponentType<{ className?: string }>; title: string; description: string }) {
  return (
    <Empty>
      <EmptyMedia>
        <Icon />
      </EmptyMedia>
      <EmptyTitle>{title}</EmptyTitle>
      <EmptyDescription>{description}</EmptyDescription>
    </Empty>
  );
}

// Truncated cell with a hover tooltip showing the full text. The inner element
// is width-capped so truncation actually happens in an auto-layout table, and
// a native `title` provides the full value on hover (never clipped by the
// table's own overflow container, unlike an absolutely-positioned popover).
function TruncCell({
  text,
  tooltip,
  mono,
  width = '16rem',
}: {
  text: string | null | undefined;
  tooltip?: string | null;
  mono?: boolean;
  width?: string;
}) {
  if (!text) return <span className='text-foreground'>-</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<div className={cn('truncate cursor-default', mono && 'font-mono')} style={{ maxWidth: width }} />}>
        {text}
      </TooltipTrigger>
      <TooltipContent className={cn(mono && 'font-mono')}>{tooltip || text}</TooltipContent>
    </Tooltip>
  );
}

export function TorrentCandidateTable({
  candidates,
  busy,
  onSelect,
}: {
  candidates: TorrentCandidate[];
  busy: boolean;
  onSelect: (candidate: TorrentCandidate) => void | Promise<void>;
}) {
  return (
    <Table variant='plain' size='sm' containerProps={{ className: 'min-h-0 overflow-auto' }} className='min-w-[58rem] table-fixed text-foreground'>
      <TableHeader className='sticky top-0 z-10 bg-(--field-surface)'>
        <TableRow>
          <TableHead className='w-[46%]'>Title</TableHead>
          <TableHead className='w-32'>Policy</TableHead>
          <TableHead numeric className='w-24'>Seeders</TableHead>
          <TableHead numeric className='w-24'>Size</TableHead>
          <TableHead numeric className='w-24'>Length</TableHead>
          <TableHead className='w-36'>Source</TableHead>
          <TableHead numeric className='w-32'>Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {candidates.map((candidate) => (
          <TableRow key={candidate.id}>
            <TableCell className='font-medium text-foreground'><TruncCell text={candidate.title} width='100%' /></TableCell>
            <TableCell>
              <StatusTag variant={candidate.eligible ? 'success' : 'warning'}>{candidate.eligible ? 'Meets policy' : 'Manual override'}</StatusTag>
            </TableCell>
            <TableCell numeric>{candidate.seeders}</TableCell>
            <TableCell numeric>{formatBytes(candidate.size_bytes)}</TableCell>
            <TableCell numeric>{candidate.runtime_seconds ? `${Math.round(candidate.runtime_seconds / 60)} min` : '—'}</TableCell>
            <TableCell><TruncCell text={candidate.indexer} width='8rem' /></TableCell>
            <TableCell className='text-right'>
              <div className='flex items-center justify-end gap-1'>
                {candidate.info_url && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          nativeButton={false}
                          render={<a href={candidate.info_url} target='_blank' rel='noreferrer' aria-label={`Open ${candidate.title} details`} />}
                        />
                      }
                    >
                      <ExternalLink data-icon='inline-start' />
                    </TooltipTrigger>
                    <TooltipContent>Open the indexer description</TooltipContent>
                  </Tooltip>
                )}
                <Button size='sm' variant='secondary' disabled={busy} onClick={() => onSelect(candidate)}>Select</Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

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

export function TorrentPickerTools({
  filters,
  onChange,
  onSearch,
  onMagnet,
  busy,
}: {
  filters: TorrentFilters;
  onChange: (next: TorrentFilters) => void;
  onSearch: () => void | Promise<void>;
  onMagnet: (magnet: string) => void | Promise<void>;
  busy: boolean;
}) {
  const field = (key: keyof Omit<TorrentFilters, 'magnet'>, label: string, placeholder: string) => (
    <label className='flex min-w-0 flex-col gap-1 text-xs text-foreground'>
      {label}
      <Input
        type='number'
        min='0'
        step={key.includes('Size') ? '0.1' : '1'}
        value={filters[key]}
        onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
        placeholder={placeholder}
        size='sm'
      />
    </label>
  );
  return (
    <div className='flex shrink-0 flex-col gap-3 rounded-button surface-container p-3'>
      <div className='grid gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(4,minmax(7rem,1fr))_auto] lg:items-end'>
        {field('minSeeders', 'Min seeders', 'Default')}
        {field('maxSeeders', 'Max seeders', 'Unlimited')}
        {field('minSizeGib', 'Min size (GB)', 'Default')}
        {field('maxSizeGib', 'Max size (GB)', 'Default')}
        <Button size='sm' variant='secondary' onClick={onSearch} disabled={busy}>
          {busy ? <Loader2 data-icon='inline-start' className='animate-spin' /> : <RefreshCw data-icon='inline-start' />}
          Apply
        </Button>
      </div>
      <div className='flex flex-col gap-2 sm:flex-row sm:items-start'>
        <TorrentLinkField
          className='flex-1'
          value={filters.magnet}
          onChange={(magnet) => onChange({ ...filters, magnet })}
          disabled={busy}
        />
        <Button
          variant='secondary'
          onClick={() => onMagnet(filters.magnet)}
          disabled={busy || !filters.magnet.trim()}
        >
          <Download data-icon='inline-start' /> Use torrent
        </Button>
      </div>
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

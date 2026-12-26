import { Fragment, useEffect, useState } from 'react';
import { ChevronRight, RefreshCw } from '@/icons';
import { api, type StorageArea, type StorageUsage, type StorageVolume } from '@/lib/api';
import { formatBytes, timeAgo } from '@/lib/utils';
import { cn } from '@zonsh/ui';
import { Button } from '@zonsh/ui';
import { Section } from '@/components/section';
import { Skeleton } from '@zonsh/ui';
import { Spinner } from '@zonsh/ui';

/** Each area's colour, fixed by what it is (never by its size or place): a library's is its kind's, what is no library is ink. */
const SWATCH: Record<string, string> = {
  anime: 'var(--anime)',
  movies: 'var(--film)',
  shows: 'var(--show)',
  downloads: 'var(--muted-foreground)',
  staging: 'var(--foreground-soft)',
  recycle: 'var(--muted-foreground)',
  state: 'var(--foreground-soft)',
  install: 'var(--foreground-soft)',
  work: 'var(--muted-foreground)',
  manga: 'var(--manga)',
  novels: 'var(--novel)',
};
const OTHER = 'color-mix(in oklab, var(--muted-foreground) 55%, transparent)';

// "movies:/mnt/e/media/movies", a library's other root, takes its library's colour.
const swatchOf = (area: StorageArea) => SWATCH[area.key.split(':')[0]] ?? OTHER;

/** "/mnt/g" reads as "G: drive"; anything else by its path. */
function volumeName(volume: StorageVolume) {
  const drive = /^\/mnt\/([a-z])$/i.exec(volume.path);
  if (drive) return drive[1].toUpperCase() + ':';
  return volume.path === '/' ? 'Linux' : volume.path;
}

const share = (bytes: number, of: number) => (of > 0 ? (bytes / of) * 100 : 0);
const percent = (bytes: number, of: number) => {
  const value = share(bytes, of);
  return value > 0 && value < 0.1 ? '<0.1%' : value.toFixed(1) + '%';
};

type Segment = { key: string; label: string; bytes: number; color: string };

/** One drive: what is free, a bar of what fills it, and opened every area with what it is made of. */
function Volume({ volume, areas }: { volume: StorageVolume; areas: StorageArea[] }) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const segments: Segment[] = [
    ...areas.filter((area) => area.bytes > 0).map((area) => ({ key: area.key, label: area.label, bytes: area.bytes, color: swatchOf(area) })).sort((a, b) => b.bytes - a.bytes),
    ...(volume.other > 0 ? [{ key: 'other', label: 'Other', bytes: volume.other, color: OTHER }] : []),
  ];
  const shown = segments.find((segment) => segment.key === hovered);
  const toggle = (key: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const tight = volume.free / volume.total < 0.05;

  return (
    <div className='border-b border-border py-2'>
      <button type='button' aria-expanded={whole} onClick={() => setWhole((on) => !on)} className='group flex w-full cursor-pointer flex-col gap-1.5 text-left focus-ring'>
        <span className='flex items-baseline gap-2'>
          <span className='w-12 shrink-0 truncate text-14 font-semibold [font-kerning:none]'>{volumeName(volume)}</span>
          <span className={cn('font-mono text-13', tight ? 'text-destructive' : 'text-foreground')}>{formatBytes(volume.free)} free</span>
          <span className='ml-auto min-w-0 truncate pr-0.5 font-mono text-12 text-muted-foreground'>
            {shown ? <><span className='text-foreground'>{shown.label}</span> {formatBytes(shown.bytes)}, {percent(shown.bytes, volume.total)}</> : `of ${formatBytes(volume.total)}`}
          </span>
          <ChevronRight className={cn('size-3.5 shrink-0 self-center text-muted-foreground transition-transform group-hover:text-foreground', whole && 'rotate-90')} />
        </span>
        <span
          className='flex h-2.5 w-full gap-px overflow-hidden bg-track'
          role='img'
          aria-label={segments.map((segment) => `${segment.label} ${formatBytes(segment.bytes)}`).join(', ') + `, free ${formatBytes(volume.free)}`}
          onMouseLeave={() => setHovered(null)}
        >
          {segments.map((segment) => (
            <span
              key={segment.key}
              className={cn('h-full shrink-0 transition-opacity', hovered && hovered !== segment.key && 'opacity-35')}
              style={{ width: share(segment.bytes, volume.total) + '%', minWidth: 2, background: segment.color }}
              onMouseEnter={() => setHovered(segment.key)}
            />
          ))}
        </span>
      </button>
      {/* The layout leaves pictures out below this (anime_layout._IMAGE_RESERVE): said, rather than posters going missing unexplained. */}
      {areas.some((area) => area.key === 'anime') && volume.free < 2 * 1024 ** 3 && <p className='pt-1.5 text-13 text-warning'>Under 2 GiB: anime artwork is held back until there is room.</p>}
      {whole && (
        <div className='flex flex-col pt-1.5'>
          {[...areas].sort((a, b) => b.bytes - a.bytes).map((area) => {
            const expandable = area.parts.length > 0 || area.shared_bytes > 0 || Boolean(area.torrents?.groups.length);
            const isOpen = open.has(area.key);
            return (
              <Fragment key={area.key}>
                <button
                  type='button'
                  disabled={!expandable}
                  onClick={() => toggle(area.key)}
                  onMouseEnter={() => setHovered(area.key)}
                  onMouseLeave={() => setHovered(null)}
                  aria-expanded={expandable ? isOpen : undefined}
                  className='grid grid-cols-[0.6rem_1fr_auto_3.2rem] items-center gap-2 py-0.5 text-left text-13 focus-ring enabled:cursor-pointer enabled:hover:bg-raised'
                >
                  <span className='size-2' style={{ background: swatchOf(area) }} aria-hidden='true' />
                  <span className='truncate' title={area.path}>{area.label}<span className='ml-2 font-mono text-12 text-muted-foreground'>{area.path}</span></span>
                  <span className='font-mono'>{formatBytes(area.bytes)}</span>
                  <span className='text-right font-mono text-muted-foreground'>{percent(area.bytes, volume.total)}</span>
                </button>
                {isOpen && (
                  <div className='mb-1 flex flex-col gap-0.5 py-1 pl-[1.1rem] font-mono text-13'>
                    {area.parts.map((part) => (
                      <div key={part.label} className='grid grid-cols-[1fr_auto_3.2rem] gap-2'>
                        <span className='truncate text-muted-foreground'>{part.label}, {part.files.toLocaleString('en')}</span>
                        <span>{formatBytes(part.bytes)}</span>
                        <span className='text-right text-muted-foreground'>{percent(part.bytes, area.bytes)}</span>
                      </div>
                    ))}
                    {area.shared_bytes > 0 && <p className='text-muted-foreground'>{formatBytes(area.shared_bytes)} shared with the library, no extra space</p>}
                    {(area.torrents?.groups ?? []).map((group) => (
                      <div key={group.label} className='grid grid-cols-[1fr_auto_3.2rem] gap-2'>
                        <span className='truncate text-muted-foreground'>
                          {group.label}, {group.torrents} torrents
                          {/* Unfinished files take their full size from the start: how little of it has arrived. */}
                          {group.downloaded !== undefined && group.downloaded < group.bytes * 0.9 && `, ${formatBytes(group.downloaded)} arrived`}
                        </span>
                        <span>{formatBytes(group.bytes)}</span>
                        <span />
                      </div>
                    ))}
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Every drive bankai uses, and what fills it. */
export function DiskUsage() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    // Asked again while a scan runs, so its result shows when it lands.
    async function poll() {
      try {
        const result = await api.storage();
        if (!alive) return;
        setUsage(result);
        if (result.scanning) timer = window.setTimeout(() => void poll(), 3_000);
      } catch {
        if (alive) timer = window.setTimeout(() => void poll(), 15_000);
      }
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, []);

  async function rescan() {
    await api.refreshStorage();
    setUsage((current) => (current ? { ...current, scanning: true } : current));
    // Follow the scan until it is done.
    const follow = async () => {
      const result = await api.storage();
      setUsage(result);
      if (result.scanning) window.setTimeout(() => void follow(), 3_000);
    };
    window.setTimeout(() => void follow(), 1_500);
  }

  return (
    <Section
      id='storage'
      title='Storage'
      note={usage?.scanned_at ? timeAgo(usage.scanned_at) : undefined}
      actions={(
        <Button size='icon-sm' variant='ghost' aria-label='Scan again' title='Scan again' disabled={!usage || usage.scanning} onClick={() => void rescan()}>
          {usage?.scanning ? <Spinner label='Scanning' /> : <RefreshCw />}
        </Button>
      )}
    >
      <div className='border-t border-border'>
        {!usage || (!usage.scanned_at && usage.scanning)
          ? <Skeleton className='mt-2 h-56' />
          : usage.volumes.map((volume) => <Volume key={volume.path} volume={volume} areas={usage.areas.filter((area) => area.volume === volume.path)} />)}
      </div>
    </Section>
  );
}

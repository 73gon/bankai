import { useState, type ReactNode } from 'react';
import { Film, Tv } from 'lucide-react';
import { cn } from '@zonsh/ui';
import type { DiscoverItem } from '@/lib/api';
import { POSTER_IMG, posterSources } from '@/lib/posters';

/**
 * A title found outside, as a poster with its name under it; one the library has is dimmed and says so. `actions` lie over the poster's foot under the pointer.
 */
export function FoundPoster({ title, poster, kind, facts, have = false, isNew = false, eager = false, priority = false, onClick, label, actions }: {
  title: string;
  poster: string | null;
  kind: string;
  /** The line under the name. */
  facts?: ReactNode;
  have?: boolean;
  isNew?: boolean;
  eager?: boolean;
  priority?: boolean;
  onClick: () => void;
  label?: string;
  actions?: ReactNode;
}) {
  const [gone, setGone] = useState(false);
  return (
    <div className='poster-card group relative'>
      <button type='button' onClick={onClick} aria-label={label} className='block w-full cursor-pointer text-left focus-ring'>
        <span className='relative block aspect-[2/3] overflow-hidden rounded-[2px] bg-raised'>
          {poster && !gone ? (
            <img
              {...posterSources(poster)}
              sizes={eager ? '240px' : POSTER_IMG.sizes}
              onError={() => setGone(true)}
              className={cn('size-full object-cover', have && 'opacity-45')}
              loading={eager ? 'eager' : 'lazy'}
              fetchPriority={priority ? 'high' : 'auto'}
              decoding='async'
              alt=''
            />
          ) : <span className='flex size-full items-center justify-center text-muted-foreground'>{kind === 'movie' ? <Film className='size-6' /> : <Tv className='size-6' />}</span>}
          {isNew && <span className='absolute left-0 top-1.5 bg-background/90 px-1.5 py-0.5 font-mono text-[11.5px] font-[600]'>New</span>}
          {have && <span className='absolute inset-x-0 bottom-0 bg-background/90 px-1.5 py-0.5 font-mono text-[11.5px] font-[600] text-foreground-soft'>Have it</span>}
        </span>
        <span className='mt-1.5 block truncate text-[13px] font-[600] leading-tight group-hover:text-brand' title={title}>{title}</span>
        {facts != null && <span className='block truncate font-mono text-[12px] text-muted-foreground'>{facts}</span>}
      </button>
      {actions}
    </div>
  );
}

/** A TMDB title as a poster (Discover, Search). `showKind` says film or show where both share a grid. */
export function PosterCard({ item, showKind = false, ...rest }: {
  item: DiscoverItem;
  onClick: () => void;
  priority?: boolean;
  eager?: boolean;
  showKind?: boolean;
}) {
  return (
    <FoundPoster
      title={item.name}
      poster={item.poster_url}
      kind={item.kind}
      isNew={item.is_new}
      have={item.added || item.in_library}
      facts={<span className='flex justify-between'><span>{item.year ?? '–'}</span>{item.available && !item.added && !item.in_library && <span className='text-success' title='A German stream answers'>German</span>}{showKind && <span>{item.kind === 'movie' ? 'Film' : 'Show'}</span>}</span>}
      {...rest}
    />
  );
}

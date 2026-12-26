import { useState, type ReactNode } from 'react';
import { Film, Tv } from '@/icons';
import { cn } from '@zonsh/ui';
import { CORNER_TAG, StatusTag } from '@/components/status-tag';
import type { DiscoverItem } from '@/lib/api';
import { POSTER_IMG, posterSources } from '@/lib/posters';

/**
 * A title found outside, as a poster with its name under it; one the library has is dimmed and says so. `actions` lie over the poster's foot under the pointer.
 */
export function FoundPoster({ title, caption = title, poster, kind, facts, have = false, isNew = false, eager = false, priority = false, onClick, label, actions }: {
  title: string;
  /** The name under it, where it is not the whole title. */
  caption?: string;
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
      <button type='button' onClick={onClick} aria-label={label} className='block w-full cursor-pointer text-left poster-focus'>
        <span className='poster-edge block aspect-[2/3] overflow-hidden rounded-cover bg-raised'>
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
          {isNew && <StatusTag variant='outline' className={cn(CORNER_TAG, 'absolute left-1.5 top-1.5 text-foreground')}>New</StatusTag>}
          {have && <StatusTag variant='outline' className={cn(CORNER_TAG, 'absolute bottom-1.5 left-1.5')}>Have it</StatusTag>}
        </span>
        <span className='mt-1.5 block truncate text-13 font-semibold' title={title}>{caption}</span>
        {facts != null && <span className='block truncate font-mono text-12 text-muted-foreground'>{facts}</span>}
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

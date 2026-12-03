import { useState } from 'react';
import { Check, Film, Plus, Tv } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';
import type { DiscoverItem } from '@/lib/api';
import { POSTER_IMG, posterSources } from '@/lib/posters';
import { StatusTag } from '@/components/status-tag';

/**
 * A TMDB title as a poster, for Discover's and Search's grids (each had its own copy). Its marks show when the
 * item has them: New, a verified German stream, Added. ``eager`` and ``priority`` load the first row at once;
 * ``showKind`` says Movie or Show where both share a grid; ``hoverPlus`` shows a + over it on hover.
 */
export function PosterCard({
  item,
  onClick,
  priority = false,
  eager = false,
  showKind = false,
  hoverPlus = false,
}: {
  item: DiscoverItem;
  onClick: () => void;
  priority?: boolean;
  eager?: boolean;
  showKind?: boolean;
  hoverPlus?: boolean;
}) {
  const [err, setErr] = useState(false);
  const meta = [showKind ? (item.kind === 'movie' ? 'Movie' : 'Show') : null, item.year].filter(Boolean).join(' · ');
  return (
    <button
      onClick={onClick}
      className='poster-card group relative aspect-[2/3] overflow-hidden rounded-control bg-control-surface text-left ring-1 ring-border/40 focus-ring hover:ring-primary/50'
    >
      {item.poster_url && !err ? (
        <img
          {...posterSources(item.poster_url)}
          sizes={eager ? '240px' : POSTER_IMG.sizes}
          onError={() => setErr(true)}
          className='h-full w-full object-cover'
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          decoding='async'
          alt=''
        />
      ) : (
        <div className='flex h-full w-full items-center justify-center text-muted-foreground'>
          {item.kind === 'movie' ? <Film className='h-8 w-8' /> : <Tv className='h-8 w-8' />}
        </div>
      )}
      {item.is_new && (
        <span className='absolute left-2 top-2 rounded-item bg-primary px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide text-primary-foreground shadow'>
          New
        </span>
      )}
      {item.added ? (
        <StatusTag
          variant='success'
          title='Already added to the queue or library.'
          className='absolute right-2 top-2 gap-1 border-success/50 bg-card/95 shadow-lg backdrop-blur-sm'
        >
          <Check className='h-3 w-3' strokeWidth={3} /> Added
        </StatusTag>
      ) : item.available ? (
        <Tooltip>
          <TooltipTrigger
            render={<span className='absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-success text-background shadow ring-2 ring-black/20' />}
          >
            <Check className='h-3.5 w-3.5' strokeWidth={3} />
          </TooltipTrigger>
          <TooltipContent>Verified: the matching Filmpalast release currently has a reachable, supported German stream mirror.</TooltipContent>
        </Tooltip>
      ) : null}
      <div className='absolute inset-x-0 bottom-0 bg-linear-to-t from-black/90 to-transparent p-2.5 pt-8'>
        <div className='line-clamp-2 text-xs font-medium text-foreground'>{item.name}</div>
        {meta && <div className='font-mono text-[10px] tabular-nums text-muted-foreground'>{meta}</div>}
      </div>
      {hoverPlus && (
        <div className='absolute inset-0 flex items-center justify-center bg-primary/20 opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100'>
          <Plus className='h-7 w-7' />
        </div>
      )}
    </button>
  );
}

import type { KeyboardEvent } from 'react';
import { cn } from '@zonsh/ui';
import type { AnimeLibraryEpisode } from '@/lib/api';
import { EpisodeBar, type StripTier } from '@/components/episode-bar';

/** An episode as its letter on the bar: see AnimeLibraryShow.strip. */
function letter(episode: AnimeLibraryEpisode): string {
  if (episode.missing) return episode.tba ? 't' : 'm';
  if (episode.staged) return 's';
  return episode.german_dub ? 'd' : episode.codec === 'hevc' ? 'h' : episode.codec === 'avc' ? 'a' : 'u';
}

export interface SeasonTab {
  value: string;
  label: string;
  episodes: AnimeLibraryEpisode[];
}

/** A show's seasons: each its name, how many episodes are there, and its episodes as a bar. */
export function SeasonTabs({ seasons, value, onChange, tiers }: {
  seasons: SeasonTab[];
  value: string;
  onChange: (value: string) => void;
  tiers: Record<string, StripTier>;
}) {
  function key(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = step ? seasons[seasons.findIndex((season) => season.value === value) + step] : undefined;
    if (!next) return;
    event.preventDefault();
    onChange(next.value);
    event.currentTarget.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus();
  }
  return (
    <div role='tablist' aria-label='Seasons' onKeyDown={key} className='grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-px sm:grid-cols-[repeat(auto-fill,minmax(9rem,13rem))]'>
      {seasons.map((season) => {
        const on = season.value === value;
        const aired = season.episodes.filter((episode) => !episode.tba);
        const have = aired.filter((episode) => !episode.missing).length;
        return (
          <button
            key={season.value}
            type='button'
            role='tab'
            data-value={season.value}
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(season.value)}
            title={season.label}
            className={cn('flex min-w-0 cursor-pointer flex-col gap-1.5 px-3 pb-2.5 pt-2 text-left outline-none focus-visible:bg-lifted', on ? 'bg-raised' : 'bg-card/60 text-muted-foreground hover:bg-raised hover:text-foreground')}
          >
            <span className='flex w-full items-baseline gap-2'>
              <span className={cn('min-w-0 flex-1 truncate text-[13px]', on && 'font-semibold')}>{season.label}</span>
              <span className={cn('shrink-0 font-mono text-[12px]', on && 'text-brand')}>{have === aired.length ? have : `${have}/${aired.length}`}</span>
            </span>
            <EpisodeBar className='h-1 w-full' strip={[{ label: season.label, states: season.episodes.map(letter).join('') }]} tiers={tiers} />
          </button>
        );
      })}
    </div>
  );
}

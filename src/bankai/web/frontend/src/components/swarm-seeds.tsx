import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';
import type { SwarmVerdict } from '@/lib/api';
import { cn, timeAgo } from '@/lib/utils';

const LOOK = {
  alive: { dot: 'bg-success', text: 'text-foreground' },
  unsure: { dot: 'bg-warning', text: 'text-muted-foreground' },
  dead: { dot: 'bg-destructive', text: 'text-muted-foreground' },
  unchecked: { dot: 'bg-transparent ring-1 ring-inset ring-muted-foreground/60', text: 'text-muted-foreground' },
} as const;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What the last checks of a release's swarm said, in words. */
export function swarmWords(swarm: SwarmVerdict | undefined, seeders: number): string {
  if (!swarm || swarm.state === 'unchecked') return `The site lists ${plural(seeders, 'seed')}; not checked yet`;
  const when = swarm.checked_at ? timeAgo(swarm.checked_at) : '';
  const listed = swarm.listed ? `, trackers count ${swarm.listed}` : '';
  if (swarm.connected) return `${plural(swarm.seeds ?? 0, 'seed')} sending now${listed}`;
  if (swarm.state === 'alive') {
    if (swarm.seeds) return `${plural(swarm.seeds, 'seed')} answered${listed} (checked ${when})`;
    if ((swarm.whole ?? 0) >= 1) return `No single seed, but its peers hold all of it together (checked ${when})`;
    return `Nobody answered at the last check (${when}), but a seed did ${swarm.alive_at ? timeAgo(swarm.alive_at) : 'lately'}`;
  }
  const part = swarm.whole ? `; the peers there hold ${Math.floor(swarm.whole * 100)}% of it` : '';
  if (swarm.state === 'dead') return `Dead: no seed answered in ${plural(swarm.checks ?? 0, 'check')}, last ${when}${part}`;
  return `No seed answered yet${listed || ', trackers count none'}${part} (checked ${when}, asked again in a few hours)`;
}

/** A release's seeds: the number, and a dot for whether they are really there. */
export function SwarmSeeds({ swarm, seeders }: { swarm?: SwarmVerdict; seeders: number }) {
  const state = swarm?.state ?? 'unchecked';
  const words = swarmWords(swarm, seeders);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={cn('inline-flex items-center justify-end gap-1.5 tabular-nums', LOOK[state].text)} aria-label={words} />}>
        <span aria-hidden='true' className={cn('size-1.5 shrink-0 rounded-full', LOOK[state].dot)} />
        {state === 'dead' ? 'dead' : seeders}
      </TooltipTrigger>
      <TooltipContent>{words}</TooltipContent>
    </Tooltip>
  );
}

/** Only the dot, before qBittorrent's own numbers. */
export function SwarmDot({ swarm }: { swarm: SwarmVerdict }) {
  const words = swarmWords(swarm, swarm.listed ?? 0);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className='mr-1.5 inline-flex p-1 align-middle' role='img' aria-label={words} />}>
        <span aria-hidden='true' className={cn('size-1.5 rounded-full', LOOK[swarm.state].dot)} />
      </TooltipTrigger>
      <TooltipContent>{words}</TooltipContent>
    </Tooltip>
  );
}

const NOTE = { alive: 'has a seed', unsure: 'no seed answered', dead: 'dead', unchecked: '' } as const;

/** On a download nothing is coming in for: whether anybody has it. */
export function SwarmNote({ swarm }: { swarm?: SwarmVerdict | null }) {
  if (!swarm || swarm.state === 'unchecked') return null;
  const words = swarmWords(swarm, swarm.listed ?? 0);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className='inline-flex items-center gap-1.5 whitespace-nowrap font-sans text-xs text-muted-foreground' aria-label={words} />}>
        <span aria-hidden='true' className={cn('size-1.5 shrink-0 rounded-full', LOOK[swarm.state].dot)} />
        {NOTE[swarm.state]}
      </TooltipTrigger>
      <TooltipContent>{words}</TooltipContent>
    </Tooltip>
  );
}

/** The same for a phone's line of facts. */
export function seedFact(swarm: SwarmVerdict | undefined, seeders: number): string {
  if (swarm?.state === 'dead') return 'dead';
  if (swarm?.state === 'alive') return plural(seeders, 'seed');
  return swarm?.state === 'unsure' ? 'no seed answered' : `${plural(seeders, 'seed')} listed`;
}

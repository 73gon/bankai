import { useEffect, useState } from 'react';
import { RefreshCw } from '@/icons';
import { api, type IndexerHealth as Indexer, type ProwlarrHealth } from '@/lib/api';
import { Section } from '@/components/section';
import { Button, Skeleton } from '@zonsh/ui';

const STATE: Record<Indexer['state'], { label: string; variant: 'success' | 'warning' | 'destructive' | 'muted' | 'info' }> = {
  ok: { label: 'Healthy', variant: 'success' },
  backing_off: { label: 'Paused', variant: 'warning' },
  failing: { label: 'Failing', variant: 'destructive' },
  empty: { label: 'Finds nothing', variant: 'destructive' },
  slow: { label: 'Slow', variant: 'warning' },
  idle: { label: 'Not used', variant: 'muted' },
  off: { label: 'Off', variant: 'muted' },
};

const DOT = { success: 'bg-success', warning: 'bg-warning', destructive: 'bg-destructive', muted: 'bg-muted-foreground/50', info: 'bg-info' } as const;

// Problems first, then by name.
const ORDER: Indexer['state'][] = ['failing', 'empty', 'backing_off', 'slow', 'ok', 'idle', 'off'];

/**
 * The Now page's Indexers: each Prowlarr indexer over the last day -- searches, how many found
 * something, failures, its speed -- and what to do when it is not well. "Finds nothing" is the case Prowlarr
 * itself never flags: a site behind Cloudflare answering every search with an empty page.
 */
export function IndexerHealth() {
  const [data, setData] = useState<ProwlarrHealth | null>(null);
  const [busy, setBusy] = useState(false);
  async function load(fresh = false) {
    setBusy(true);
    try {
      setData(await api.prowlarrHealth(fresh));
    } catch {
      /* shown as not loaded; the next poll may reach it */
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const rows = [...(data?.indexers ?? [])].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.name.localeCompare(b.name));
  return (
    <Section
      id='indexers'
      title='Indexers'
      note={data?.reachable ? (data.problems ? <span className='text-warning'>{data.problems} not well</span> : 'all well') : undefined}
      actions={(
        <Button size='icon-sm' variant='ghost' aria-label='Check again' title='Check again' disabled={busy} onClick={() => void load(true)}>
          <RefreshCw className={busy ? 'animate-spin' : ''} />
        </Button>
      )}
    >
      {!data ? <Skeleton className='h-24' /> : !data.reachable ? (
        <p className='border-t border-border py-3 text-destructive'>Prowlarr did not answer: {data.error}</p>
      ) : (
        <ul className='grid gap-x-10 border-t border-border sm:grid-cols-2 xl:grid-cols-3'>
          {rows.map((row) => {
            const state = STATE[row.state];
            const share = row.queries - row.failed > 0 ? Math.round((row.found / (row.queries - row.failed)) * 100) : null;
            return (
              <li key={row.id} className='flex min-w-0 flex-col border-b border-border py-1.5' title={row.advice}>
                <span className='flex items-baseline gap-2 text-[13px]'>
                  <span className={'size-1.5 rounded-full shrink-0 self-center ' + DOT[state.variant]} aria-hidden='true' />
                  <span className='truncate font-semibold'>{row.name}</span>
                  <span className={'shrink-0 text-[12.5px] ' + (row.state === 'ok' ? 'sr-only' : 'text-muted-foreground')}>{state.label}</span>
                  <span className='ml-auto shrink-0 font-mono text-[12.5px] text-muted-foreground'>
                    {row.queries} asked, <span className={share === 0 ? 'text-destructive' : 'text-foreground'}>{share == null ? '–' : share + '%'}</span> found
                    {row.failed > 0 && <span className='text-warning'>, {row.failed} failed</span>}
                    <span className='ml-2 inline-block w-9 text-right'>{row.avg_ms == null ? '' : (row.avg_ms / 1000).toFixed(1) + ' s'}</span>
                  </span>
                </span>
                {!['ok', 'idle', 'off'].includes(row.state) && row.advice && <span className='truncate pl-3.5 text-[12.5px] text-warning'>{row.advice}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

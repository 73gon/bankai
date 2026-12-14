import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, type IndexerHealth as Indexer, type ProwlarrHealth } from '@/lib/api';
import { StatusTag } from '@/components/status-tag';
import { timeAgo } from '@/lib/utils';
import { Button, Card, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';

const STATE: Record<Indexer['state'], { label: string; variant: 'success' | 'warning' | 'destructive' | 'muted' | 'info' }> = {
  ok: { label: 'Healthy', variant: 'success' },
  backing_off: { label: 'Paused', variant: 'warning' },
  failing: { label: 'Failing', variant: 'destructive' },
  empty: { label: 'Finds nothing', variant: 'destructive' },
  slow: { label: 'Slow', variant: 'warning' },
  idle: { label: 'Not used', variant: 'muted' },
  off: { label: 'Off', variant: 'muted' },
};

// Problems first, then by name.
const ORDER: Indexer['state'][] = ['failing', 'empty', 'backing_off', 'slow', 'ok', 'idle', 'off'];

/**
 * The Dashboard's Indexers panel: each Prowlarr indexer over the last day -- searches, how many found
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
    <section className='flex min-w-0 flex-col gap-2'>
      <div className='flex items-center gap-2 px-(--page-gutter)'>
        <h2 className='font-heading text-lg font-light'>Indexers</h2>
        {data?.reachable && (
          <span className='text-xs text-muted-foreground'>
            {data.problems ? `${data.problems} need${data.problems === 1 ? 's' : ''} a look` : 'all well'} · Prowlarr, last {data.window_hours} h
          </span>
        )}
        <Button size='icon-sm' variant='ghost' className='ml-auto' aria-label='Check the indexers again' disabled={busy} onClick={() => void load(true)}>
          <RefreshCw className={busy ? 'animate-spin' : ''} />
        </Button>
      </div>
      <Card variant='region' className='gap-0 border-x-0 [--card-padding:0px]'>
        {!data ? (
          <Skeleton shape='card' className='m-3 h-24' />
        ) : !data.reachable ? (
          <p className='px-(--page-gutter) py-4 text-sm text-destructive'>Prowlarr did not answer: {data.error}</p>
        ) : (
          <Table size='sm' className='table-fixed'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-44'>Indexer</TableHead>
                <TableHead className='w-32'>State</TableHead>
                <TableHead className='w-28 text-right'>Searches</TableHead>
                <TableHead className='w-28 text-right'>Found some</TableHead>
                <TableHead className='w-20 text-right'>Failed</TableHead>
                <TableHead className='w-24 text-right'>Avg time</TableHead>
                <TableHead className='w-28'>Last find</TableHead>
                <TableHead>What to do</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const state = STATE[row.state];
                const share = row.queries - row.failed > 0 ? Math.round((row.found / (row.queries - row.failed)) * 100) : null;
                return (
                  <TableRow key={row.id}>
                    <TableCell className='truncate font-medium' title={row.flaresolverr ? 'Searches through FlareSolverr' : undefined}>
                      {row.name}
                      {row.flaresolverr && <span className='ml-1.5 text-[0.68rem] text-muted-foreground'>FS</span>}
                    </TableCell>
                    <TableCell><StatusTag variant={state.variant}>{state.label}</StatusTag></TableCell>
                    <TableCell className='text-right font-mono tabular-nums'>{row.queries}</TableCell>
                    <TableCell className={'text-right font-mono tabular-nums ' + (share === 0 ? 'text-destructive' : '')}>{share == null ? '—' : share + ' %'}</TableCell>
                    <TableCell className={'text-right font-mono tabular-nums ' + (row.failed ? 'text-warning' : 'text-muted-foreground')}>{row.failed}</TableCell>
                    <TableCell className='text-right font-mono tabular-nums text-muted-foreground'>{row.avg_ms == null ? '—' : (row.avg_ms / 1000).toFixed(1) + ' s'}</TableCell>
                    <TableCell className='text-muted-foreground'>{row.last_found ? timeAgo(row.last_found) : '—'}</TableCell>
                    <TableCell className='truncate text-xs text-muted-foreground' title={row.advice}>{row.advice}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Card>
    </section>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { api, type DoctorKind, type DoctorReport, type DoctorTitle } from '@/lib/api';
import { StatusTag } from '@/components/status-tag';
import { toast } from '@/lib/toast';
import { Button, Card, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem } from '@zonsh/ui';

const SCOPE: Record<DoctorTitle['scope'], string> = { anime: 'Anime', shows: 'Show', movies: 'Film' };
const VARIANT: Record<number, 'destructive' | 'warning' | 'info'> = { 3: 'destructive', 2: 'warning', 1: 'info' };

/**
 * The library doctor: every problem the checks found -- wrong episodes, unreadable files, duplicates, titles
 * not matched, missing episodes a release was found for, HEVC upgrades, audio naming no language -- per show or
 * film, worst first. Each title opens its page in its library, where the fix is.
 */
export default function Doctor() {
  const [data, setData] = useState<DoctorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<DoctorKind | 'all'>('all');
  async function load() {
    setBusy(true);
    try {
      setData(await api.libraryDoctor());
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  const kinds = useMemo(
    () => (data ? (Object.keys(data.counts) as DoctorKind[]).sort((a, b) => data.severity[b] - data.severity[a] || a.localeCompare(b)) : []),
    [data],
  );
  const rows = useMemo(() => (data?.titles ?? []).filter((row) => kind === 'all' || row.issues.some((issue) => issue.kind === kind)), [data, kind]);

  return (
    <div className='flex flex-col gap-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <h1 className='font-heading text-xl font-light'>Library doctor</h1>
        {data && <span className='text-xs text-muted-foreground'>{data.titles.length ? `${data.titles.length} titles need a look` : 'Nothing wrong found'}</span>}
        <Button size='icon-sm' variant='ghost' className='ml-auto' aria-label='Look again' disabled={busy} onClick={() => void load()}>
          <RefreshCw className={busy ? 'animate-spin' : ''} />
        </Button>
      </div>
      {data && kinds.length > 0 && (
        <ToggleGroup value={[kind]} onValueChange={(value) => setKind((value[0] as DoctorKind | 'all' | undefined) ?? 'all')} className='flex-wrap'>
          <ToggleGroupItem value='all'>All <span className='ml-1 font-mono text-[0.68rem] text-muted-foreground'>{data.titles.length}</span></ToggleGroupItem>
          {kinds.map((name) => (
            <ToggleGroupItem key={name} value={name}>
              {data.labels[name]} <span className='ml-1 font-mono text-[0.68rem] text-muted-foreground'>{data.counts[name]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      <Card variant='region' className='gap-0 [--card-padding:0px]'>
        {!data ? (
          <Skeleton shape='card' className='m-3 h-64' />
        ) : rows.length === 0 ? (
          <p className='px-4 py-6 text-sm text-muted-foreground'>Nothing to look at here.</p>
        ) : (
          <Table size='sm' className='table-fixed'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-[34%]'>Title</TableHead>
                <TableHead className='w-20'>Library</TableHead>
                <TableHead>Problems</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.scope + ':' + row.key} className='align-top'>
                  <TableCell className='truncate'>
                    <Link to={row.link} className='flex items-center gap-2 font-medium hover:underline'>
                      {row.poster_url ? (
                        <img src={row.poster_url} alt='' loading='lazy' className='h-12 w-8 shrink-0 rounded-sm object-cover' />
                      ) : (
                        <span className='h-12 w-8 shrink-0 rounded-sm bg-muted' />
                      )}
                      <span className='truncate' title={row.title}>{row.title}</span>
                    </Link>
                  </TableCell>
                  <TableCell className='text-muted-foreground'>{SCOPE[row.scope]}</TableCell>
                  <TableCell>
                    <div className='flex flex-col gap-1 py-0.5'>
                      {row.issues.filter((issue) => kind === 'all' || issue.kind === kind).map((issue) => (
                        <div key={issue.kind} className='flex min-w-0 items-start gap-2'>
                          <StatusTag variant={VARIANT[issue.severity] ?? 'info'} className='shrink-0'>{issue.label}</StatusTag>
                          <span className='min-w-0 text-xs text-muted-foreground'>
                            {issue.text}
                            {issue.groups?.map((group, index) => (
                              <span key={index} className='block truncate font-mono text-[0.68rem]' title={group.join('\n')}>
                                {group.map((path) => path.split('/').pop()).join('  ·  ')}
                              </span>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  );
}

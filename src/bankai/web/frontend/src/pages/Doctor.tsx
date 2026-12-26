import { useEffect, useMemo, useState } from 'react';
import { useKept } from '@/lib/kept';
import { EmptyList } from '@/components/empty-mark';
import { Link } from 'react-router-dom';
import { ArrowRight, RefreshCw } from '@/icons';
import { api, type DoctorIssue, type DoctorKind, type DoctorReport, type DoctorTitle } from '@/lib/api';
import { AnimePoster } from '@/components/AnimePoster';
import { toast } from '@/lib/toast';
import { Button, Skeleton, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';

const SCOPE: Record<DoctorTitle['scope'], string> = { anime: 'Anime', shows: 'Show', movies: 'Film' };
const TONE: Record<number, string> = { 3: 'font-semibold text-destructive', 2: 'font-medium text-warning', 1: 'text-info' };
// Files listed at once; the rest wait behind a number.
const FILES = 3;

/** "SPY x FAMILY - S01E08.mkv" as "S01E08": the title stands beside it already. */
const short = (path: string) => {
  const name = path.split('/').pop() ?? path;
  return /S\d+E\d+(?:-E?\d+)?/i.exec(name)?.[0] ?? name;
};

function Issue({ issue }: { issue: DoctorIssue }) {
  const [all, setAll] = useState(false);
  const groups = issue.groups ?? [];
  const shown = all ? groups : groups.slice(0, FILES);
  return (
    <div className='grid grid-cols-[10.5rem_minmax(0,1fr)] gap-x-3 max-sm:grid-cols-1'>
      <span className={cn('whitespace-nowrap', TONE[issue.severity] ?? 'text-info')}>{issue.label}</span>
      <span className='flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5'>
        <span className='text-foreground-soft'>{issue.text}</span>
        {shown.map((group, index) => (
          <span key={index} className='font-mono text-12 text-muted-foreground' title={group.join('\n')}>{group.map(short).join(' = ')}</span>
        ))}
        {groups.length > FILES && (
          <button type='button' onClick={() => setAll((on) => !on)} className='hit-touch cursor-pointer font-mono text-13 hover:underline focus-ring'>{all ? 'fewer' : `+${groups.length - FILES}`}</button>
        )}
      </span>
    </div>
  );
}

/**
 * The library doctor: every problem the checks found -- wrong episodes, unreadable files, duplicates, titles not
 * matched, missing episodes a release was found for, HEVC upgrades, audio naming no language -- per show or film,
 * worst first. Each title leads to its page in its library, where the fix is.
 */
export default function Doctor() {
  const [data, setData] = useState<DoctorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useKept<DoctorKind | 'all'>('doctor.kind', 'all');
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
  useEffect(() => { void load(); }, []);

  const kinds = useMemo(
    () => (data ? (Object.keys(data.counts) as DoctorKind[]).sort((a, b) => data.severity[b] - data.severity[a] || a.localeCompare(b)) : []),
    [data],
  );
  const rows = useMemo(() => (data?.titles ?? []).filter((row) => kind === 'all' || row.issues.some((issue) => issue.kind === kind)), [data, kind]);

  if (!data) return <Skeleton className='h-96 w-full' />;
  return (
    <div className='flex flex-col gap-3'>
      <div className='control-line flex items-start gap-2 max-sm:gap-0'>
        <ToggleGroup aria-label='Problem' value={[kind]} onValueChange={(value) => setKind((value[0] as DoctorKind | 'all' | undefined) ?? 'all')} className='no-bar fade-end min-w-0 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:*:shrink-0 max-sm:*:px-2! sm:flex-wrap'>
          <ToggleGroupItem value='all'>All <span className='font-mono text-muted-foreground'>{data.titles.length}</span></ToggleGroupItem>
          {kinds.map((name) => (
            <ToggleGroupItem key={name} value={name}>
              {data.labels[name]} <span className={cn('font-mono', TONE[data.severity[name]])}>{data.counts[name]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Button size='icon-sm' variant='ghost' className='ml-auto shrink-0' aria-label='Look again' title='Look again' disabled={busy} onClick={() => void load()}>
          <RefreshCw className={busy ? 'animate-spin' : ''} />
        </Button>
      </div>
      {rows.length === 0 ? (
        <EmptyList>Nothing wrong</EmptyList>
      ) : (
        <ul className='-mx-(--page-gutter) border-t border-border'>
          {rows.map((row) => (
            <li key={row.scope + ':' + row.key} className='offscreen-skip grid grid-cols-[24px_minmax(0,clamp(17rem,24vw,26rem))_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 border-b border-border px-(--page-gutter) py-1.5 text-13 [contain-intrinsic-size:auto_49px] hover:bg-raised max-md:grid-cols-[24px_minmax(0,1fr)]'>
              <Link to={row.link} tabIndex={-1} aria-hidden='true'><AnimePoster url={row.poster_url} title={row.title} className='w-full rounded-cover' /></Link>
              <Link to={row.link} className='group flex min-w-0 flex-col focus-ring'>
                <span className='flex items-center gap-1.5 row-name' title={row.title}>
                  <span className='truncate'>{row.title}</span>
                  <ArrowRight className='size-3.5 shrink-0 opacity-0 group-hover:opacity-100' aria-hidden='true' />
                </span>
                <span className='font-mono text-12 text-muted-foreground'>{SCOPE[row.scope]}</span>
              </Link>
              <div className='flex min-w-0 flex-col pt-px md:-mb-px max-md:col-start-2 max-md:gap-1 md:pl-2'>
                {row.issues.filter((issue) => kind === 'all' || issue.kind === kind).map((issue) => <Issue key={issue.kind} issue={issue} />)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

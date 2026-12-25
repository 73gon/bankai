import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { RotateCcw } from 'lucide-react';
import { Button, Input, NativeSelect, NativeSelectOption, Popover, PopoverContent, PopoverTitle, PopoverTrigger, Skeleton, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { DiskUsage } from '@/components/DiskUsage';
import { IndexerHealth } from '@/components/IndexerHealth';
import { Gauge, Section } from '@/components/section';
import { TitleModal, opensInModal } from '@/components/library/title-modal';
import { api, pagePaths, recall, type Dashboard, type DashboardDueItem, type DashboardLane, type DashboardRecent, type NowPlaying, type SystemUsage, type TitleRow } from '@/lib/api';
import { DRIVE_SLOW_MS, driveSlow } from '@/lib/drives';
import { jobParts, plainName as plain } from '@/lib/job-title';
import { ago, lasting, timeUntil } from '@/lib/time';
import { toast } from '@/lib/toast';
import { formatBytes } from '@/lib/utils';

/** Ask, wait for the answer, ask again: a slow server never has several asks stacked on it. */
function useLive<T>(ask: () => Promise<T>, ms: number, first?: () => T | undefined): [T | undefined, () => void] {
  const [value, setValue] = useState<T | undefined>(first);
  const refresh = useCallback(() => { void ask().then(setValue, () => undefined); }, [ask]);
  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function tick() {
      try {
        const next = await ask();
        if (alive) setValue(next);
      } catch { /* the last answer stays; the next ask may reach the server */ }
      if (alive) timer = window.setTimeout(() => void tick(), ms);
    }
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [ask, ms]);
  return [value, refresh];
}

type Task = NonNullable<DashboardLane['workers'][number]['task']>;

/**
 * One thing being fetched or made, the row itself its progress: it fills from the left behind the text and ends in
 * the cut; a slit of the poster stands at its head, the percentage at its end.
 */
function Mover({ task, poster, speed, percent }: { task: Task; poster?: string | null; speed?: string; percent: number | null }) {
  const { name, year, middle, release } = jobParts(task.title);
  const body = (
    <div className='group relative isolate flex h-[4.25rem] items-center gap-4 overflow-hidden bg-card pr-4 transition-colors hover:bg-raised'>
      <span aria-hidden='true' className='absolute inset-y-0 left-0 -z-10 w-full origin-left bg-brand-deep/70 transition-[clip-path] duration-700 ease-out' style={{ clipPath: `polygon(0 0, ${percent ?? 0}% 0, calc(${percent ?? 0}% - 18px) 100%, 0 100%)` }} />
      <span className='h-full w-28 shrink-0 overflow-hidden bg-raised [clip-path:polygon(0_0,100%_0,calc(100%-18px)_100%,0_100%)] max-sm:w-16'>
        {poster && <AnimePoster url={poster} title={name} className='h-full w-full rounded-none aspect-auto [&_img]:object-[50%_22%]' />}
      </span>
      <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <span className='flex items-baseline gap-2'>
          <span className='truncate text-[16px] font-[660]'>{name}</span>
          {year && <span className='shrink-0 font-mono text-[12.5px] text-muted-foreground'>{year}</span>}
          {middle && <span className='shrink-0 truncate font-mono text-[12.5px] text-foreground-soft'>{middle}</span>}
        </span>
        <span className='truncate font-mono text-[12px] text-muted-foreground' title={release || undefined}>{release || task.detail}</span>
      </span>
      <span className='flex shrink-0 flex-col items-end font-mono text-[12px] leading-tight text-foreground-soft max-sm:hidden'>
        <span className='text-foreground'>{speed ?? (release ? task.detail : null)}</span>
        {task.started_at ? <span className='text-muted-foreground'>{lasting(Date.now() / 1000 - task.started_at)}</span> : null}
      </span>
      <span className='wide w-[4.6rem] shrink-0 text-right text-[30px] font-[640] leading-none tracking-[-0.045em] tabular-nums'>
        {percent == null ? '–' : Math.round(percent)}<span className='ml-0.5 text-[14px] text-muted-foreground'>%</span>
      </span>
    </div>
  );
  return task.href ? <Link to={task.href} className='block focus-ring'>{body}</Link> : body;
}

/** What runs, title by title; a film's torrent and its job are one row. Below them, the other lanes at work in a line each. */
function Moving({ lanes, rows }: { lanes: DashboardLane[]; rows: TitleRow[] }) {
  const lane = (key: string) => lanes.find((item) => item.key === key);
  const tasks = (key: string) => (lane(key)?.workers ?? []).filter((worker) => worker.busy && worker.task).map((worker) => worker.task!);
  const torrents = tasks('downloads').map((task) => ({ task, id: plain(task.title) }));
  const used = new Set<string>();
  const movers = tasks('pipelines').map((task) => {
    const id = plain(jobParts(task.title).release);
    const torrent = id ? torrents.find((item) => item.id.startsWith(id.slice(0, 40)) || id.startsWith(item.id.slice(0, 40))) : undefined;
    if (torrent) used.add(torrent.id);
    return { task, speed: torrent?.task.detail ?? undefined, percent: torrent?.task.percent ?? task.percent, poster: rows.find((row) => id && row.job_id && plain(row.title).endsWith(id))?.poster ?? rows.find((row) => row.title === task.title)?.poster };
  });
  const loose = torrents.filter((item) => !used.has(item.id)).map(({ task }) => ({ task, speed: task.detail ?? undefined, percent: task.percent, poster: undefined }));
  const made = ['encoding', 'publishing', 'transfers', 'moves', 'actions'].flatMap(tasks).map((task) => ({ task, speed: undefined, percent: task.percent, poster: undefined }));
  const all = [...made, ...movers, ...loose].sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0));
  const passes = [...tasks('automation'), ...tasks('scheduler')];
  const down = lanes.filter((item) => item.state === 'down');
  const notes = lanes.filter((item) => item.note && item.state !== 'down');

  return (
    <div className='flex min-w-0 flex-col gap-px'>
      {down.map((item) => (
        <p key={item.key} className='bg-card px-4 py-2 text-[13px] text-warning' title={item.description}>
          <span className='font-[640]'>{item.label}</span> does not answer{item.note ? `: ${item.note}` : ''}
        </p>
      ))}
      {all.map((item, index) => <Mover key={item.task.title + index} {...item} />)}
      {all.length === 0 && (
        <div className='flex h-40 items-center gap-5 bg-card px-8'>
          <span className='font-kanji text-[56px] text-lifted' aria-hidden='true'>無</span>
          <span className='text-muted-foreground'>Nothing is moving.</span>
        </div>
      )}
      {passes.length + notes.length > 0 && (
        <ul className='flex flex-wrap gap-x-6 gap-y-1 bg-card px-4 py-2.5 font-mono text-[12.5px]'>
          {passes.map((task, index) => (
            <li key={index} className='flex min-w-0 items-center gap-2' title={task.detail ?? undefined}>
              <span className='size-1.5 shrink-0 bg-success' aria-hidden='true' />
              <span className='truncate'>{task.title}</span>
              {task.started_at && <span className='shrink-0 text-muted-foreground'>{lasting(Date.now() / 1000 - task.started_at)}</span>}
            </li>
          ))}
          {notes.map((item) => <li key={item.key} className='truncate text-muted-foreground' title={item.note ?? undefined}>{item.label}: {item.note}</li>)}
        </ul>
      )}
    </div>
  );
}

/** What only the user can move on: the number, and where it leads. */
function Waiting({ counts, failed }: { counts: Record<string, number | null | undefined>; failed: number }) {
  // Just after a restart a count is not known yet: nothing said, rather than that nothing waits.
  const known = ['mas_review', 'anime_german', 'anime_review', 'manga_review'].every((key) => counts[key] != null);
  const rows = [
    { label: 'Films & Shows', count: counts.mas_review, to: '/mas/review' },
    { label: 'German dubs', count: counts.anime_german, to: '/a/german' },
    { label: 'Anime', count: counts.anime_review, to: '/a/review' },
    { label: 'Manga', count: counts.manga_review, to: '/m/review' },
    { label: 'Failed downloads', count: failed, to: '/mas/queue' },
  ].filter((row) => row.count);
  return (
    <div className='flex h-full flex-col gap-px'>
      {rows.length === 0 && <p className='flex flex-1 items-center justify-center bg-card p-6 text-muted-foreground'>{known ? 'All decided.' : ''}</p>}
      {rows.map((row) => (
        <Link key={row.to} to={row.to} className='press group flex min-h-[4.25rem] flex-1 items-center justify-between gap-4 bg-card px-4 outline-none hover:bg-raised focus-visible:bg-lifted'>
          <span className='flex flex-col'>
            <span className='text-[15px] font-[600]'>{row.label}</span>
            <span className='font-mono text-[12.5px] text-muted-foreground'>{row.to === '/mas/queue' ? 'to try again' : 'to decide'}</span>
          </span>
          <span className={cn('wide text-[34px] font-[660] leading-none tracking-[-0.045em] tabular-nums', row.to === '/mas/queue' ? 'text-destructive' : 'text-brand')}>{row.count!.toLocaleString('en')}</span>
        </Link>
      ))}
    </div>
  );
}

const CHANGE: Record<string, { label: string; tone: string }> = {
  added: { label: '', tone: '' },
  encoded: { label: 'Encoded', tone: 'text-info' },
  remuxed: { label: 'Tracks', tone: 'text-repack' },
  replaced: { label: 'Replaced', tone: 'text-warning' },
};

type Shelf = 'all' | 'mas' | 'anime' | 'manga';

function useKept<T extends string>(key: string, first: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => { try { return (localStorage.getItem(key) as T) || first; } catch { return first; } });
  return [value, (next) => { setValue(next); try { localStorage.setItem(key, next); } catch { /* not kept */ } }];
}

/** The library's newest, as posters in one row that scrolls sideways. */
function Arrivals({ recent }: { recent: Dashboard['recent'] }) {
  const [shelf, setShelf] = useKept<Shelf>('bankai:now:shelf', 'all');
  const [what, setWhat] = useKept<'new' | 'changes'>('bankai:now:what', 'new');
  const [opened, setOpened] = useState<DashboardRecent | null>(null);
  const close = useCallback(() => setOpened(null), []);
  const rows = useMemo(() => {
    const from = shelf === 'all' ? [...recent.mas, ...recent.anime, ...(recent.manga ?? [])] : (shelf === 'manga' ? recent.manga : recent[shelf]) ?? [];
    return from
      .filter((row) => what === 'changes' || !['encoded', 'remuxed'].includes(row.change ?? (row.encoded ? 'encoded' : 'added')))
      .sort((a, b) => b.added_at - a.added_at)
      // One poster a title, its latest.
      .filter((row, index, all) => all.findIndex((other) => other.href === row.href) === index)
      .slice(0, 40);
  }, [recent, shelf, what]);
  return (
    <Section
      id='new'
      title='New in the library'
      actions={(
        <>
          <ToggleGroup aria-label='What' value={[what]} onValueChange={(value) => value[0] && setWhat(value[0] as 'new')}>
            <ToggleGroupItem value='new'>New</ToggleGroupItem>
            <ToggleGroupItem value='changes'>All changes</ToggleGroupItem>
          </ToggleGroup>
          <ToggleGroup aria-label='Library' value={[shelf]} onValueChange={(value) => value[0] && setShelf(value[0] as Shelf)}>
            <ToggleGroupItem value='all'>All</ToggleGroupItem>
            <ToggleGroupItem value='mas'>Films & Shows</ToggleGroupItem>
            <ToggleGroupItem value='anime'>Anime</ToggleGroupItem>
            <ToggleGroupItem value='manga'>Manga</ToggleGroupItem>
          </ToggleGroup>
        </>
      )}
    >
      <div className='bleed flex gap-2.5 overflow-x-auto pb-3'>
        {rows.map((row) => {
          const change = CHANGE[row.change ?? (row.encoded ? 'encoded' : 'added')];
          return (
            <Link
              key={row.kind + row.key}
              to={row.href}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || !opensInModal(row.href)) return;
                event.preventDefault();
                setOpened(row);
              }}
              className='group w-[7.75rem] shrink-0 outline-none focus-ring'
            >
              <AnimePoster url={row.poster_url} title={row.title} className='w-full rounded-[2px]' />
              <span className='mt-1.5 block truncate text-[13px] font-[600] leading-tight group-hover:text-brand' title={row.title}>{row.title}</span>
              <span className='flex justify-between gap-2 font-mono text-[12px] text-muted-foreground'>
                <span className='truncate'>
                  {change.label ? <span className={change.tone}>{change.label}</span> : row.kind === 'movie' ? 'Film' : row.count > 1 ? `${row.count} episodes` : row.episode_label ?? 'Episode'}
                </span>
                <span className='shrink-0'>{ago(row.added_at)}</span>
              </span>
            </Link>
          );
        })}
      </div>
      <TitleModal href={opened?.href ?? null} title={opened?.title} onClose={close} />
    </Section>
  );
}

const UNITS = [['seconds', 1], ['minutes', 60], ['hours', 3600]] as const;
const splitInterval = (seconds: number) => {
  const unit = seconds >= 3600 && seconds % 3600 === 0 ? 3600 : seconds >= 60 && seconds % 60 === 0 ? 60 : 1;
  return { amount: seconds / unit, unit };
};

/** A scheduled pass: click it to change how often it runs. */
function PassInterval({ item, children, onChanged }: { item: DashboardDueItem; children: ReactNode; onChanged: () => void }) {
  const every = item.every_seconds ?? 60;
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(String(splitInterval(every).amount));
  const [unit, setUnit] = useState<number>(splitInterval(every).unit);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setAmount(String(splitInterval(every).amount));
    setUnit(splitInterval(every).unit);
  }, [open, every]);
  const seconds = Math.round(Number(amount) * unit);

  async function save(value: number | null) {
    if (!item.pass_name) return;
    setSaving(true);
    try {
      await api.setPassInterval(item.pass_name, value);
      setOpen(false);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<button type='button' className='w-full min-w-0 cursor-pointer truncate text-left hover:text-brand focus-ring' />}>{children}</PopoverTrigger>
      <PopoverContent align='start' className='flex w-72 flex-col gap-3'>
        <PopoverTitle>{item.title}</PopoverTitle>
        <form className='flex items-center gap-2' onSubmit={(event) => { event.preventDefault(); if (seconds > 0) void save(seconds); }}>
          <span className='text-muted-foreground'>Every</span>
          <Input type='number' min={1} step='any' value={amount} onChange={(event) => setAmount(event.target.value)} className='w-20' aria-label='Interval' />
          <NativeSelect value={String(unit)} onChange={(event) => setUnit(Number(event.target.value))} aria-label='Unit'>
            {UNITS.map(([label, value]) => <NativeSelectOption key={value} value={String(value)}>{label}</NativeSelectOption>)}
          </NativeSelect>
        </form>
        <div className='flex items-center gap-2'>
          {item.default_seconds != null && every !== item.default_seconds && (
            <Button size='sm' variant='ghost' disabled={saving} onClick={() => void save(null)}><RotateCcw data-icon='inline-start' /> Default</Button>
          )}
          <Button size='sm' className='ml-auto' disabled={saving || !(seconds > 0) || seconds === every} onClick={() => void save(seconds)}>Save</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** What comes next: jobs waiting for a slot, then the timed passes. */
function Next({ due, onChanged }: { due: Dashboard['due']; onChanged: () => void }) {
  const groups = (due ?? []).filter((group) => group.items.length > 0);
  const count = groups.filter((group) => group.lane !== 'scheduled').reduce((sum, group) => sum + group.items.length + group.more, 0);
  return (
    <Section id='next' title='Next' note={count ? `${count} waiting` : undefined}>
      <ul className='max-h-[25rem] overflow-y-auto border-t border-border'>
        {groups.flatMap((group) => group.items.map((item, index) => {
          const { name, year } = jobParts(item.title);
          const label = <>{item.position ? <span className='mr-2 font-mono text-brand'>{item.position}</span> : null}{name}{year && <span className='ml-1.5 font-mono text-[12px] text-muted-foreground'>{year}</span>}</>;
          return (
            <li key={group.lane + index} className='flex items-center gap-3 border-b border-border py-[5px] text-[13px]' title={item.detail ?? undefined}>
              <span className='min-w-0 flex-1 truncate'>
                {item.pass_name ? <PassInterval item={item} onChanged={onChanged}>{label}</PassInterval>
                  : item.href ? <Link to={item.href} className='hover:text-brand'>{label}</Link> : label}
              </span>
              <span className={cn('shrink-0 font-mono text-[12.5px]', item.running ? 'text-success' : 'text-muted-foreground')}>
                {item.running ? 'running' : item.due_at ? timeUntil(item.due_at) : item.since ? `${ago(item.since)}` : ''}
              </span>
            </li>
          );
        }))}
      </ul>
    </Section>
  );
}

const reasonText = (reason: string) => reason.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

/** Why a stream may be slow: its drive, a transcode, the processor -- the first that applies. */
function playbackCause(item: NowPlaying, usage: SystemUsage): { text: string; bad: boolean } {
  const disk = usage.disks?.find((row) => item.drive && row.letters.includes(item.drive));
  if (disk && driveSlow(disk)) {
    return { text: `${item.drive}: too slow, ${Math.round(disk.latency_ms ?? 0)} ms${disk.write > 20 * 1024 ** 2 ? ', being written to' : ''}`, bad: true };
  }
  if (item.method === 'Transcode' && item.transcode) {
    const what = item.transcode.video_direct === false ? 'video' : 'audio';
    const cpu = (usage.cpu?.percent ?? 0) >= 90;
    return {
      text: `Transcoding ${what}${item.transcode.hardware ? ` on ${item.transcode.hardware}` : ' on the CPU'}${item.transcode.fps != null ? `, ${Math.round(item.transcode.fps)} fps` : ''}${item.transcode.reasons.length ? ` (${item.transcode.reasons.map(reasonText).join(', ')})` : ''}${cpu ? ', CPU at its limit' : ''}`,
      bad: cpu || (item.transcode.fps != null && item.transcode.fps < 24 && item.transcode.video_direct === false),
    };
  }
  return { text: `${item.method === 'DirectStream' ? 'Direct stream' : 'Direct play'}${item.drive ? ` from ${item.drive}:` : ''}`, bad: false };
}

function Playing({ usage }: { usage: SystemUsage | undefined }) {
  if (!usage?.playing?.length) return null;
  return (
    <div className='bleed flex flex-wrap gap-x-10 gap-y-2 bg-brand-deep/50 py-2.5'>
      {usage.playing.map((item, index) => {
        const cause = playbackCause(item, usage);
        return (
          <p key={index} className='flex min-w-0 flex-wrap items-baseline gap-x-3' title={item.path ?? undefined}>
            <span className='font-[660]'>{item.title}</span>
            <span className='font-mono text-[12.5px] text-foreground-soft'>{[item.user, item.device, item.paused ? 'paused' : null].filter(Boolean).join(', ')}</span>
            <span className={cn('font-mono text-[12.5px]', cause.bad ? 'text-warning' : 'text-muted-foreground')}>{cause.text}</span>
          </p>
        );
      })}
    </div>
  );
}

function Machine({ usage }: { usage: SystemUsage | undefined }) {
  const network = usage?.network;
  const peak = network?.peak_per_second ?? undefined;
  const rate = (value: number | null | undefined) => (value == null ? '–' : formatBytes(value) + '/s');
  const memory = usage?.memory;
  return (
    <Section id='machine' title='Machine' note={usage?.uptime_seconds ? `up ${lasting(usage.uptime_seconds)}` : undefined}>
      {!usage ? <Skeleton className='h-60' /> : (
        <div className='border-t border-border pt-2'>
          <Gauge label='CPU' value={usage.cpu?.percent} text={`${Math.round(usage.cpu?.percent ?? 0)}%`} title={usage.cpu ? `Load ${usage.cpu.load.join(' / ')} on ${usage.cpu.cores} cores` : undefined} />
          {memory && <Gauge label='Memory' value={memory.used} max={memory.total} text={`${formatBytes(memory.used)} of ${formatBytes(memory.total)}`} />}
          {memory && memory.swap_total > 0 && <Gauge label='Swap' value={memory.swap_used} max={memory.swap_total} text={`${formatBytes(memory.swap_used)} of ${formatBytes(memory.swap_total)}`} />}
          <Gauge label='Download' value={network?.received_per_second} max={peak} text={rate(network?.received_per_second)} warn={false} />
          <Gauge label='Upload' value={network?.sent_per_second} max={peak} text={rate(network?.sent_per_second)} warn={false} />
          {(usage.gpus ?? []).map((gpu) => (
            <div key={gpu.name} className='mt-3'>
              <p className='eyebrow flex justify-between pb-0.5'>
                <span>{gpu.name.replace(/^NVIDIA (GeForce )?/, '')}</span>
                <span>{[gpu.temperature != null && `${Math.round(gpu.temperature)} °C`, gpu.power_watts != null && `${Math.round(gpu.power_watts)} W`].filter(Boolean).join(', ')}</span>
              </p>
              <Gauge label='GPU' value={gpu.percent} text={`${Math.round(gpu.percent ?? 0)}%`} />
              <Gauge label='Encoder' value={gpu.encoder_percent} text={`${Math.round(gpu.encoder_percent ?? 0)}%`} />
              <Gauge label='VRAM' value={gpu.memory_used} max={gpu.memory_total ?? undefined} text={gpu.memory_used != null && gpu.memory_total ? `${formatBytes(gpu.memory_used)} of ${formatBytes(gpu.memory_total)}` : '–'} />
            </div>
          ))}
          <p className='eyebrow mt-3 pb-0.5' title={`Over ${DRIVE_SLOW_MS} ms an access a film may stall`}>Drives, busy</p>
          {(usage.disks ?? []).map((disk) => (
            <Gauge
              key={disk.name}
              label={disk.letters.map((letter) => letter + ':').join(' ') || disk.name}
              value={disk.busy}
              warn={driveSlow(disk)}
              text={<>{disk.read + disk.write < 512 * 1024 ? 'idle' : `↓${Math.round(disk.read / 1024 ** 2)} ↑${Math.round(disk.write / 1024 ** 2)} MB/s`}<span className='ml-2 inline-block w-11 text-muted-foreground'>{disk.latency_ms != null ? `${Math.round(disk.latency_ms)} ms` : ''}</span></>}
              title={disk.holds?.join(', ')}
            />
          ))}
        </div>
      )}
    </Section>
  );
}

const askDashboard = () => api.dashboard();
const askUsage = () => api.systemUsage();
const askTitles = () => api.titles();
const askCounts = () => api.sidebarCounts();

/** What is going on, what waits for you, what is new. */
export default function Now() {
  const [data, refresh] = useLive(askDashboard, 3_000, () => recall<Dashboard>(pagePaths.dashboard));
  const [usage] = useLive(askUsage, 3_000);
  const [titles] = useLive(askTitles, 30_000, () => recall<{ rows: TitleRow[]; library: string }>(pagePaths.titles));
  const [counts] = useLive(askCounts, 15_000, () => recall<{ counts: Record<string, number | null> }>(pagePaths.sidebarCounts));
  // "in 42 s" moves on between answers too.
  const [, setTick] = useState(0);
  useEffect(() => {
    const clock = window.setInterval(() => setTick((n) => n + 1), 1_000);
    return () => window.clearInterval(clock);
  }, []);
  const { hash } = useLocation();
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [hash, Boolean(data)]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = titles?.rows ?? [];
  const failed = rows.filter((row) => row.job_status === 'failed').length;
  if (!data) return <Skeleton className='h-80' />;
  return (
    <div className='-mt-3.5 flex flex-col gap-6'>
      <div className='flex flex-col'>
        <Playing usage={usage} />
        <div id='moving' className='-mx-(--page-gutter) grid gap-px lg:grid-cols-[minmax(0,1fr)_21rem]'>
          <Moving lanes={data.lanes} rows={rows} />
          <Waiting counts={counts?.counts ?? {}} failed={failed} />
        </div>
      </div>
      <Arrivals recent={data.recent} />
      <div className='grid gap-x-10 gap-y-6 lg:grid-cols-2 2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.25fr)]'>
        <Next due={data.due} onChanged={refresh} />
        <Machine usage={usage} />
        <div className='lg:col-span-2 2xl:col-span-1'><DiskUsage /></div>
      </div>
      <IndexerHealth />
    </div>
  );
}

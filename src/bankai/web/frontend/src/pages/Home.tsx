import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useKept } from '@/lib/kept';
import { Fill, toneOfLink } from '@/components/fill';
import { Link, useLocation } from 'react-router-dom';
import { Book, ChevronDown, Film, RotateCcw, Sparkles, TriangleAlert, Waveform } from '@/icons';
import { Button, Input, NativeSelect, NativeSelectOption, Popover, PopoverContent, PopoverTitle, PopoverTrigger, Skeleton, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { DiskUsage } from '@/components/DiskUsage';
import { IndexerHealth } from '@/components/IndexerHealth';
import { Gauge, Section } from '@/components/section';
import { TitleModal, opensInModal } from '@/components/library/title-modal';
import { api, pagePaths, recall, type Dashboard, type DashboardDueItem, type DashboardLane, type DashboardRecent, type NowPlaying, type SystemUsage, type TitleRow } from '@/lib/api';
import { DRIVE_SLOW_MS, driveSlow } from '@/lib/drives';
import { jobParts, plainName as plain, unescaped } from '@/lib/job-title';
import { ago, lasting, timeUntil } from '@/lib/time';
import { INBOX, sumOf } from '@/shell/places';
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
interface Move { task: Task; poster?: string | null; speed?: string; percent: number | null }

const busyTasks = (lanes: DashboardLane[], key: string): Task[] =>
  (lanes.find((lane) => lane.key === key)?.workers ?? []).filter((worker) => worker.busy && worker.task).map((worker) => worker.task!);

/** A job still fetching its torrent; past that it is worked on (synced, muxed, filed). */
const fetching = (task: Task) => !task.detail || /download|search|queue|wait/i.test(task.detail);

/** What is being downloaded, a film's torrent and its job as one; and the jobs past their download. */
function sortOut(lanes: DashboardLane[], rows: TitleRow[]): { loads: Move[]; jobs: Move[] } {
  const torrents = busyTasks(lanes, 'downloads').map((task) => ({ task, id: plain(task.title) }));
  const used = new Set<string>();
  const loads: Move[] = [];
  const jobs: Move[] = [];
  for (const task of busyTasks(lanes, 'pipelines')) {
    const id = plain(jobParts(task.title).release);
    const row = rows.find((other) => id && other.job_id && plain(other.title).endsWith(id)) ?? rows.find((other) => other.title === task.title)
      ?? rows.find((other) => other.job_id && other.poster && plain(jobParts(other.title).name) === plain(jobParts(task.title).name));
    if (!fetching(task)) { jobs.push({ task, percent: task.percent, poster: row?.poster }); continue; }
    const torrent = id ? torrents.find((item) => item.id.startsWith(id.slice(0, 40)) || id.startsWith(item.id.slice(0, 40))) : undefined;
    if (torrent) used.add(torrent.id);
    loads.push({ task, speed: torrent?.task.detail ?? undefined, percent: torrent?.task.percent ?? task.percent, poster: row?.poster });
  }
  for (const { task, id } of torrents) if (!used.has(id)) loads.push({ task: { ...task, title: unescaped(task.title) }, speed: task.detail ?? undefined, percent: task.percent });
  loads.sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0));
  return { loads, jobs };
}

/** One film, show or anime on its way: the row fills behind its text as it goes. */
function Load({ task, poster, speed, percent }: Move) {
  const { name, year, middle, release } = jobParts(task.title);
  const still = !speed || /^0 /.test(speed);
  const body = (
    <div className='relative isolate flex h-12 items-center gap-3 overflow-hidden rounded-lg bg-raised pl-1.5 pr-3.5' title={task.started_at ? `For ${lasting(Date.now() / 1000 - task.started_at)}` : undefined}>
      <Fill percent={percent} tone={toneOfLink(task.href)} />
      <AnimePoster url={poster} title={name} className='h-[2.4rem] w-[1.6rem] shrink-0 rounded-[4px]' />
      <span className='flex min-w-0 flex-1 flex-col leading-snug'>
        <span className='flex items-baseline gap-2'>
          <span className='truncate font-medium'>{name}</span>
          {year && <span className='shrink-0 text-[12.5px] text-muted-foreground'>{year}</span>}
          {middle && <span className='shrink-0 truncate text-[12.5px] text-foreground-soft'>{middle}</span>}
        </span>
        {release && <span className='truncate text-[12px] text-muted-foreground' title={release}>{release}</span>}
      </span>
      <span className={cn('shrink-0 text-[12.5px] max-sm:hidden', still ? 'text-muted-foreground' : 'text-foreground-soft')}>{still ? 'No data' : speed.replace('iB', 'B')}</span>
      <span className={cn('font-display w-14 shrink-0 text-right text-[22px] leading-none', (percent ?? 0) < 0.5 && 'text-muted-foreground')}>{percent == null ? '–' : `${Math.round(percent)}%`}</span>
    </div>
  );
  return task.href ? <Link to={task.href} className='block rounded-lg focus-ring'>{body}</Link> : body;
}

const FEW = 8;

function Downloading({ loads, total }: { loads: Move[]; total: number }) {
  const [all, setAll] = useKept('home.downloads.all', false);
  const shown = all ? loads : loads.slice(0, FEW);
  return (
    <Section id='moving' title='Downloading' note={loads.length ? <>{loads.length}<span className='ml-3'>{formatBytes(total)}/s</span></> : undefined}>
      <div className='flex flex-col gap-1'>
        {shown.map((item) => <Load key={item.task.title} {...item} />)}
        {loads.length === 0 && <Nothing>Nothing right now</Nothing>}
        {loads.length > FEW && (
          <button type='button' aria-expanded={all} onClick={() => setAll(!all)} className='press flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[13px] text-muted-foreground hover:bg-raised hover:text-foreground focus-ring'>
            {all ? 'Fewer' : `${loads.length - FEW} more`}<ChevronDown className={cn('size-3.5', all && 'rotate-180')} />
          </button>
        )}
      </div>
    </Section>
  );
}

function Nothing({ children }: { children: ReactNode }) {
  return <p className='flex h-12 items-center rounded-lg bg-raised px-3.5 text-muted-foreground'>{children}</p>;
}

// The lanes that make or move files, and what each does, in a word.
const MAKING = [['encoding', 'Encoding'], ['publishing', 'Filing'], ['transfers', 'Copying'], ['moves', 'Moving'], ['actions', 'You asked for']] as const;

/** What the server itself is busy with: one row a piece of work, how far under it; then the passes at work, a line each. */
function Working({ lanes, jobs }: { lanes: DashboardLane[]; jobs: Move[] }) {
  const made = [
    ...MAKING.flatMap(([key, what]) => busyTasks(lanes, key).map((task) => ({ what, task, percent: task.percent }))),
    ...jobs.map(({ task, percent }) => ({ what: task.detail ?? 'Working', task: { ...task, detail: null }, percent })),
  ];
  const queued = lanes.find((lane) => lane.key === 'encoding')?.note;
  const passes = [...busyTasks(lanes, 'automation'), ...busyTasks(lanes, 'scheduler')];
  return (
    <Section id='working' title='Working' note={made.length + passes.length || undefined}>
      <div className='flex flex-col gap-1'>
        {made.map(({ what, task, percent }, index) => {
          const { name, year, middle } = jobParts(task.title);
          const body = (
            <div className='relative isolate flex min-h-12 items-center gap-3 overflow-hidden rounded-lg bg-raised px-3.5 py-1.5'>
              <Fill percent={percent} tone='text-foreground-soft' />
              <span className='flex min-w-0 flex-1 flex-col leading-snug'>
                <span className='flex items-baseline gap-2'>
                  <span className='truncate font-medium' title={name}>{name.replace(/\.(mkv|mp4)$/i, '')}</span>
                  {year && <span className='shrink-0 text-[12.5px] text-muted-foreground'>{year}</span>}
                  {middle && <span className='truncate text-[12.5px] text-foreground-soft'>{middle}</span>}
                </span>
                <span className='truncate text-[12px] text-muted-foreground'>{task.detail || what}{what === 'Encoding' && queued ? <span className='ml-3'>{queued}</span> : null}</span>
              </span>
              {percent != null && <span className='font-display shrink-0 text-[22px] leading-none'>{Math.round(percent)}%</span>}
            </div>
          );
          return task.href ? <Link key={what + index} to={task.href} className='block rounded-lg focus-ring'>{body}</Link> : <div key={what + index}>{body}</div>;
        })}
        {passes.length > 0 && (
          <ul className='px-0.5'>
            {passes.map((task) => (
              <li key={task.title} className='flex items-baseline gap-3 border-b border-border py-1.5 text-[13px] last:border-0' title={task.detail ?? undefined}>
                <span className='flex min-w-0 flex-1 flex-col'>
                  <span className='truncate text-foreground-soft'>{task.title}</span>
                  {task.detail && <span className='truncate text-[12px] text-muted-foreground'>{task.detail}</span>}
                </span>
                {task.started_at && <span className='shrink-0 text-[12.5px] text-muted-foreground'>{lasting(Date.now() / 1000 - task.started_at)}</span>}
              </li>
            ))}
          </ul>
        )}
        {made.length + passes.length === 0 && <Nothing>Idle</Nothing>}
      </div>
    </Section>
  );
}

/** A worker that does not answer: said first, as nothing of its kind goes on until it does. */
function Silent({ lanes }: { lanes: DashboardLane[] }) {
  return lanes.filter((item) => item.state === 'down').map((item) => (
    <p key={item.key} className='rounded-lg bg-warning/12 px-3 py-2 text-[13px] text-warning' title={item.description}>
      <span className='font-medium'>{item.label}</span> does not answer{item.note ? `: ${item.note}` : ''}
    </p>
  ));
}

/** What only the user can move on: one tile each, the number, and where it leads. */
function Waiting({ counts, failed }: { counts: Record<string, number | null | undefined>; failed: number }) {
  const tiles = [
    { label: 'Films & shows', count: counts.mas_review, to: '/mas/review', icon: Film, ink: 'text-film' },
    { label: 'German dubs', count: counts.anime_german, to: '/a/german', icon: Waveform, ink: 'text-anime' },
    { label: 'Anime', count: counts.anime_review, to: '/a/review', icon: Sparkles, ink: 'text-anime' },
    { label: 'Manga', count: counts.manga_review, to: '/m/review', icon: Book, ink: 'text-manga' },
    ...(failed ? [{ label: 'Failed downloads', count: failed, to: '/mas/queue', icon: TriangleAlert, ink: 'text-destructive' }] : []),
  ];
  return (
    <div className='grid gap-1.5 max-sm:grid-cols-2 sm:grid-flow-col sm:auto-cols-fr'>
      {tiles.map(({ label, count, to, icon: Icon, ink }) => (
        <Link key={to} to={to} className='press flex flex-col gap-1 rounded-xl bg-raised px-3.5 pb-2.5 pt-3 outline-none hover:bg-lifted focus-visible:bg-lifted'>
          <span className='flex items-center gap-2 text-[13px] text-foreground-soft'><Icon className={cn('size-4', ink)} /><span className='truncate'>{label}</span></span>
          {/* Just after a restart a count is not known yet: a dash, rather than that nothing waits. */}
          <span className={cn('font-display text-[32px] leading-none', !count && 'text-muted-foreground')}>{count == null ? '–' : count.toLocaleString('en')}</span>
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

function useChoice<T extends string>(key: string, first: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => { try { return (localStorage.getItem(key) as T) || first; } catch { return first; } });
  return [value, (next) => { setValue(next); try { localStorage.setItem(key, next); } catch { /* not kept */ } }];
}

/** The library's newest, as posters in one row that scrolls sideways. */
function Arrivals({ recent }: { recent: Dashboard['recent'] }) {
  const [shelf, setShelf] = useChoice<Shelf>('bankai:now:shelf', 'all');
  const [what, setWhat] = useChoice<'new' | 'changes'>('bankai:now:what', 'new');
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
              className='group w-[7.75rem] shrink-0 rounded-md outline-none focus-ring'
            >
              <AnimePoster url={row.poster_url} title={row.title} className='w-full rounded-md' />
              <span className='mt-1.5 block truncate text-[13px] font-semibold leading-tight group-hover:text-brand' title={row.title}>{row.title}</span>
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

/** Jobs waiting for a slot, in their order. */
function Next({ due }: { due: Dashboard['due'] }) {
  const groups = (due ?? []).filter((group) => group.lane !== 'scheduled' && group.items.length > 0);
  const count = groups.reduce((sum, group) => sum + group.items.length + group.more, 0);
  if (!count) return null;
  return (
    <Section id='next' title='Next up' note={count}>
      <ul data-keep-scroll='next' className='max-h-[21rem] overflow-y-auto'>
        {groups.flatMap((group) => group.items.map((item, index) => {
          const { name, year } = jobParts(item.title);
          const label = <>{item.position ? <span className='mr-2.5 inline-block min-w-3 text-right text-muted-foreground'>{item.position}</span> : null}{name}{year && <span className='ml-1.5 text-[12px] text-muted-foreground'>{year}</span>}</>;
          return (
            <li key={group.lane + index} className='flex items-center gap-3 border-b border-border py-[5px] text-[13px] last:border-0' title={item.detail ?? undefined}>
              <span className='min-w-0 flex-1 truncate'>{item.href ? <Link to={item.href} className='hover:underline'>{label}</Link> : label}</span>
              {item.since && <span className='shrink-0 text-[12.5px] text-muted-foreground'>{ago(item.since)}</span>}
            </li>
          );
        }))}
      </ul>
    </Section>
  );
}

/** The passes that come round by themselves, and when next; click one to change how often. */
function Schedule({ due, onChanged }: { due: Dashboard['due']; onChanged: () => void }) {
  const items = (due ?? []).find((group) => group.lane === 'scheduled')?.items ?? [];
  if (!items.length) return null;
  return (
    <Section id='schedule' title='Schedule' note={items.length}>
      <ul className='gap-x-8 md:columns-2 2xl:columns-3'>
        {items.map((item) => (
          <li key={item.title} className='flex break-inside-avoid items-center gap-3 border-b border-border py-[5px] text-[13px]' title={item.detail ?? undefined}>
            <span className='min-w-0 flex-1 truncate'>{item.pass_name ? <PassInterval item={item} onChanged={onChanged}>{item.title}</PassInterval> : item.title}</span>
            <span className={cn('shrink-0 text-[12.5px]', item.running ? 'text-success' : 'text-muted-foreground')}>{item.running ? 'now' : item.due_at ? timeUntil(item.due_at) : ''}</span>
          </li>
        ))}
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
    <div className='flex flex-wrap gap-x-10 gap-y-2 rounded-xl bg-raised px-3.5 py-2.5'>
      {usage.playing.map((item, index) => {
        const cause = playbackCause(item, usage);
        return (
          <p key={index} className='flex min-w-0 flex-wrap items-baseline gap-x-3' title={item.path ?? undefined}>
            <span className='font-semibold'>{item.title}</span>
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
export default function Home() {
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

  const rows = useMemo(() => titles?.rows ?? [], [titles]);
  const { loads, jobs } = useMemo(() => sortOut(data?.lanes ?? [], rows), [data, rows]);
  const failed = rows.filter((row) => row.job_status === 'failed').length;
  const inbox = sumOf(counts?.counts ?? {}, INBOX);
  if (!data) return <Skeleton className='h-80' />;
  return (
    <div className='flex flex-col gap-7'>
      <div className='flex flex-col gap-1.5'>
        <Silent lanes={data.lanes} />
        <Playing usage={usage} />
        <Section title='Inbox' note={inbox ? `${inbox.toLocaleString('en')} to decide` : undefined}><Waiting counts={counts?.counts ?? {}} failed={failed} /></Section>
      </div>
      <div className='grid grid-cols-1 gap-x-8 gap-y-6 xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]'>
        <Downloading loads={loads} total={data.summary.download_speed} />
        <div className='flex min-w-0 flex-col gap-6'>
          <Working lanes={data.lanes} jobs={jobs} />
          <Next due={data.due} />
        </div>
      </div>
      <Arrivals recent={data.recent} />
      <div className='grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2'>
        <Machine usage={usage} />
        <DiskUsage />
      </div>
      <Schedule due={data.due} onChanged={refresh} />
      <IndexerHealth />
    </div>
  );
}

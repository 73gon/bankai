import { useEffect, useMemo, useRef, useState } from 'react';
import { FlaskConical, Loader2, RotateCcw, ScanText } from 'lucide-react';
import {
  api,
  type ArtworkLabCandidate,
  type ArtworkLabReport,
  type ArtworkLabSlot,
  type ArtworkLabTitle,
  type ArtworkTuning,
} from '@/lib/api';
import { StatusTag } from '@/components/status-tag';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  Badge,
  Button,
  Card,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Slider,
  Switch,
} from '@zonsh/ui';

/** Each number the choice turns on: its range on the slider and what it does. */
const KNOBS: Array<{ key: keyof ArtworkTuning; label: string; min: number; max: number; step: number; help: string }> = [
  { key: 'look', label: 'Look', min: 1, max: 15, step: 1, help: 'Pictures of one language read before going on to the next language.' },
  { key: 'slack', label: 'Slack', min: 0, max: 40, step: 1, help: 'Letters that are not the title a clean picture may still carry.' },
  { key: 'word_match', label: 'Word match', min: 0.3, max: 1, step: 0.05, help: "Share of a read word's letters that must be found in the title's names, or it counts as extra." },
  { key: 'block', label: 'Letter run', min: 1, max: 5, step: 1, help: 'Shortest run of letters that counts as found in the title (shorter matches are chance).' },
  { key: 'foreign_share', label: 'Foreign share', min: 0.1, max: 1, step: 0.05, help: 'Share of non-Latin letters that makes the text "another script" (never clean).' },
  { key: 'foreign_min', label: 'Foreign letters', min: 1, max: 15, step: 1, help: 'Or this many non-Latin letters.' },
  { key: 'dark', label: 'Dark logo', min: 0, max: 1, step: 0.05, help: "A logo whose mean brightest channel is under this is dark: passed over while a lighter one exists." },
  { key: 'tone_look', label: 'Logo look', min: 1, max: 15, step: 1, help: 'Logos of one language measured before going on.' },
];

const VERDICT: Record<string, { label: string; variant: 'success' | 'warning' | 'destructive' | 'info' | 'muted' }> = {
  clean: { label: 'Clean', variant: 'success' },
  ad: { label: 'Advert', variant: 'warning' },
  foreign: { label: 'Other script', variant: 'destructive' },
  unread: { label: 'Unread', variant: 'info' },
  none: { label: 'None', variant: 'muted' },
};

const CASES: Record<string, string> = {
  many: 'Many pictures',
  few: 'Few pictures',
  ads: 'Only adverts',
  'no-text-thumb': 'No thumb with text',
  unread: 'Not read yet',
  foreign: 'Other script',
  'dark-logos': 'Dark logos',
  'no-logo': 'No logo',
  'german-title': 'German title',
};

/**
 * The artwork lab: how a title's automatic poster, thumb, logo and backdrop are decided, every TMDB candidate
 * with what was read on it and how it was judged; the numbers behind the choice on sliders, the choice
 * redone at once with them, and what changes marked against the choice in use. Nothing is written.
 */
export default function ArtworkLab() {
  const [examples, setExamples] = useState<ArtworkLabTitle[] | null>(null);
  const [titles, setTitles] = useState<ArtworkLabTitle[]>([]);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ArtworkLabTitle | null>(null);
  const [language, setLanguage] = useState<string>('');
  const [tuning, setTuning] = useState<Partial<ArtworkTuning>>({});
  const [report, setReport] = useState<ArtworkLabReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const asked = useRef(0);

  useEffect(() => {
    api.artworkLabExamples().then((data) => {
      setExamples(data.examples);
      if (data.examples[0]) setOpen(data.examples[0]);
    }, (error) => toast.error(error.message));
    api.artworkLabTitles().then((data) => setTitles(data.titles), () => undefined);
  }, []);

  const params = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(tuning)) if (value !== undefined && value !== null) out[key] = String(value);
    if (language) out.language = language;
    return out;
  }, [tuning, language]);

  async function load(title: ArtworkLabTitle, wanted: Record<string, string>) {
    const ask = ++asked.current;
    setBusy(true);
    try {
      const data = await api.artworkLab(title.kind, title.tmdb_id, wanted);
      if (ask === asked.current) setReport(data);
    } catch (error: any) {
      if (ask === asked.current) toast.error(error.message);
    } finally {
      if (ask === asked.current) setBusy(false);
    }
  }

  // Redone a moment after a slider stops: the answer is quick, but not per pixel of a drag.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => void load(open, params), 250);
    return () => window.clearTimeout(timer);
  }, [open, params]);

  async function readAll() {
    if (!open) return;
    setReading(true);
    try {
      const done = await api.artworkLabRead(open.kind, open.tmdb_id);
      toast.success(`Read ${done.texts} picture${done.texts === 1 ? '' : 's'}, measured ${done.tones} logo${done.tones === 1 ? '' : 's'}`);
      await load(open, params);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setReading(false);
    }
  }

  const found = useMemo(() => {
    const words = query.trim().toLowerCase();
    if (!words) return [];
    return titles.filter((row) => row.name.toLowerCase().includes(words)).slice(0, 30);
  }, [titles, query]);

  const effective = report?.tuning;
  const defaults = report?.defaults;
  const changedKnobs = Object.keys(tuning).length;
  const changedSlots = report?.slots.filter((slot) => slot.changed).length ?? 0;

  return (
    <div className='flex flex-col gap-4'>
      <header className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h1 className='flex items-center gap-2 font-heading text-2xl font-light'>
            <FlaskConical className='size-5 text-brand' aria-hidden='true' /> Artwork lab
          </h1>
          <p className='max-w-3xl text-sm text-muted-foreground'>
            How each film's and show's automatic artwork is decided, picture by picture. Move the numbers to see
            what the choice would take instead. Nothing here changes the library.
          </p>
        </div>
      </header>

      <div className='grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]'>
        <aside className='flex flex-col gap-3'>
          <Input size='sm' placeholder='Any library title…' aria-label='Find a title' value={query} onChange={(event) => setQuery(event.target.value)} />
          {found.length > 0 && (
            <Card className='flex max-h-72 flex-col overflow-auto p-1'>
              {found.map((row) => (
                <TitleButton key={`${row.kind}:${row.tmdb_id}`} row={row} active={open} onPick={(next) => { setOpen(next); setLanguage(''); setQuery(''); }} />
              ))}
            </Card>
          )}
          <div className='text-xs font-medium uppercase tracking-wide text-muted-foreground'>Examples</div>
          {examples === null ? (
            <div className='flex flex-col gap-2'>{Array.from({ length: 8 }, (_, n) => <Skeleton key={n} className='h-10' />)}</div>
          ) : (
            <div className='flex flex-col gap-0.5'>
              {examples.map((row) => (
                <TitleButton key={`${row.kind}:${row.tmdb_id}`} row={row} active={open} onPick={(next) => { setOpen(next); setLanguage(''); }} />
              ))}
            </div>
          )}
        </aside>

        <main className='flex min-w-0 flex-col gap-4'>
          <Card className='flex flex-col gap-3 p-4'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <div className='text-sm font-medium'>
                Numbers {changedKnobs > 0 && <Badge variant='secondary' className='ml-1'>{changedKnobs} changed</Badge>}
              </div>
              <Button size='sm' variant='ghost' disabled={changedKnobs === 0} onClick={() => setTuning({})}>
                <RotateCcw className='size-3.5' aria-hidden='true' /> As in use
              </Button>
            </div>
            {!effective ? <Skeleton className='h-28' /> : (
            <div className='grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-4'>
              {KNOBS.map((knob) => {
                const value = (tuning[knob.key] ?? effective?.[knob.key] ?? knob.min) as number;
                const base = defaults?.[knob.key] as number | undefined;
                const moved = tuning[knob.key] !== undefined && tuning[knob.key] !== base;
                return (
                  <div key={knob.key} className='flex flex-col gap-1.5' title={knob.help}>
                    <div className='flex items-center justify-between text-xs'>
                      <span className={cn(moved && 'text-brand')}>{knob.label}</span>
                      <span className='font-mono tabular-nums text-muted-foreground'>
                        {value}{moved && base !== undefined && <span className='opacity-60'> ({base})</span>}
                      </span>
                    </div>
                    <Slider
                      value={value}
                      min={knob.min}
                      max={knob.max}
                      step={knob.step}
                      thumbLabels={[knob.label]}
                      onValueChange={(next) => setTuning((current) => ({ ...current, [knob.key]: Number(next) }))}
                    />
                  </div>
                );
              })}
              <div className='flex items-center justify-between gap-2 text-xs'>
                <span>Textless thumb fallback</span>
                <Switch
                  checked={(tuning.textless_thumb ?? effective?.textless_thumb ?? true) as boolean}
                  aria-label='Textless thumb fallback'
                  onCheckedChange={(next) => setTuning((current) => ({ ...current, textless_thumb: next }))}
                />
              </div>
              <LabSelect
                label='Title language'
                value={String(tuning.title_language ?? 'setting')}
                items={[{ value: 'setting', label: 'As the setting' }, { value: 'auto', label: 'Auto' }, { value: 'de', label: 'German' }, { value: 'en', label: 'English' }]}
                onChange={(next) => setTuning((current) => {
                  const out = { ...current };
                  if (next === 'setting') delete out.title_language;
                  else out.title_language = next as ArtworkTuning['title_language'];
                  return out;
                })}
              />
              <LabSelect
                label='Library'
                value={language || report?.language || 'de'}
                items={[{ value: 'de', label: 'German folder' }, { value: 'en', label: 'English folder' }]}
                onChange={setLanguage}
              />
            </div>
            )}
          </Card>

          {!report ? (
            <Skeleton className='h-96' />
          ) : (
            <>
              <div className='flex flex-wrap items-center justify-between gap-3'>
                <div className='min-w-0'>
                  <h2 className='flex items-center gap-2 font-heading text-xl font-light'>
                    {open?.name ?? report.name} {open?.year && <span className='text-muted-foreground'>{open.year}</span>}
                    {busy && <Loader2 className='size-4 animate-spin text-muted-foreground' aria-hidden='true' />}
                  </h2>
                  <div className='flex flex-wrap gap-x-4 text-xs text-muted-foreground'>
                    <span>{report.kind === 'movie' ? 'Film' : 'Show'} · TMDB {report.tmdb_id}</span>
                    <span>Names: {Object.entries(report.titles).map(([key, name]) => `${key} "${name}"`).join(', ') || 'none kept'}</span>
                    <span>Languages wanted, in order: {report.wanted.join(' → ')}{report.titles_differ && ' (German title differs)'}</span>
                    {!report.reader && <span className='text-warning'>Text reader not installed: votes alone decide</span>}
                    {changedKnobs > 0 && <span className={cn(changedSlots && 'text-brand')}>{changedSlots} slot{changedSlots === 1 ? '' : 's'} would change</span>}
                  </div>
                </div>
                <Button size='sm' variant='secondary' disabled={reading} onClick={() => void readAll()}>
                  {reading ? <Loader2 className='size-3.5 animate-spin' aria-hidden='true' /> : <ScanText className='size-3.5' aria-hidden='true' />}
                  Read every picture
                </Button>
              </div>
              {!report.fetched && <p className='text-sm text-muted-foreground'>TMDB's pictures of this title are not kept yet.</p>}
              {report.slots.map((slot) => <SlotPanel key={slot.slot} slot={slot} />)}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function TitleButton({ row, active, onPick }: { row: ArtworkLabTitle; active: ArtworkLabTitle | null; onPick: (row: ArtworkLabTitle) => void }) {
  const isActive = active?.kind === row.kind && active.tmdb_id === row.tmdb_id;
  return (
    <button
      type='button'
      onClick={() => onPick(row)}
      className={cn('flex flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted', isActive && 'bg-muted')}
    >
      <span className='truncate'>
        {row.name} {row.year && <span className='text-muted-foreground'>{row.year}</span>}
        <span className='ml-1 text-[0.65rem] uppercase text-muted-foreground'>{row.kind === 'movie' ? 'film' : 'show'}</span>
      </span>
      {row.cases && (
        <span className='flex flex-wrap gap-1'>
          {row.cases.map((item) => <Badge key={item.case} variant='secondary' className='text-[0.65rem]' title={item.why}>{CASES[item.case] ?? item.case}</Badge>)}
        </span>
      )}
    </button>
  );
}

function LabSelect({ label, value, items, onChange }: { label: string; value: string; items: Array<{ value: string; label: string }>; onChange: (value: string) => void }) {
  return (
    <div className='flex items-center justify-between gap-2 text-xs'>
      <span>{label}</span>
      <Select items={items} value={value} onValueChange={(next) => next !== null && onChange(String(next))}>
        <SelectTrigger aria-label={label} className='h-7 w-36 min-w-0 text-xs'><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectGroup>{items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}

function SlotPanel({ slot }: { slot: ArtworkLabSlot }) {
  const [all, setAll] = useState(false);
  const wide = slot.slot !== 'poster' && !slot.slot.startsWith('season:');
  const shown = all ? slot.candidates : slot.candidates.filter((row, index) => row.looked || row.chosen || row.chosen_now || index < 8);
  const disk = slot.files.filter((file) => file.url);
  const onDisk = disk.length > 0 && disk.every((file) => file.url === slot.url_now);
  return (
    <Card className={cn('flex flex-col gap-3 p-4', slot.changed && 'ring-1 ring-brand/60')}>
      <div className='flex flex-wrap items-center gap-2'>
        <h3 className='font-medium'>{slot.label}</h3>
        <VerdictTag verdict={slot.verdict} />
        {slot.changed && (
          <span className='text-xs text-brand'>
            changes (in use: <VerdictTag verdict={slot.verdict_now} />)
          </span>
        )}
        <span className='ml-auto text-xs text-muted-foreground'>
          {slot.candidates.length} candidate{slot.candidates.length === 1 ? '' : 's'}
          {slot.files.length > 0 && ` · ${slot.files.length} file${slot.files.length === 1 ? '' : 's'}${disk.length ? (onDisk ? ', bankai wrote the choice in use' : ', the files hold another picture') : ', not written by bankai'}`}
        </span>
      </div>
      <ol className='flex flex-col gap-0.5 text-xs text-muted-foreground'>
        {slot.steps.map((step, index) => <li key={index} className='font-mono'>{step}</li>)}
      </ol>
      {slot.candidates.length > 0 && (
        <div className='flex gap-3 overflow-x-auto pb-2'>
          {shown.map((row) => <CandidateCard key={row.path} row={row} wide={wide} />)}
          {!all && shown.length < slot.candidates.length && (
            <Button size='sm' variant='ghost' className='self-center' onClick={() => setAll(true)}>
              +{slot.candidates.length - shown.length} more
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function VerdictTag({ verdict }: { verdict: string | null }) {
  const known = VERDICT[verdict ?? 'unread'] ?? VERDICT.none;
  return <StatusTag variant={known.variant}>{known.label}</StatusTag>;
}

function CandidateCard({ row, wide }: { row: ArtworkLabCandidate; wide: boolean }) {
  return (
    <figure
      className={cn(
        'flex shrink-0 flex-col gap-1.5 rounded-md p-1.5 text-[0.7rem]',
        wide ? 'w-56' : 'w-36',
        row.chosen ? 'bg-success/10 ring-2 ring-success' : row.chosen_now ? 'ring-2 ring-dashed ring-muted-foreground/60' : '',
        !row.looked && !row.chosen && 'opacity-70',
      )}
    >
      <a href={row.url} target='_blank' rel='noreferrer' className='block'>
        <img
          src={row.preview}
          alt=''
          loading='lazy'
          className={cn('w-full rounded object-contain', wide ? 'aspect-video' : 'aspect-[2/3]', row.group === 'textless' || row.tone !== null ? 'bg-neutral-900' : 'bg-muted')}
        />
      </a>
      <figcaption className='flex flex-col gap-1'>
        <div className='flex flex-wrap items-center gap-1'>
          <Badge variant='secondary' className='font-mono text-[0.65rem]'>{row.lang ?? 'no text'}</Badge>
          <span className='text-muted-foreground'>#{row.position}</span>
          {row.chosen && <span className='font-medium text-success'>taken</span>}
          {!row.chosen && row.chosen_now && <span className='text-muted-foreground'>in use</span>}
          {row.looked && !row.chosen && <span className='text-muted-foreground'>looked at</span>}
        </div>
        <div className='font-mono tabular-nums text-muted-foreground'>
          ★ {row.votes ?? 0} ({row.count ?? 0}) · {row.width}×{row.height}
        </div>
        {row.tone !== null && (
          <div className='flex items-center gap-1.5'>
            <span className='h-1.5 flex-1 overflow-hidden rounded bg-muted'>
              <span className='block h-full bg-foreground' style={{ width: `${Math.round(row.tone * 100)}%` }} />
            </span>
            <span className='font-mono tabular-nums'>{row.tone.toFixed(2)}</span>
          </div>
        )}
        {row.lang && (
          row.read ? (
            <div className='flex flex-col gap-0.5'>
              <div className='flex items-center gap-1'>
                <VerdictTag verdict={row.verdict} />
                <span className='text-muted-foreground'>{row.extra} extra</span>
              </div>
              {row.words && row.words.length > 0 ? (
                <div className='flex flex-wrap gap-x-1 font-mono leading-tight'>
                  {row.words.map((word, index) => (
                    <span
                      key={index}
                      title={word.share === null ? 'too short to count' : `${Math.round(word.share * 100)}% found in the title`}
                      className={cn(word.extra ? 'text-warning line-through decoration-warning/50' : word.share === null ? 'text-muted-foreground/60' : 'text-foreground')}
                    >
                      {word.word}
                    </span>
                  ))}
                </div>
              ) : <span className='text-muted-foreground'>no text read</span>}
            </div>
          ) : <span className='text-muted-foreground'>not read</span>
        )}
      </figcaption>
    </figure>
  );
}

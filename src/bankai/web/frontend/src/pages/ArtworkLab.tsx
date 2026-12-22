import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Check, ChevronLeft, ChevronRight, Hand, ImageOff, RotateCcw, ScanText, Search, SlidersHorizontal, X } from 'lucide-react';
import {
  api,
  type ArtworkBoardSlot,
  type ArtworkBoardTitle,
  type ArtworkFlag,
  type ArtworkLabCandidate,
  type ArtworkLabReport,
  type ArtworkLabSlot,
  type ArtworkTuning,
} from '@/lib/api';
import { useProgressive } from '@/lib/progressive';
import { inBackground, toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  Button, Card, Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle, Empty, EmptyMedia, EmptyTitle,
  InputGroup, InputGroupAddon, InputGroupInput, Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue,
  Skeleton, Slider, Spinner, Switch, Tabs, TabsList, TabsTab,
} from '@zonsh/ui';

const SLOTS: ArtworkBoardSlot[] = ['poster', 'landscape', 'logo', 'fanart'];
const SLOT_NAME: Record<ArtworkBoardSlot, string> = { poster: 'Poster', landscape: 'Thumb', logo: 'Logo', fanart: 'Backdrop' };

type Filter = 'all' | 'change' | 'look' | 'text' | 'missing' | 'dark' | 'tall' | 'hand';
const FLAG_WORDS: Record<ArtworkFlag, string> = {
  ad: 'extra text', script: 'other script', unread: 'not read yet', none: 'none', dark: 'dark', tall: 'tall',
};

const hasFlag = (title: ArtworkBoardTitle, ...wanted: ArtworkFlag[]) =>
  SLOTS.some((slot) => title.flags[slot]?.some((flag) => wanted.includes(flag)));
const FILTERS: Array<{ value: Filter; label: string; help: string; test: (title: ArtworkBoardTitle) => boolean }> = [
  { value: 'all', label: 'All', help: 'Every film and show of the library', test: () => true },
  { value: 'look', label: 'Worth a look', help: 'Anything bankai is not sure about', test: (title) => Object.keys(title.flags).length > 0 },
  { value: 'text', label: 'Extra text', help: 'A poster or thumb with more on it than the title', test: (title) => hasFlag(title, 'ad', 'script', 'unread') },
  { value: 'missing', label: 'Missing', help: 'No thumb or poster with the title, no logo or no backdrop on TMDB', test: (title) => hasFlag(title, 'none') },
  { value: 'dark', label: 'Dark logo', help: 'Hard to see on the TV', test: (title) => hasFlag(title, 'dark') },
  { value: 'tall', label: 'Tall logo', help: 'Shows small on the TV', test: (title) => hasFlag(title, 'tall') },
  { value: 'hand', label: 'Chosen by you', help: 'The rules leave these alone', test: (title) => SLOTS.some((slot) => title.art[slot].by_hand) },
];

const asParams = (rules: ArtworkTuning): Record<string, string> =>
  Object.fromEntries(Object.entries(rules).map(([key, value]) => [key, value === null ? 'setting' : String(value)]));

/**
 * Artwork: what every film and show looks like on the TV, the doubtful ones a click away, another picture chosen
 * by clicking it, and the rules of the automatic choice changed with their effect on the whole library shown
 * before anything is written.
 */
export default function Artwork() {
  const [titles, setTitles] = useState<ArtworkBoardTitle[] | null>(null);
  const [saved, setSaved] = useState<ArtworkTuning | null>(null);
  const [standard, setStandard] = useState<ArtworkTuning | null>(null);
  // The rules being tried; null: the panel is closed.
  const [draft, setDraft] = useState<ArtworkTuning | null>(null);
  const [trying, setTrying] = useState(false);
  const [filter, setFilter] = useState<Filter>('look');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<{ id: string; slot: string } | null>(null);
  const asked = useRef(0);

  const changed = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved));

  const load = useCallback(async (rules: ArtworkTuning | null) => {
    const ask = ++asked.current;
    setTrying(true);
    try {
      const data = await api.artworkBoard(rules ? asParams(rules) : {});
      if (ask !== asked.current) return;
      setTitles(data.titles);
      setSaved(data.rules);
      setStandard(data.standard);
    } catch (error: any) {
      if (ask === asked.current) toast.error(error.message);
    } finally {
      if (ask === asked.current) setTrying(false);
    }
  }, []);

  // A moment after the last change of a rule: a slider moves through many values.
  useEffect(() => {
    const timer = window.setTimeout(() => void load(draft), draft ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [draft, load]);

  const willChange = useMemo(() => (titles ?? []).filter((title) => title.after), [titles]);
  // Trying rules: what they change is what there is to see.
  const active: Filter = changed ? 'change' : filter;
  const shown = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const test = active === 'change' ? (title: ArtworkBoardTitle) => Boolean(title.after) : FILTERS.find((one) => one.value === active)!.test;
    // Searched for: found whatever the filter.
    return (titles ?? []).filter((title) => (words.length && active !== 'change' ? true : test(title))
      && words.every((word) => title.name.toLocaleLowerCase().includes(word)));
  }, [titles, active, query]);
  const cards = useProgressive(shown, 18, 24);

  function save() {
    if (!draft) return;
    const count = willChange.length;
    void inBackground(api.saveArtworkRules(asParams(draft)), {
      loading: `Saving the rules and writing the artwork of ${count} title${count === 1 ? '' : 's'}…`,
      success: (result) => `Rules saved, ${result.written} picture${result.written === 1 ? '' : 's'} written`,
    }).then(() => { setDraft(null); void load(null); }, () => undefined);
  }

  const index = open ? shown.findIndex((title) => idOf(title) === open.id) : -1;
  const openTitle = open ? titles?.find((title) => idOf(title) === open.id) ?? null : null;
  const step = (by: number) => {
    const next = shown[index + by];
    if (next && open) setOpen({ id: idOf(next), slot: open.slot.startsWith('season:') ? 'poster' : open.slot });
  };

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        {changed ? (
          <div className='flex items-center gap-2 text-sm'>
            {trying ? <Spinner /> : null}
            <span><span className='font-mono tabular-nums'>{willChange.length}</span> title{willChange.length === 1 ? '' : 's'} would change</span>
          </div>
        ) : (
          <Tabs value={filter} onValueChange={(value) => setFilter(value as Filter)} className='w-auto max-w-full overflow-x-auto'>
            <TabsList>
              {FILTERS.map((one) => (
                <TabsTab key={one.value} value={one.value} title={one.help}>
                  {one.label} <span className='font-mono text-xs tabular-nums text-muted-foreground'>{titles ? titles.filter(one.test).length : '–'}</span>
                </TabsTab>
              ))}
            </TabsList>
          </Tabs>
        )}
        <InputGroup className='w-56 max-md:w-full'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput placeholder='Any title' value={query} onChange={(event) => setQuery(event.target.value)} aria-label='Find a title' />
        </InputGroup>
        <Button className='ml-auto' variant={draft ? 'ghost' : 'secondary'} disabled={!saved} onClick={() => setDraft(draft ? null : saved)}>
          {draft ? <X data-icon='inline-start' /> : <SlidersHorizontal data-icon='inline-start' />} {draft ? 'Close rules' : 'Rules'}
        </Button>
      </div>

      <div className={cn('grid items-start gap-4', draft && 'lg:grid-cols-[minmax(0,1fr)_20rem]')}>
        {draft && standard && (
          <RulesPanel
            draft={draft} standard={standard} changed={changed} trying={trying} count={willChange.length}
            onChange={(change) => setDraft((current) => current && { ...current, ...change })}
            onUndo={() => setDraft(saved)} onStandard={() => setDraft(standard)} onSave={save}
          />
        )}
        {titles === null ? (
          <div className={GRID}>{Array.from({ length: 12 }, (_, n) => <Skeleton key={n} className='h-52' />)}</div>
        ) : cards.length === 0 ? (
          <Empty>
            <EmptyMedia><Check /></EmptyMedia>
            <EmptyTitle>{query ? 'No such title' : changed ? 'These rules change nothing' : 'Nothing here'}</EmptyTitle>
          </Empty>
        ) : (
          <div className={GRID}>
            {cards.map((title) => (
              active === 'change'
                ? <ChangeCard key={idOf(title)} title={title} onOpen={(slot) => setOpen({ id: idOf(title), slot })} />
                : <TitleCard key={idOf(title)} title={title} onOpen={(slot) => setOpen({ id: idOf(title), slot })} />
            ))}
          </div>
        )}
      </div>

      <TitleDialog
        title={openTitle} slot={open?.slot ?? 'poster'} onSlot={(slot) => setOpen((current) => current && { ...current, slot })}
        position={index >= 0 ? `${index + 1} of ${shown.length}` : null}
        onPrevious={index > 0 ? () => step(-1) : undefined}
        onNext={index >= 0 && index < shown.length - 1 ? () => step(1) : undefined}
        onClose={() => setOpen(null)} onChanged={() => void load(draft)}
      />
    </div>
  );
}

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-3';
const idOf = (title: ArtworkBoardTitle) => `${title.kind}:${title.tmdb_id}`;

/** One picture as the TV shows it: a poster upright, a thumb or backdrop wide, a logo on black. */
function Art({ url, slot, className }: { url: string | null | undefined; slot: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  const upright = slot === 'poster' || slot.startsWith('season:');
  return (
    <span className={cn('block w-full overflow-hidden rounded-md', upright ? 'aspect-[2/3]' : 'aspect-video', slot === 'logo' ? 'bg-black' : 'bg-muted', className)}>
      {url && !failed ? (
        <img src={url} alt='' loading='lazy' onError={() => setFailed(true)} className={cn('size-full', slot === 'logo' ? 'object-contain p-[8%]' : 'object-cover')} />
      ) : (
        <span className='flex size-full items-center justify-center text-muted-foreground'><ImageOff aria-hidden='true' className='size-4' /></span>
      )}
    </span>
  );
}

function SlotButton({ title, slot, onOpen, className }: { title: ArtworkBoardTitle; slot: ArtworkBoardSlot; onOpen: (slot: string) => void; className?: string }) {
  const art = title.art[slot];
  const flags = title.flags[slot] ?? [];
  // A poster or thumb is there all the same, without the title on it.
  const words = flags.map((flag) => (flag === 'none' && art.url ? 'no title' : FLAG_WORDS[flag])).join(', ');
  return (
    <button type='button' onClick={() => onOpen(slot)} className={cn('group relative block rounded-md focus-ring', className)}
      aria-label={`${SLOT_NAME[slot]} of ${title.name}${words ? `: ${words}` : ''}`}>
      <Art url={art.preview} slot={slot} className='transition-opacity group-hover:opacity-80' />
      {flags.length > 0 && (
        <span className='absolute left-1 top-1 max-w-[calc(100%-0.5rem)] truncate rounded bg-black/80 px-1.5 py-0.5 text-[0.68rem] leading-tight text-warning'>{words}</span>
      )}
      {art.by_hand && (
        <span className='absolute right-1 top-1 rounded-full bg-black/80 p-1 text-white' title='Chosen by you'><Hand className='size-3' aria-hidden='true' /></span>
      )}
    </button>
  );
}

function TitleCard({ title, onOpen }: { title: ArtworkBoardTitle; onOpen: (slot: string) => void }) {
  return (
    <Card className='flex flex-col gap-2 p-3'>
      <Name title={title} />
      {/* The poster's height is the two wide pictures' beside it. */}
      <div className='grid grid-cols-[minmax(0,1fr)_minmax(0,1.62fr)] gap-2'>
        <SlotButton title={title} slot='poster' onOpen={onOpen} />
        <div className='flex flex-col justify-between gap-2'>
          <SlotButton title={title} slot='landscape' onOpen={onOpen} />
          <div className='grid grid-cols-2 gap-2'>
            <SlotButton title={title} slot='logo' onOpen={onOpen} />
            <SlotButton title={title} slot='fanart' onOpen={onOpen} />
          </div>
        </div>
      </div>
    </Card>
  );
}

function ChangeCard({ title, onOpen }: { title: ArtworkBoardTitle; onOpen: (slot: string) => void }) {
  return (
    <Card className='flex flex-col gap-2 p-3'>
      <Name title={title} />
      {SLOTS.filter((slot) => title.after?.[slot]).map((slot) => (
        <button key={slot} type='button' onClick={() => onOpen(slot)} className='flex flex-col gap-1 rounded-md text-left focus-ring' aria-label={`${SLOT_NAME[slot]} of ${title.name}`}>
          <span className='text-xs text-muted-foreground'>{SLOT_NAME[slot]}</span>
          <span className='grid w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2'>
            <Art url={title.art[slot].preview} slot={slot} />
            <ArrowRight className='size-4 text-muted-foreground' aria-label='becomes' />
            <Art url={title.after?.[slot]?.preview} slot={slot} />
          </span>
        </button>
      ))}
    </Card>
  );
}

function Name({ title }: { title: ArtworkBoardTitle }) {
  return (
    <div className='flex min-w-0 items-baseline gap-1.5 text-sm'>
      <span className='truncate font-medium' title={title.name}>{title.name}</span>
      <span className='shrink-0 text-xs text-muted-foreground'>{[title.year, title.kind === 'show' ? 'Show' : null].filter(Boolean).join(' · ')}</span>
    </div>
  );
}

// ---- one title -----------------------------------------------------------------------------------------

/** One title's pictures: the one shown, why, and every other; a click takes another. */
function TitleDialog({ title, slot, onSlot, position, onPrevious, onNext, onClose, onChanged }: {
  title: ArtworkBoardTitle | null;
  slot: string;
  onSlot: (slot: string) => void;
  position: string | null;
  onPrevious?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [report, setReport] = useState<ArtworkLabReport | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const wanted = useRef('');
  const id = title ? idOf(title) : null;

  const load = useCallback(async (kind: string, tmdbId: number) => {
    const ask = `${kind}:${tmdbId}`;
    wanted.current = ask;
    try {
      const data = await api.artworkLab(kind, tmdbId, {});
      if (wanted.current === ask) setReport(data);
    } catch (error: any) {
      toast.error(error.message);
    }
  }, []);

  useEffect(() => {
    setReport(null);
    if (title) void load(title.kind, title.tmdb_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, load]);

  useEffect(() => {
    if (!title) return;
    const onKey = (event: KeyboardEvent) => {
      // The slot tabs move with the arrows themselves.
      if ((event.target as HTMLElement).closest('[role="tab"], input')) return;
      if (event.key === 'ArrowLeft') onPrevious?.();
      if (event.key === 'ArrowRight') onNext?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [title, onPrevious, onNext]);

  async function choose(current: ArtworkLabSlot, url: string | null) {
    if (!title) return;
    setSaving(url ?? 'automatic');
    try {
      await api.chooseMasArtwork(title.kind, title.key, current.slot, url);
      toast.success(url ? `${current.label} changed` : `${current.label} back to automatic`);
      await load(title.kind, title.tmdb_id);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSaving(null);
    }
  }

  async function readAll() {
    if (!title) return;
    setReading(true);
    try {
      await api.artworkLabRead(title.kind, title.tmdb_id);
      await load(title.kind, title.tmdb_id);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setReading(false);
    }
  }

  const slots = report?.slots ?? [];
  const current = slots.find((one) => one.slot === slot) ?? slots[0];
  const now = current ? current.by_hand ?? current.url : null;
  const upright = current ? current.slot === 'poster' || current.slot.startsWith('season:') : true;
  const chosen = current?.candidates.find((row) => row.url === now) ?? null;
  // The logo's text is not read (it is the title), a backdrop has none.
  const unread = current && current.slot !== 'logo' && current.slot !== 'fanart' ? current.candidates.filter((row) => row.lang && !row.read).length : 0;

  return (
    <Dialog open={title !== null} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent size='xl' className='h-[90dvh]'>
        <DialogHeader>
          <DialogTitle>{title?.name} {title?.year && <span className='text-muted-foreground'>{title.year}</span>}</DialogTitle>
          <DialogDescription className='sr-only'>Its artwork, and the other pictures it could have</DialogDescription>
          <div className='flex flex-wrap items-center gap-2'>
            <Tabs value={current?.slot ?? slot} onValueChange={(value) => onSlot(String(value))} className='w-auto max-w-full overflow-x-auto'>
              <TabsList>
                {(report ? slots : SLOTS.map((one) => ({ slot: one, label: SLOT_NAME[one] }))).map((one) => (
                  <TabsTab key={one.slot} value={one.slot}>{one.label}</TabsTab>
                ))}
              </TabsList>
            </Tabs>
            <div className='ml-auto flex items-center gap-1'>
              {position && <span className='mr-1 font-mono text-xs tabular-nums text-muted-foreground'>{position}</span>}
              <Button size='icon-sm' variant='ghost' aria-label='Previous title' title='Previous title (←)' disabled={!onPrevious} onClick={onPrevious}><ChevronLeft /></Button>
              <Button size='icon-sm' variant='ghost' aria-label='Next title' title='Next title (→)' disabled={!onNext} onClick={onNext}><ChevronRight /></Button>
            </div>
          </div>
        </DialogHeader>
        <DialogBody>
          {!report || !current ? <div className='flex h-60 items-center justify-center'><Spinner label='Loading the pictures' /></div> : (
            <div className='grid items-start gap-6 md:grid-cols-[18rem_minmax(0,1fr)]'>
              <div className='flex flex-col gap-3 md:sticky md:top-0'>
                <div className={cn(upright && 'max-md:w-40')}><Art url={sized(now, upright)} slot={current.slot} /></div>
                <div className='flex flex-col gap-1 text-sm'>
                  <span className='font-medium'>{current.by_hand ? 'Chosen by you' : now ? 'Chosen automatically' : 'No picture'}</span>
                  <span className='text-muted-foreground'>{why(current, chosen, report)}</span>
                </div>
                {current.by_hand && (
                  <Button size='sm' variant='secondary' className='self-start' disabled={saving !== null} onClick={() => void choose(current, null)}>
                    <RotateCcw data-icon='inline-start' /> Back to automatic
                  </Button>
                )}
                {unread > 0 && report.reader && (
                  <Button size='sm' variant='ghost' className='self-start' disabled={reading} onClick={() => void readAll()}
                    title='bankai reads pictures only until it finds a good one. Read the rest to see what is on them.'>
                    {reading ? <Spinner /> : <ScanText data-icon='inline-start' />} {reading ? 'Reading…' : `Read the other ${unread}`}
                  </Button>
                )}
              </div>
              {current.candidates.length === 0 ? (
                <p className='text-sm text-muted-foreground'>TMDB has no {current.label.toLowerCase()} for it.</p>
              ) : (
                <div className={cn('grid gap-3', upright ? 'grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))]' : 'grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))]')}>
                  {current.candidates.map((row) => (
                    <Candidate key={row.path} row={row} slot={current.slot} dark={report.tuning.dark} inUse={row.url === now}
                      saving={saving === row.url} disabled={saving !== null} onPick={() => void choose(current, row.url)} />
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

const sized = (url: string | null, upright: boolean) => url?.replace('/t/p/original/', upright ? '/t/p/w500/' : '/t/p/w780/') ?? null;

const LANGUAGE = new Intl.DisplayNames(['en'], { type: 'language' });
function languageName(code: string | null) {
  if (!code) return 'No text';
  try { return LANGUAGE.of(code) ?? code; } catch { return code; }
}

const extraWords = (row: ArtworkLabCandidate) => (row.words ?? []).filter((word) => word.extra).map((word) => word.word);

/** Why the slot shows what it shows, in a sentence. */
function why(slot: ArtworkLabSlot, chosen: ArtworkLabCandidate | null, report: ArtworkLabReport): string {
  if (slot.by_hand) return 'The rules leave it alone.';
  if (!chosen) return slot.candidates.length ? 'None of these fits the rules.' : 'TMDB has none.';
  const language = languageName(chosen.lang);
  if (slot.slot === 'fanart') return 'The best voted backdrop without text on it.';
  if (slot.slot === 'logo') {
    if (chosen.tone !== null && chosen.tone < report.tuning.dark) return `Only dark logos in the languages wanted; the best voted ${language} one.`;
    return `The best voted ${language} logo light enough for the TV${report.tuning.wide ? ', wide ones first' : ''}.`;
  }
  const passed = slot.candidates.filter((row) => row.looked && !row.chosen).length;
  const after = passed ? ` ${passed} before it ${passed === 1 ? 'was' : 'were'} passed over.` : '';
  if (slot.verdict === 'clean') return `The best voted ${language} one with only the title on it.${after}`;
  if (slot.verdict === 'unread') return 'Taken for now: its text is not read yet.';
  if (slot.verdict === 'ad') return `No picture with only the title was found among the first ${report.tuning.look} of each language, so the best voted one stays.`;
  return 'No picture with the title on it, so one without text.';
}

function Candidate({ row, slot, dark, inUse, saving, disabled, onPick }: {
  row: ArtworkLabCandidate; slot: string; dark: number; inUse: boolean; saving: boolean; disabled: boolean; onPick: () => void;
}) {
  const extra = extraWords(row);
  const notes: Array<{ text: string; tone: string; title?: string }> = [];
  if (slot === 'logo') {
    if (row.tone !== null && row.tone < dark) notes.push({ text: 'Dark', tone: 'text-warning' });
    if (row.width && row.height && row.width / row.height < 1.6) notes.push({ text: 'Tall', tone: 'text-warning' });
  } else if (row.lang && slot !== 'fanart') {
    if (!row.read) notes.push({ text: 'Not read', tone: 'text-muted-foreground' });
    else if (row.verdict === 'foreign') notes.push({ text: 'Other script', tone: 'text-warning' });
    else if (row.verdict === 'clean') notes.push({ text: 'Only the title', tone: 'text-success' });
    else notes.push({ text: `Also says: ${extra.join(' ')}`, tone: 'text-warning', title: extra.join(' ') });
  }
  return (
    <button type='button' disabled={disabled || inUse} aria-pressed={inUse} onClick={onPick}
      aria-label={inUse ? 'In use' : `Use this ${languageName(row.lang)} picture`}
      className={cn('group flex min-w-0 flex-col gap-1 rounded-md text-left focus-ring', !inUse && 'cursor-pointer')}>
      <span className='relative block w-full'>
        <Art url={row.preview} slot={slot} className={cn('ring-2 ring-transparent transition-shadow', inUse ? 'ring-success' : 'group-hover:ring-border')} />
        {inUse && <span className='absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded-full bg-success text-black'><Check className='size-3.5' /></span>}
        {saving && <span className='absolute inset-0 flex items-center justify-center rounded-md bg-background/60'><Spinner /></span>}
      </span>
      <span className='flex w-full items-baseline justify-between gap-2 text-xs'>
        <span className='truncate'>{languageName(row.lang)}</span>
        <span className='shrink-0 font-mono text-[0.68rem] tabular-nums text-muted-foreground' title={`${row.count ?? 0} votes on TMDB, ${row.width}×${row.height}`}>★ {(row.votes ?? 0).toFixed(1)}</span>
      </span>
      {notes.map((note) => <span key={note.text} className={cn('line-clamp-2 text-xs', note.tone)} title={note.title}>{note.text}</span>)}
    </button>
  );
}

// ---- the rules -----------------------------------------------------------------------------------------

function RulesPanel({ draft, standard, changed, trying, count, onChange, onUndo, onStandard, onSave }: {
  draft: ArtworkTuning; standard: ArtworkTuning; changed: boolean; trying: boolean; count: number;
  onChange: (change: Partial<ArtworkTuning>) => void; onUndo: () => void; onStandard: () => void; onSave: () => void;
}) {
  const [fine, setFine] = useState(false);
  const slider = (key: 'look' | 'slack' | 'dark' | 'word_match' | 'block' | 'foreign_share' | 'foreign_min' | 'tone_look',
    label: string, help: string, min: number, max: number, step: number, say: (value: number) => string) => (
    <Rule label={label} help={help} value={say(draft[key])}>
      <Slider value={draft[key]} min={min} max={max} step={step} thumbLabels={[label]}
        onValueChange={(next) => onChange({ [key]: Math.round(Number(next) * 100) / 100 })} />
    </Rule>
  );
  return (
    <Card className='flex flex-col gap-5 p-4 lg:sticky lg:top-0 lg:order-last lg:max-h-[calc(100dvh-7rem)] lg:overflow-y-auto'>
      <div className='flex flex-col gap-2'>
        <Button disabled={!changed || trying} onClick={onSave}>
          {changed && count > 0 ? `Save and change ${count} title${count === 1 ? '' : 's'}` : 'Save'}
        </Button>
        <div className='flex gap-2'>
          <Button size='sm' variant='ghost' disabled={!changed} onClick={onUndo}><RotateCcw data-icon='inline-start' /> Undo</Button>
          <Button size='sm' variant='ghost' disabled={JSON.stringify(draft) === JSON.stringify(standard)} onClick={onStandard}>Standard rules</Button>
        </div>
        <p className='text-xs text-muted-foreground'>Nothing is written until you save. Pictures you chose stay. Anime artwork follows the same rules at its next update.</p>
      </div>

      <Rule label='Title language' help='For the German folders. Automatic takes the German artwork only where the German title is another one.'>
        <Select
          items={LANGUAGES} value={draft.title_language ?? 'setting'}
          onValueChange={(next) => next !== null && onChange({ title_language: next === 'setting' ? null : next as ArtworkTuning['title_language'] })}
        >
          <SelectTrigger aria-label='Title language' className='w-full'><SelectValue /></SelectTrigger>
          <SelectContent><SelectGroup>{LANGUAGES.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup></SelectContent>
        </Select>
      </Rule>
      <Toggle label='Wide logos first' help='Within a language, a wide logo goes before a tall one with more votes.'
        checked={draft.wide > 0} onChange={(on) => onChange({ wide: on ? 1.6 : 0 })} />
      {draft.wide > 0 && (
        <Rule label='Wide means' help='How many times as wide as tall.' value={`${draft.wide.toFixed(1)} : 1`}>
          <Slider value={draft.wide} min={1.2} max={4} step={0.1} thumbLabels={['Wide means']} onValueChange={(next) => onChange({ wide: Math.round(Number(next) * 10) / 10 })} />
        </Rule>
      )}
      {slider('dark', 'Skip dark logos', 'Darker than this and a lighter logo is taken where there is one.', 0, 1, 0.05, (value) => (value === 0 ? 'never' : `under ${Math.round(value * 100)}%`))}
      {slider('slack', 'Extra text allowed', 'Letters beside the title a poster or thumb may still have.', 0, 40, 1, (value) => `${value} letter${value === 1 ? '' : 's'}`)}
      {slider('look', 'Pictures looked at', 'Of each language, best voted first, before the next language is tried.', 1, 15, 1, (value) => String(value))}
      <Toggle label='Thumb without title' help='Where no thumb has the title on it, take one without text rather than none.'
        checked={draft.textless_thumb} onChange={(on) => onChange({ textless_thumb: on })} />

      <Button size='sm' variant='ghost' className='self-start' aria-expanded={fine} onClick={() => setFine((on) => !on)}>{fine ? 'Hide fine tuning' : 'Fine tuning'}</Button>
      {fine && (
        <>
          {slider('word_match', 'Word is the title', 'How much of a word must be found in the title to count as part of it. Lower forgives misread letters.', 0.3, 1, 0.05, (value) => `${Math.round(value * 100)}%`)}
          {slider('block', 'Letters in a row', 'Shorter matches with the title count as chance.', 1, 5, 1, (value) => String(value))}
          {slider('foreign_min', 'Other script from', 'This many non-Latin letters and the picture is passed over.', 1, 15, 1, (value) => `${value} letter${value === 1 ? '' : 's'}`)}
          {slider('foreign_share', 'Or this share of them', 'Of all the letters on the picture.', 0.1, 1, 0.05, (value) => `${Math.round(value * 100)}%`)}
          {slider('tone_look', 'Logos looked at', 'Of each language, for a light one.', 1, 15, 1, (value) => String(value))}
        </>
      )}
    </Card>
  );
}

const LANGUAGES = [
  { value: 'setting', label: 'As in Settings' }, { value: 'auto', label: 'Automatic' }, { value: 'de', label: 'Always German' }, { value: 'en', label: 'Always English' },
];

function Rule({ label, help, value, children }: { label: string; help: string; value?: string; children: ReactNode }) {
  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-baseline justify-between gap-2 text-sm'>
        <span>{label}</span>
        {value && <span className='font-mono text-xs tabular-nums text-muted-foreground'>{value}</span>}
      </div>
      {children}
      <p className='text-xs text-muted-foreground'>{help}</p>
    </div>
  );
}

function Toggle({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className='flex flex-col gap-1'>
      <div className='flex items-center justify-between gap-2 text-sm'>
        <span>{label}</span>
        <Switch checked={checked} aria-label={label} onCheckedChange={onChange} />
      </div>
      <p className='text-xs text-muted-foreground'>{help}</p>
    </div>
  );
}

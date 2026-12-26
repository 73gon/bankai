import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useKept } from '@/lib/kept';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Plus, RefreshCw, Save, Search, Trash2, Undo2, X } from '@/icons';
import { toast } from '@/lib/toast';
import { api, type GenreLanguage, type GenrePlan, type GenreRules, type GenreTitle, type GenreWord } from '@/lib/api';
import { AgeRatingsPanel } from '@/components/age-ratings-panel';
import { Section } from '@/components/section';
import { StatusTag } from '@/components/status-tag';
import {
  Button, Checkbox, Input, InputGroup, InputGroupAddon, InputGroupInput, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue,
  Skeleton, Spinner, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn,
} from '@zonsh/ui';
import { EmptyList } from '@/components/empty-mark';

const CHIP = 'inline-flex h-[22px] items-center gap-1 rounded-item pl-2 pr-0.5 font-mono text-13';
const LANGUAGES: Array<[GenreLanguage, string]> = [['en', 'English'], ['de', 'German']];

/** A genre id from its English name: "Fairy Tales" -> "fairy_tales". */
function slug(name: string) {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function nameOf(rules: GenreRules, id: string, language: GenreLanguage) {
  return rules.vocabulary.find((row) => row.id === id)?.[language] ?? id;
}

/** Which genres a raw genre maps onto; none = dropped. */
function GenrePicker({ rules, value, language, onChange }: { rules: GenreRules; value: string[]; language: GenreLanguage; onChange: (ids: string[]) => void }) {
  return (
    <Popover>
      <PopoverTrigger render={<Button size='sm' variant='secondary' className='max-w-72 justify-start' />}>
        <span className='truncate'>{value.length ? value.map((id) => nameOf(rules, id, language)).join(', ') : 'Dropped'}</span>
      </PopoverTrigger>
      <PopoverContent align='start' className='max-h-80 w-56 overflow-y-auto p-1'>
        <div className='flex flex-col'>
          {rules.vocabulary.map((row) => (
            <label key={row.id} className='menu-row'>
              <Checkbox checked={value.includes(row.id)} onCheckedChange={(next) => onChange(next ? [...value, row.id] : value.filter((id) => id !== row.id))} />
              {row[language]}
            </label>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A genre's sources: the raw genres and keyword tags that give it, each removable; one added by typing. */
function SourceChips({ rules, id, caught, onChange }: {
  rules: GenreRules;
  id: string;
  caught: Map<string, string[]>;
  onChange: (update: (rules: GenreRules) => void) => void;
}) {
  const [text, setText] = useState('');
  const sources = [
    ...Object.entries(rules.genres).filter(([, ids]) => ids.includes(id)).map(([raw]) => ({ kind: 'genres' as const, raw })),
    ...Object.entries(rules.tags).filter(([, ids]) => ids.includes(id)).map(([raw]) => ({ kind: 'tags' as const, raw })),
  ];
  const library = Object.entries(rules.libraries).filter(([, ids]) => ids.includes(id)).map(([name]) => name);

  function add() {
    const value = text.trim().toLowerCase();
    if (!value) return;
    const kind = value.startsWith('#') ? 'tags' : 'genres';
    const raw = value.replace(/^#/, '').trim();
    if (!raw) return;
    onChange((draft) => {
      const ids = draft[kind][raw] ?? [];
      if (!ids.includes(id)) draft[kind][raw] = [...ids, id];
    });
    setText('');
  }

  return (
    <div className='flex flex-wrap items-center gap-1 pointer-coarse:gap-y-[12px]'>
      {library.map((name) => <StatusTag key={'library:' + name} variant='outline' title={`Every title of the ${name} library`}>{name} library</StatusTag>)}
      {sources.map(({ kind, raw }) => {
        const titles = caught.get((kind === 'genres' ? 'genre' : 'tag') + ':' + raw) ?? [];
        const label = kind === 'tags' ? '#' + raw : raw;
        return (
          <span
            key={kind + ':' + raw}
            className={cn(
              CHIP,
              titles.length ? 'bg-lifted' : 'text-muted-foreground shadow-[inset_0_0_0_1px_var(--field-edge)]',
            )}
            title={titles.length ? `${titles.length} titles: ${titles.join(', ')}` : 'No title has it now; kept for one that brings it'}
          >
            {label}
            {titles.length > 0 && <span className='text-muted-foreground'>{titles.length}</span>}
            <button
              type='button'
              aria-label={`Take ${label} off ${nameOf(rules, id, 'en')}`}
              className='hit relative -m-0.5 rounded-sm p-1 text-muted-foreground hover:bg-control-hover hover:text-foreground focus-ring'
              onClick={() => onChange((draft) => {
                const rest = (draft[kind][raw] ?? []).filter((gid) => gid !== id);
                // A raw genre that gives nothing stays, dropped knowingly; a tag that gives nothing goes.
                if (kind === 'tags' && rest.length === 0) delete draft.tags[raw];
                else draft[kind][raw] = rest;
              })}
            >
              <X className='size-3' />
            </button>
          </span>
        );
      })}
      <Input
        size='sm'
        className='h-[24px] min-h-0 w-36 pointer-coarse:h-[36px] px-2 pb-0.5 font-mono text-13'
        placeholder='genre or #tag'
        aria-label={`Add a source to ${nameOf(rules, id, 'en')}`}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } }}
        onBlur={add}
      />
    </div>
  );
}

/** A genre in the list, in its place: dragged by its grip (or moved with the arrow keys once the grip has focus). */
function GenreRow({ row, index, count, bare, open, onOpen }: { row: GenreWord; index: number; count: number | undefined; bare: boolean; open: boolean; onOpen: () => void }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: row.id });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={cn('group flex h-(--row-h) items-center text-13', open ? 'bg-lifted shadow-[inset_3px_0_0_var(--mark),inset_0_-1px_0_var(--border)]' : 'shadow-line hover:bg-raised', isDragging && 'relative z-10 bg-lifted shadow-overlay')}>
      <button type='button' ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={`Move ${row.en}`} className='flex h-full w-7 pointer-coarse:w-[36px] shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground/40 hover:text-foreground focus-ring active:cursor-grabbing'>
        <GripVertical className='size-3.5' />
      </button>
      <button type='button' aria-pressed={open} onClick={onOpen} className='flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pr-3 text-left focus-ring'>
        <span className={cn('w-5 shrink-0 text-right font-mono text-13', open ? 'text-brand' : 'text-muted-foreground')}>{index + 1}</span>
        <span className='min-w-0 truncate font-medium'>{row.en}</span>
        <span className='min-w-0 truncate text-muted-foreground'>{row.de !== row.en && row.de}</span>
        <span className={cn('ml-auto shrink-0 font-mono text-13', bare ? 'text-warning' : 'text-muted-foreground')} title={bare ? 'Nothing gives it' : undefined}>{count ?? 0}</span>
      </button>
    </li>
  );
}

/** The genre open beside the list: its two names, what gives it, the titles that have it. */
function GenreDetail({ row, index, rules, caught, titles, onChange, onRemove, onTitles }: {
  row: GenreWord;
  index: number;
  rules: GenreRules;
  caught: Map<string, string[]>;
  titles: GenreTitle[];
  onChange: (update: (rules: GenreRules) => void) => void;
  onRemove: () => void;
  onTitles: () => void;
}) {
  return (
    <div className='flex flex-col gap-6'>
      <div className='flex flex-wrap items-end gap-2'>
        {LANGUAGES.map(([language, label]) => (
          <label key={language} className='flex w-56 flex-col gap-1 text-12 text-muted-foreground'>
            {label}
            <Input value={row[language]} onChange={(event) => onChange((draft) => { draft.vocabulary[index][language] = event.target.value; })} />
          </label>
        ))}
        <Button variant='ghost' className='ml-auto' onClick={onRemove}><Trash2 data-icon='inline-start' /> Remove</Button>
      </div>
      <Section title='Given by'>
        <div className='border-t border-border pt-2.5'><SourceChips rules={rules} id={row.id} caught={caught} onChange={onChange} /></div>
      </Section>
      <Section title='Titles' note={titles.length} actions={titles.length > 0 && <Button size='sm' variant='ghost' onClick={onTitles}>Edit</Button>}>
        <ul className='gap-x-8 border-t border-border pt-1.5 text-13 sm:columns-2 2xl:columns-3'>
          {titles.map((title) => (
            <li key={title.key + (title.item_id ?? '')} className='flex items-baseline gap-2 py-0.5'>
              <span className='truncate' title={title.name}>{title.name}</span>
              <span className='font-mono text-12 text-muted-foreground'>{title.year}</span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

/** A title's curated genres: each removable, more added from the vocabulary; kept at once as its hand choices. */
function TitleGenres({ title, rules, language, onSaved }: { title: GenreTitle; rules: GenreRules; language: GenreLanguage; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  // Shown at once, before the save and the reload come back; the reload's answer takes over.
  const [shown, setShown] = useState<{ ids: string[]; add: string[]; remove: string[] }>(() => ({
    ids: title.ids, add: title.override?.add ?? [], remove: title.override?.remove ?? [],
  }));
  useEffect(() => setShown({ ids: title.ids, add: title.override?.add ?? [], remove: title.override?.remove ?? [] }), [title]);
  const add = new Set(shown.add);
  const remove = new Set(shown.remove);
  // Jellyfin's own genres a click kept: the title's as before, grey like the rules' (blue said "added").
  const kept = new Set([...(title.kept_from_jellyfin ?? []), ...shown.add.filter((id) => title.jellyfin_only.includes(id))]);

  async function keep(next: { add: Set<string>; remove: Set<string> }, ids: string[]) {
    setShown({ ids, add: [...next.add], remove: [...next.remove] });
    setBusy(true);
    try {
      await api.saveGenreOverride(title.key, { add: [...next.add], remove: [...next.remove] });
      onSaved();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  function take(id: string) {
    const nextAdd = new Set(add);
    const nextRemove = new Set(remove);
    if (nextAdd.has(id)) nextAdd.delete(id);
    // Given by the rules as well: taken away by hand.
    if ((title.reasons[id] ?? []).some((why) => why !== 'added')) nextRemove.add(id);
    void keep({ add: nextAdd, remove: nextRemove }, shown.ids.filter((gid) => gid !== id));
  }

  function give(id: string) {
    const nextAdd = new Set(add);
    const nextRemove = new Set(remove);
    if (nextRemove.has(id)) nextRemove.delete(id);
    else nextAdd.add(id);
    setPicking(false);
    const order = rules.vocabulary.map((row) => row.id);
    void keep({ add: nextAdd, remove: nextRemove }, order.filter((gid) => gid === id || shown.ids.includes(gid)));
  }

  // What the title has not got: neither a genre of it, nor one removed by hand (that one is clicked back).
  const missing = rules.vocabulary.filter((row) => !shown.ids.includes(row.id) && !remove.has(row.id));
  const chips = [
    ...shown.ids.map((id) => {
      const reasons = (title.reasons[id] ?? []).join(', ');
      return (
        <span
          key={id}
          title={kept.has(id) ? "Jellyfin's own genre, kept" : add.has(id) ? 'Added by hand' : reasons}
          className={cn(
            CHIP,
            add.has(id) && !kept.has(id) ? 'bg-info/15 text-info' : 'bg-lifted',
          )}
        >
          {nameOf(rules, id, language)}
          <button
            type='button'
            disabled={busy}
            aria-label={`Take ${nameOf(rules, id, 'en')} off ${title.name}`}
            className='hit relative -m-0.5 rounded-sm p-1 text-muted-foreground hover:bg-control-hover hover:text-foreground focus-ring'
            onClick={() => take(id)}
          >
            <X className='size-3' />
          </button>
        </span>
      );
    }),
    // Only before bankai's first write: once written, Jellyfin no longer has them, and struck through
    // they read as removed by hand.
    ...(title.written ? [] : title.jellyfin_only).filter((id) => !shown.ids.includes(id)).map((id) => (
      <button
        key={'jellyfin:' + id}
        type='button'
        disabled={busy}
        title="Jellyfin has it now, the source does not give it: it goes when bankai writes. Click to keep it."
        className='inline-flex h-[22px] cursor-pointer items-center rounded-item px-2 font-mono text-13 text-warning line-through hover:bg-warning/10 focus-ring'
        onClick={() => give(id)}
      >
        {nameOf(rules, id, language)}
      </button>
    )),
    ...[...remove].map((id) => (
      <button
        key={'removed:' + id}
        type='button'
        disabled={busy}
        title='Removed by hand; click to give it back'
        className='inline-flex h-[22px] cursor-pointer items-center rounded-item px-2 font-mono text-13 text-warning line-through hover:bg-warning/10 focus-ring'
        onClick={() => give(id)}
      >
        {nameOf(rules, id, language)}
      </button>
      )),
  ];
  return (
    <div className={cn('flex flex-wrap items-center gap-1 pointer-coarse:gap-y-[12px]', busy && 'opacity-60')}>
      {chips.slice(0, -1)}
      {/* The plus stays with the last one: alone on a second line it made the row twice as high. */}
      <span className='inline-flex max-w-full items-center gap-1'>
        {chips.slice(-1)}
        <Popover open={picking} onOpenChange={setPicking}>
          <PopoverTrigger render={<Button size='icon-sm' variant='ghost' aria-label={`Add a genre to ${title.name}`} disabled={busy || missing.length === 0} className='size-[22px]' />}>
            <Plus className='size-3.5' />
          </PopoverTrigger>
          <PopoverContent align='start' className='max-h-80 w-56 overflow-y-auto p-1'>
            <div className='flex flex-col'>
              {missing.map((row) => (
                <button key={row.id} type='button' className='menu-row' onClick={() => give(row.id)}>
                  {row[language]}
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      </span>
    </div>
  );
}

type Tab = 'vocabulary' | 'titles' | 'ratings' | 'unmapped';

export default function Genres() {
  const [plan, setPlan] = useState<GenrePlan | null>(null);
  const [draft, setDraft] = useState<GenreRules | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useKept<Tab>('genres.tab', 'vocabulary');
  // The genre open beside the list.
  const [openId, setOpenId] = useKept<string | null>('genres.openId', null);
  const [query, setQuery] = useKept('genres.query', '');
  const [genre, setGenre] = useKept('genres.genre', '');
  const [library, setLibrary] = useKept('genres.library', '');
  const [onlyChanges, setOnlyChanges] = useKept('genres.onlyChanges', false);
  const [fresh, setFresh] = useState({ en: '', de: '' });
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  async function load(refresh = false, keepDraft = false) {
    // The spinner only while there is nothing to show yet, or for a refresh asked for.
    if (refresh || plan === null) setLoading(true);
    try {
      const answer = await api.genres(undefined, refresh);
      // The same answer again (coming back to the tab): the page, and the draft, stay as they are.
      if (answer === plan) return;
      setPlan(answer);
      if (!keepDraft) setDraft(structuredClone(answer.rules));
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); }, []);

  const dirty = plan !== null && draft !== null && JSON.stringify(plan.rules) !== JSON.stringify(draft);
  const language = draft?.language ?? 'en';

  async function save() {
    if (!draft) return;
    setSaving(true);
    try {
      await api.saveGenreRules(draft);
      toast.success('Saved');
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }

  function change(update: (rules: GenreRules) => void) {
    setDraft((current) => {
      if (!current) return current;
      const copy = structuredClone(current);
      update(copy);
      return copy;
    });
  }

  function onDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    change((rules) => {
      const from = rules.vocabulary.findIndex((row) => row.id === active.id);
      const to = rules.vocabulary.findIndex((row) => row.id === over.id);
      rules.vocabulary = arrayMove(rules.vocabulary, from, to);
    });
  }

  function remove(id: string) {
    change((rules) => {
      rules.vocabulary = rules.vocabulary.filter((row) => row.id !== id);
      for (const section of ['genres', 'tags', 'libraries', 'yields'] as const) {
        for (const [raw, ids] of Object.entries(rules[section])) rules[section][raw] = ids.filter((gid) => gid !== id);
        delete rules[section][id];
      }
    });
  }

  function add() {
    const id = slug(fresh.en);
    if (!id || !fresh.de.trim()) return;
    change((rules) => { rules.vocabulary.push({ id, en: fresh.en.trim(), de: fresh.de.trim() }); });
    setFresh({ en: '', de: '' });
    setOpenId(id);
  }

  const caught = useMemo(() => new Map((plan?.catches ?? []).map((row) => [row.kind + ':' + row.raw, row.titles])), [plan]);
  const counts = useMemo(() => new Map((plan?.vocabulary ?? []).map((row) => [row.id, row.titles])), [plan]);
  const libraries = useMemo(() => [...new Set((plan?.titles ?? []).map((row) => row.library))].sort(), [plan]);
  // The filters' choices; '' is every one.
  const genreItems = useMemo(
    () => [{ value: '', label: 'Any genre' }, ...(plan?.vocabulary ?? []).map((row) => ({ value: row.id, label: `${row[plan!.language]} (${row.titles})` }))],
    [plan],
  );
  const libraryItems = useMemo(
    () => [{ value: '', label: 'Any library' }, ...libraries.map((name) => ({ value: name, label: name === 'anime' ? 'Anime' : name }))],
    [libraries],
  );
  // Dropped knowingly: shown where a title carries it; the rest wait for a title that brings them.
  const carried = new Set((plan?.discarded ?? []).map((row) => row.raw));
  const droppedAll = Object.entries(draft?.genres ?? {}).filter(([, ids]) => ids.length === 0).map(([raw]) => raw).sort();
  const dropped = droppedAll.filter((raw) => carried.has(raw));
  const droppedIdle = droppedAll.filter((raw) => !carried.has(raw));
  const needle = query.trim().toLocaleLowerCase();
  const titles = (plan?.titles ?? []).filter((row) =>
    (!onlyChanges || row.changes)
    && (!genre || row.ids.includes(genre) || (row.override?.remove ?? []).includes(genre))
    && (!library || row.library === library)
    && (!needle || row.name.toLocaleLowerCase().includes(needle)));

  if (!plan || !draft) return <Skeleton className='h-96 w-full' />;
  const at = Math.max(0, draft.vocabulary.findIndex((row) => row.id === openId));
  const open = draft.vocabulary[at];
  const given = new Set([...Object.values(draft.genres), ...Object.values(draft.tags), ...Object.values(draft.libraries), ...Object.values(draft.yields ?? {})].flat());
  const canAdd = Boolean(slug(fresh.en) && fresh.de.trim()) && !draft.vocabulary.some((row) => row.id === slug(fresh.en));
  const tabs: Array<[Tab, string, number | null]> = [
    ['vocabulary', 'Genres', draft.vocabulary.length], ['titles', 'Titles', plan.summary.titles], ['ratings', 'Age ratings', null], ['unmapped', 'Unmapped', plan.unmapped.length],
  ];

  return (
    <div className='flex flex-col gap-3'>
      <div className='control-line flex flex-wrap items-center gap-x-4 gap-y-2'>
        <ToggleGroup aria-label='Part' className='flex-wrap' value={[tab]} onValueChange={(value) => value[0] && setTab(value[0] as Tab)}>
          {tabs.map(([value, label, count]) => (
            <ToggleGroupItem key={value} value={value}>{label} {count != null && <span className={cn('font-mono', value === 'unmapped' && count ? 'text-warning' : 'text-muted-foreground')}>{count}</span>}</ToggleGroupItem>
          ))}
        </ToggleGroup>
        <span className='font-mono text-12 text-muted-foreground' title={`${plan.summary.jellyfin} films and shows in Jellyfin, ${plan.summary.anime} anime; ${plan.summary.written} written${plan.write.anime ? ', anime through their NFO files' : ''}`}>
          {plan.write.movies || plan.write.anime ? `${plan.summary.changes} differ from Jellyfin` : <span className='text-warning'>not written to Jellyfin</span>}
        </span>
        <div className='ml-auto flex items-center gap-2'>
          <span className='text-13 text-muted-foreground' title='Jellyfin keeps one name a genre for every user and app'>In Jellyfin</span>
          <ToggleGroup<GenreLanguage> aria-label='Language of the names in Jellyfin' value={[language]} onValueChange={(values) => values[0] && change((rules) => { rules.language = values[0]; })}>
            {LANGUAGES.map(([value, label]) => <ToggleGroupItem<GenreLanguage> key={value} value={value}>{label}</ToggleGroupItem>)}
          </ToggleGroup>
          <Button size='icon-sm' variant='ghost' onClick={() => void load(true, dirty)} disabled={loading} aria-label='Read Jellyfin again' title='Read Jellyfin again'><RefreshCw className={cn(loading && 'animate-spin')} /></Button>
        </div>
      </div>

      {tab === 'vocabulary' && (
        <div className='grid items-start gap-x-10 gap-y-6 md:grid-cols-[21rem_minmax(0,1fr)]'>
          <div className='min-w-0 md:sticky md:top-0'>
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
              <SortableContext items={draft.vocabulary.map((row) => row.id)} strategy={verticalListSortingStrategy}>
                <ol className='border-t border-border max-md:max-h-72 max-md:overflow-y-auto'>
                  {draft.vocabulary.map((row, index) => (
                    <GenreRow key={row.id} row={row} index={index} count={counts.get(row.id)} bare={!given.has(row.id)} open={index === at} onOpen={() => setOpenId(row.id)} />
                  ))}
                </ol>
              </SortableContext>
            </DndContext>
            <form className='flex items-center gap-1.5 pt-2' onSubmit={(event) => { event.preventDefault(); if (canAdd) add(); }}>
              <Input size='sm' placeholder='New, English' aria-label='New genre, English' value={fresh.en} onChange={(event) => setFresh((row) => ({ ...row, en: event.target.value }))} />
              <Input size='sm' placeholder='German' aria-label='New genre, German' value={fresh.de} onChange={(event) => setFresh((row) => ({ ...row, de: event.target.value }))} />
              <Button size='icon-sm' type='submit' variant='secondary' aria-label='Add the genre' disabled={!canAdd}><Plus /></Button>
            </form>
          </div>
          {open && (
            <div className='min-w-0'>
              <GenreDetail
                key={open.id}
                row={open}
                index={at}
                rules={draft}
                caught={caught}
                titles={plan.titles.filter((row) => row.ids.includes(open.id))}
                onChange={change}
                onRemove={() => { remove(open.id); setOpenId(draft.vocabulary[at + 1]?.id ?? null); }}
                onTitles={() => { setGenre(open.id); setQuery(''); setLibrary(''); setOnlyChanges(false); setTab('titles'); }}
              />
            </div>
          )}
        </div>
      )}

      {tab === 'titles' && (
        <>
          <div className='control-line flex flex-wrap items-center gap-2'>
            <InputGroup className='w-56 max-sm:w-full'>
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput placeholder='Title' aria-label='Title' value={query} onChange={(event) => setQuery(event.target.value)} />
            </InputGroup>
            <Choice label='Genre' items={genreItems} value={genre} onChange={setGenre} className='w-52' />
            <Choice label='Library' items={libraryItems} value={library} onChange={setLibrary} className='w-40' />
            <ToggleGroup<'changes' | 'all'> aria-label='Titles shown' value={[onlyChanges ? 'changes' : 'all']} onValueChange={(values) => values[0] && setOnlyChanges(values[0] === 'changes')}>
              <ToggleGroupItem<'changes' | 'all'> value='all'>All</ToggleGroupItem>
              <ToggleGroupItem<'changes' | 'all'> value='changes'>Differ</ToggleGroupItem>
            </ToggleGroup>
            <span className='font-mono text-12 text-muted-foreground'>{titles.length}</span>
          </div>
          {titles.length === 0 ? <EmptyList>Nothing matches</EmptyList> : <Table variant='plain' size='sm' className='table-fixed'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-[27%] max-sm:w-2/5'>Title</TableHead>
                <TableHead>Genres</TableHead>
                <TableHead className='w-[21%] max-lg:hidden'>Jellyfin now</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {titles.map((row) => (
                <TableRow key={row.key + (row.item_id ?? '')}>
                  <TableCell title={`${row.library}, ${row.key}\nfrom ${row.raw_source}: ${row.raw.join(', ') || 'none'}`}>
                    <span className='flex items-baseline gap-2'>
                      <span className='row-name md:truncate max-md:line-clamp-2 max-md:whitespace-normal'>{row.name}</span>
                      <span className='shrink-0 font-mono text-12 text-muted-foreground'>{row.year}</span>
                    </span>
                  </TableCell>
                  <TableCell><TitleGenres title={row} rules={plan.rules} language={plan.language} onSaved={() => void load(false, true)} /></TableCell>
                  <TableCell className='max-lg:hidden'><p className={cn('truncate text-13', row.changes ? 'text-foreground-soft' : 'text-muted-foreground')} title={row.before.join(', ')}>{row.before.join(', ') || '–'}</p></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>}
        </>
      )}

      {tab === 'ratings' && <AgeRatingsPanel />}

      {tab === 'unmapped' && (
        <div className='flex flex-col gap-6'>
          <Section title='No rule' note={plan.unmapped.length || 'none'}>
            {plan.unmapped.length > 0 && (
              <RawTable
                rows={plan.unmapped.map((row) => ({ raw: row.raw, count: row.titles, names: row.examples }))}
                pick={(raw) => <GenrePicker rules={draft} value={draft.genres[raw.toLowerCase()] ?? []} language={language} onChange={(next) => change((rules) => { rules.genres[raw.toLowerCase()] = next; })} />}
              />
            )}
          </Section>
          <Section title='Dropped' note={dropped.length}>
            <RawTable
              rows={dropped.map((raw) => { const names = plan.discarded.find((row) => row.raw === raw)?.titles ?? []; return { raw, count: names.length, names }; })}
              pick={(raw) => <GenrePicker rules={draft} value={[]} language={language} onChange={(next) => change((rules) => { rules.genres[raw] = next; })} />}
            />
            {droppedIdle.length > 0 && <p className='pt-2.5 font-mono text-12 text-muted-foreground'>On no title now: {droppedIdle.join(', ')}</p>}
          </Section>
        </div>
      )}

      {dirty && (
        <div className='sticky bottom-4 z-10 mx-auto flex items-center gap-2 rounded-lg bg-lifted py-1.5 pl-4 pr-1.5 shadow-overlay transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0'>
          <span className='mr-2 text-13 text-foreground-soft'>Genres edited</span>
          <Button size='sm' variant='ghost' onClick={() => setDraft(structuredClone(plan.rules))} disabled={saving}><Undo2 data-icon='inline-start' /> Discard</Button>
          <Button size='sm' onClick={() => void save()} disabled={saving}>{saving ? <Spinner /> : <Save data-icon='inline-start' />} Save</Button>
        </div>
      )}
    </div>
  );
}

function Choice({ label, items, value, onChange, className }: { label: string; items: Array<{ value: string; label: string }>; value: string; onChange: (value: string) => void; className?: string }) {
  return (
    <Select items={items} value={value} onValueChange={(next) => onChange(next ?? '')}>
      <SelectTrigger className={cn('shrink-0', className)} aria-label={label}><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectGroup>{items.map((item) => <SelectItem key={item.value || 'all'} value={item.value}>{item.label}</SelectItem>)}</SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** Raw genres with the titles that bring them, and what each becomes. */
function RawTable({ rows, pick }: { rows: Array<{ raw: string; count: number; names: string[] }>; pick: (raw: string) => ReactNode }) {
  return (
    <ul className='border-t border-border'>
      {rows.map((row) => (
        <li key={row.raw} className='grid min-h-9 grid-cols-[12rem_2.5rem_minmax(0,1fr)_auto] items-center gap-3 text-13 shadow-line max-md:grid-cols-[minmax(0,1fr)_2rem_auto]'>
          <span className='truncate font-medium' title={row.raw}>{row.raw}</span>
          <span className='text-right font-mono'>{row.count}</span>
          <span className='truncate text-muted-foreground max-md:hidden' title={row.names.join(', ')}>{row.names.join(', ')}</span>
          {pick(row.raw)}
        </li>
      ))}
    </ul>
  );
}

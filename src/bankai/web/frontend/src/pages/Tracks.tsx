import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useKept } from '@/lib/kept';
import { Lock } from '@/icons';
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Skeleton, Spinner, Switch, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { BrowserAudio } from '@/components/browser-audio-card';
import { PassLine, PassNote } from '@/components/pass-line';
import { Section } from '@/components/section';
import { UnknownTracksDialog } from '@/components/UnknownTracksDialog';
import { api, type TrackLanguage, type TrackRules, type TrackScope, type TrackScopeName } from '@/lib/api';
import { useEvery } from '@/lib/polling';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';

const SCOPES: Array<{ key: TrackScopeName; label: string }> = [
  { key: 'anime', label: 'Anime' },
  { key: 'shows', label: 'Shows' },
  { key: 'movies', label: 'Films' },
];

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '–';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 2 ? 1 : 0)} ${units[index]}`;
}

function count(value: number) {
  return value.toLocaleString('en-US');
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

/** One kind of track in a library: each language, how much of it there is, kept or taken out. */
function LanguageTable({ title, rows, off, locked, onToggle, onOpen }: {
  title: string;
  rows: TrackLanguage[];
  off: string[];
  /** Always kept: shown without a switch. */
  locked: string[];
  onToggle: (code: string, keep: boolean) => void;
  /** A language opens its tracks, title by title ("Unknown" ones to be given a language). */
  onOpen: (row: TrackLanguage) => void;
}) {
  return (
    <Section title={title} note={rows.length} className='[--page-gutter:0px]'>
      <Table variant='plain' size='sm' className='[&_td:first-child]:pl-0 [&_td:last-child]:pr-0 [&_th:first-child]:pl-0 [&_th:last-child]:pr-0'>
        <TableHeader>
          <TableRow>
            <TableHead className='w-full'>Language</TableHead>
            <TableHead numeric>Files</TableHead>
            <TableHead numeric>Size</TableHead>
            <TableHead numeric className='w-16'>Keep</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const keep = !off.includes(row.code);
            return (
              <TableRow key={row.code}>
                <TableCell>
                  <button
                    type='button'
                    onClick={() => onOpen(row)}
                    className={cn('cursor-pointer text-[13.5px] font-medium hover:text-brand focus-ring', !keep && 'text-muted-foreground line-through', row.code === 'und' && 'text-warning')}
                  >
                    {row.name}
                  </button>
                  <span className='ml-2 font-mono text-[12.5px] text-muted-foreground'>{row.code}</span>
                </TableCell>
                <TableCell numeric className='font-mono text-[13px]' title={count(row.tracks) + ' tracks'}>{count(row.files)}</TableCell>
                <TableCell numeric className='whitespace-nowrap font-mono text-[13px] text-muted-foreground'>{formatBytes(row.bytes)}</TableCell>
                <TableCell numeric>
                  {locked.includes(row.code) ? (
                    <Lock className='ml-auto size-3.5 text-muted-foreground' role='img' aria-label={row.name + ' is always kept'} />
                  ) : (
                    <Switch
                      checked={keep}
                      aria-label={(keep ? 'Take out ' : 'Keep ') + row.name + ' ' + title.toLowerCase()}
                      onCheckedChange={(value) => onToggle(row.code, value)}
                    />
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Section>
  );
}

/** One library's cleanup: on or off, what the switched-off languages change, what was done. */
function ScopePanel({ library, name, scope, update, held, reload }: {
  library: TrackScopeName;
  name: string;
  scope: TrackScope;
  update: (change: (current: TrackScope) => TrackScope) => void;
  /** Libraries with changes not saved yet: the page's polling leaves their rules alone. */
  held: MutableRefObject<Set<TrackScopeName>>;
  reload: () => void;
}) {
  // Shown, never blocking: every switch stays usable while a change is saved.
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [opened, setOpened] = useState<{ kind: 'audio' | 'subtitles'; code: string; name: string } | null>(null);
  const pending = useRef<Partial<TrackRules>>({});
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef(false);
  const { rules, preview } = scope;

  // Leaving the page within the wait still saves what was switched.
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    if (Object.keys(pending.current).length) void api.setTrackRules(library, pending.current).catch(() => undefined);
  }, [library]);

  /** Shown at once; saved a moment later, several quick switches in one request, one request at a time. */
  function save(changes: Partial<TrackRules>, delay = 400) {
    pending.current = { ...pending.current, ...changes };
    update((current) => ({ ...current, rules: { ...current.rules, ...changes } }));
    held.current.add(library);
    setSaving(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), delay);
  }

  async function flush() {
    if (inFlight.current) return; // the save under way sends the rest when it is done
    const changes = pending.current;
    pending.current = {};
    if (!Object.keys(changes).length) return;
    inFlight.current = true;
    let failed = false;
    try {
      const result = await api.setTrackRules(library, changes);
      const more = Object.keys(pending.current).length > 0;
      update((current) => ({ ...current, rules: more ? current.rules : result.rules, preview: result.preview }));
    } catch (error: any) {
      failed = true;
      pending.current = {};
      toast.error(error.message);
    } finally {
      inFlight.current = false;
      if (Object.keys(pending.current).length) void flush();
      else {
        held.current.delete(library);
        setSaving(false);
        if (failed) reload(); // the rules as saved, not as switched
      }
    }
  }

  function toggle(kind: 'audio' | 'subtitles', code: string, keep: boolean) {
    const current = rules[kind];
    save({ [kind]: keep ? current.filter((item) => item !== code) : [...current, code] });
  }

  const nameOf = (code: string) =>
    [...scope.languages.audio, ...scope.languages.subtitles].find((row) => row.code === code)?.name
    ?? ({ ger: 'German', eng: 'English', jpn: 'Japanese' } as Record<string, string>)[code] ?? code;
  const waiting = Object.entries(scope.waiting);

  return (
    <div className='flex flex-col gap-6'>
      <div className='-mx-(--page-gutter)'>
        <PassLine
          name='Take out switched-off languages'
          title='Each file is written anew without them, losslessly. A file never loses its last audio track; files still seeding or changed in the last hour wait.'
          on={rules.enabled}
          onChange={(value) => { if (value) setConfirming(true); else save({ enabled: false }, 0); }}
          figure={preview.files ? formatBytes(preview.bytes) : 'Clean'}
          failed={scope.failed}
        >
          {saving && <Spinner className='size-3.5' />}
          {preview.files > 0 && <PassNote>{count(preview.tracks)} tracks in {count(preview.files)} files{preview.convert ? `, ${preview.convert} into MKV` : ''}</PassNote>}
          {scope.read < scope.files && <PassNote>{count(scope.read)} of {count(scope.files)} files read</PassNote>}
          {scope.current && <PassNote running title={scope.current.path}>{fileName(scope.current.path)}</PassNote>}
          {rules.enabled && waiting.map(([reason, value]) => <PassNote key={reason}>{count(value)} {reason}</PassNote>)}
          {scope.done.files > 0 && (
            <PassNote title={scope.last ? `Last: ${fileName(scope.last.path)}, ${formatBytes(scope.last.saved)}, ${ago(scope.last.at)}` : undefined}>{formatBytes(scope.done.bytes)} freed from {count(scope.done.files)} files</PassNote>
          )}
        </PassLine>
        <BrowserAudio scope={library} />
      </div>

      <div className='grid gap-x-12 gap-y-6 lg:grid-cols-2'>
        <LanguageTable title='Audio' rows={scope.languages.audio} off={rules.audio} locked={scope.protected} onToggle={(code, keep) => toggle('audio', code, keep)} onOpen={(row) => setOpened({ kind: 'audio', code: row.code, name: row.name })} />
        <LanguageTable title='Subtitles' rows={scope.languages.subtitles} off={rules.subtitles} locked={scope.protected} onToggle={(code, keep) => toggle('subtitles', code, keep)} onOpen={(row) => setOpened({ kind: 'subtitles', code: row.code, name: row.name })} />
      </div>
      <UnknownTracksDialog
        scope={opened ? library : null}
        kind={opened?.kind ?? 'audio'}
        language={opened ? { code: opened.code, name: opened.name } : undefined}
        onClose={() => setOpened(null)}
        onChanged={reload}
      />

      <Dialog open={confirming} onOpenChange={(open) => { if (!open) setConfirming(false); }}>
        <DialogContent data-confirm>
          <DialogHeader>
            <DialogTitle>Clean up the {name.toLowerCase()} library?</DialogTitle>
            <DialogDescription>
              {count(preview.files)} file{preview.files === 1 ? '' : 's'} written anew, one at a time. What is taken out is gone for good.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className='flex flex-col gap-2 text-sm'>
            <p><span className='text-muted-foreground'>Audio out:</span> {rules.audio.length ? rules.audio.map(nameOf).join(', ') : 'none'}</p>
            <p><span className='text-muted-foreground'>Subtitles out:</span> {rules.subtitles.length ? rules.subtitles.map(nameOf).join(', ') : 'none'}</p>
          </DialogBody>
          <DialogFooter>
            <Button variant='secondary' onClick={() => setConfirming(false)}>Cancel</Button>
            <Button onClick={() => { setConfirming(false); save({ enabled: true }, 0); }}>Start</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Audio and subtitle languages of the three libraries, each switched off on its own. */
export default function Tracks() {
  const [scopes, setScopes] = useState<Record<TrackScopeName, TrackScope> | null>(null);
  const [tab, setTab] = useKept<TrackScopeName>('tracks.tab', 'anime');
  const held = useRef(new Set<TrackScopeName>());

  async function load() {
    try {
      const fresh = (await api.tracks()).scopes;
      // A library with a switch not saved yet keeps the rules as switched, not as the server had them.
      setScopes((current) => {
        if (!current) return fresh;
        const next = { ...fresh };
        for (const key of held.current) next[key] = { ...fresh[key], rules: current[key].rules };
        return next;
      });
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  // Reading the tracks and cleaning go on in the background: the counts follow.
  useEvery(load, 15000);

  if (scopes === null) return <Skeleton className='h-96 w-full' />;
  const item = SCOPES.find((one) => one.key === tab)!;
  return (
    <div className='flex flex-col gap-3'>
      <ToggleGroup aria-label='Library' value={[tab]} onValueChange={(value) => value[0] && setTab(value[0] as TrackScopeName)}>
        {SCOPES.map((one) => (
          <ToggleGroupItem key={one.key} value={one.key}>
            {one.label} {scopes[one.key].rules.enabled && <span className='size-1.5 rounded-full bg-success' role='img' aria-label='on' />}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {/* Keyed: a switch not saved yet belongs to its library, and is saved when it is left. */}
      <ScopePanel
        key={item.key}
        library={item.key}
        name={item.label}
        scope={scopes[item.key]}
        update={(change) => setScopes((current) => (current ? { ...current, [item.key]: change(current[item.key]) } : current))}
        held={held}
        reload={() => void load()}
      />
    </div>
  );
}

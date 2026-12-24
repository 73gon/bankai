import { useEffect, useMemo, useState, useRef } from 'react';
import { Settings as SettingsIcon, Save, Loader2, Eye, EyeOff, RotateCcw } from 'lucide-react';
import { toast } from '@/lib/toast';
import { api, type SettingRow } from '@/lib/api';
import { Button } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@zonsh/ui';
import { Switch } from '@zonsh/ui';
import { StatusTag } from '@/components/status-tag';
import { Skeleton } from '@zonsh/ui';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@zonsh/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';
import { Empty, EmptyMedia, EmptyTitle } from '@zonsh/ui';

const QUALITY_ITEMS = [
  { value: '1080p', label: '1080p' },
  { value: '2160p', label: '2160p (4K)' },
];

const SETTING_UI: Record<
  string,
  { label: string; description: string; kind?: 'number' | 'quality' | 'paths' | 'switch' | 'choice'; min?: number; step?: number; suffix?: string;
    choices?: Array<{ value: string; label: string }> }
> = {
  'metadata.artwork_title_language': {
    label: 'Artwork title language',
    description: 'The title on the posters and landscape thumbs bankai picks for the German libraries. Automatic takes the English artwork unless the German title is another name. Cinema-advertisement artwork (actors, taglines, dates) is passed over for clean artwork either way; the English libraries always take English.',
    kind: 'choice',
    choices: [
      { value: 'auto', label: 'Automatic: German where the title differs' },
      { value: 'de', label: 'Always German' },
      { value: 'en', label: 'Always English' },
    ],
  },
  'metadata.tmdb_api_key': { label: 'TMDB API key', description: 'Titles, artwork, genres and age ratings of films and shows come from TMDB.' },
  'notifications.webhook_url': { label: 'Discord webhook', description: 'Where bankai sends its messages.' },
  'notifications.on_success': { label: 'Tell me when a job is done', description: '' },
  'notifications.on_failure': { label: 'Tell me when a job fails', description: '' },
  'output.directory': { label: 'Staging folder', description: 'Finished files wait here for review or transfer. On the same drive as the library, moving them is instant.' },
  'output.skip_existing': { label: 'Skip files already there', description: 'A job leaves an output that exists as it is.' },
  'scraper.interactive_pick': { label: 'Ask which result to take', description: 'On the command line only: choose the streaming site’s match by hand.' },
  'transfer.root': { label: 'Media folder', description: 'The folder the libraries below are in.' },
  'transfer.movies_dir': { label: 'Movies folder', description: 'Where finished films go.' },
  'transfer.shows_dir': { label: 'Shows folder', description: 'Where finished shows go.' },
  'web.host': { label: 'Listen address', description: 'Takes effect after a restart of bankai-web.' },
  'web.port': { label: 'Port', description: 'Takes effect after a restart of bankai-web.', kind: 'number', min: 1, step: 1 },
  'web.max_direct_downloads': { label: 'Films and shows at once', description: 'Torrents downloaded side by side; the rest wait in the queue. One without a working seed does not count.', kind: 'number', min: 1, step: 1 },
  'web.max_concurrent_jobs': { label: 'Jobs at once', description: 'Download and dub jobs running side by side; the rest wait in the queue.', kind: 'number', min: 1, step: 1 },
  'web.transcode_fallback': { label: 'Convert previews when needed', description: 'A video the browser cannot play is converted for the review.' },
  'web.server_anime_dirs': { label: 'Anime directories', description: 'Roots the Folders page lists for anime. One per line.', kind: 'paths' },
  'web.server_movie_dirs': {
    label: 'Movie directories',
    description: 'Roots the Movies & Shows library scans for films. One per line.',
    kind: 'paths',
  },
  'web.server_show_dirs': {
    label: 'Show directories',
    description: 'Roots the Movies & Shows library scans for series. One per line.',
    kind: 'paths',
  },
  'selector.preferred_resolutions': {
    label: 'Preferred quality',
    description: 'Try this resolution first, then fall back to the other HQ option.',
    kind: 'quality',
  },
  'selector.min_size_gib': {
    label: 'Minimum torrent size',
    description: 'Ignore suspiciously small HQ releases.',
    kind: 'number',
    min: 0,
    step: 0.5,
    suffix: 'GiB',
  },
  'selector.max_size_gib': {
    label: 'Maximum torrent size',
    description: 'Do not download releases larger than this.',
    kind: 'number',
    min: 0.5,
    step: 0.5,
    suffix: 'GiB',
  },
  'selector.german_release_first': {
    label: 'German release first',
    description: 'Before taking the German track from a stream and syncing it, look for a torrent that has German audio itself; taken as it is, nothing to sync.',
    kind: 'switch',
  },
  'avistaz.username': {
    label: 'AvistaZ login',
    description: 'Your avistaz.to member name. AvistaZ has Asian films and shows, some with German audio: the Torrents page and the German review search it.',
  },
  'avistaz.password': {
    label: 'AvistaZ password',
    description: 'Kept in config.toml.',
  },
  'avistaz.pid': {
    label: 'AvistaZ PID',
    description: 'The passkey on your avistaz.to profile page. A private tracker: its downloads seed until the hit-and-run rule is met (74 hours for 1 GB up to 472 for 1000 GB, or 90% uploaded back), then go.',
  },
  'cinemaz.username': {
    label: 'CinemaZ login',
    description: 'Your cinemaz.to member name. CinemaZ is the same network\'s site for films and shows from outside Asia, with an account of its own: searched where AvistaZ is.',
  },
  'cinemaz.password': {
    label: 'CinemaZ password',
    description: 'Kept in config.toml.',
  },
  'cinemaz.pid': {
    label: 'CinemaZ PID',
    description: 'The passkey on your cinemaz.to profile page. Its downloads seed by the same rule as AvistaZ\'s.',
  },
  'selector.min_seeders': {
    label: 'Minimum seeders',
    description: 'Only consider torrents with at least this many seeders.',
    kind: 'number',
    min: 0,
    step: 1,
  },
};

const SELECTOR_ORDER = [
  'selector.german_release_first',
  'selector.preferred_resolutions',
  'selector.min_size_gib',
  'selector.max_size_gib',
  'selector.min_seeders',
];

function labelize(key: string) {
  return key
    .split(/[._]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// The section is the config table the key belongs to, e.g. "metadata.tmdb_api_key" -> "metadata".
function sectionOf(key: string): string {
  const dot = key.indexOf('.');
  return dot > 0 ? key.slice(0, dot) : 'general';
}

// Show just the field name inside a section (drop the section prefix).
function fieldLabel(key: string): string {
  if (SETTING_UI[key]) return SETTING_UI[key].label;
  const dot = key.indexOf('.');
  return labelize(dot > 0 ? key.slice(dot + 1) : key);
}

const SECTIONS: Record<string, string> = {
  selector: 'HQ torrent downloads', avistaz: 'AvistaZ', cinemaz: 'CinemaZ', web: 'Web interface', output: 'Staging', transfer: 'Library folders', scraper: 'Streaming sites',
};

function sectionLabel(section: string): string {
  return SECTIONS[section] ?? labelize(section);
}

function valuesEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/** Which half of the settings a page shows.
 *
 *  There is one config behind two pages: the Movies & Shows page carries what
 *  belongs to that library, and the global page carries the rest. Anime keeps
 *  its own page and its keys are left on the global one rather than hidden,
 *  so nothing becomes unreachable if that page does not cover all of them.
 */
export type SettingsScope = 'mas' | 'global' | 'all';

const MAS_SECTIONS = new Set(['scraper', 'selector', 'avistaz', 'cinemaz']);
const MAS_KEYS = new Set(['web.server_movie_dirs', 'web.server_show_dirs']);

function inScope(key: string, scope: SettingsScope): boolean {
  if (scope === 'all') return true;
  const mas = MAS_SECTIONS.has(sectionOf(key)) || MAS_KEYS.has(key);
  return scope === 'mas' ? mas : !mas;
}

export default function Settings({ scope = 'all' }: { scope?: SettingsScope } = {}) {
  const [rows, setRows] = useState<SettingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);

  // The last answer: the same one again (coming back to the tab) leaves the page as it is.
  const lastAnswer = useRef<unknown>(null);

  async function load() {
    // The spinner only while there is nothing to show yet.
    if (lastAnswer.current === null) setLoading(true);
    try {
      const r = await api.settings();
      if (r === lastAnswer.current) return;
      lastAnswer.current = r;
      setRows(r.settings.filter((row) => !row.key.startsWith('anime.') && !row.key.startsWith('manga.') && row.key !== 'transfer.anime_shows_dir'));
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  const dirtyKeys = Object.keys(edits);
  const dirtyCount = dirtyKeys.length;

  function currentValue(row: SettingRow) {
    return row.key in edits ? edits[row.key] : (row.value ?? '');
  }

  function setEdit(key: string, value: any, original: any) {
    setEdits((e) => {
      const n = { ...e };
      // Drop the edit if it matches the original value again.
      if (valuesEqual(value, original) || (value === '' && (original === undefined || original === null || original === ''))) {
        delete n[key];
      } else {
        n[key] = value;
      }
      return n;
    });
  }

  async function saveAll() {
    if (dirtyCount === 0) return;
    if (validationError) {
      toast.error(validationError);
      return;
    }
    setSaving(true);
    let ok = 0;
    const keysToSave = [...dirtyKeys];
    // Each API write is validated independently. When both size bounds move
    // past an old bound, save the outward bound first so the intermediate
    // config is valid too (for example 0.5–80 GiB -> 90–100 GiB).
    const minKey = 'selector.min_size_gib';
    const maxKey = 'selector.max_size_gib';
    if (keysToSave.includes(minKey) && keysToSave.includes(maxKey)) {
      const originalMin = Number(rows.find((r) => r.key === minKey)?.value);
      const originalMax = Number(rows.find((r) => r.key === maxKey)?.value);
      const minIndex = keysToSave.indexOf(minKey);
      const maxIndex = keysToSave.indexOf(maxKey);
      if (minSize > originalMax && maxIndex > minIndex) {
        [keysToSave[minIndex], keysToSave[maxIndex]] = [keysToSave[maxIndex], keysToSave[minIndex]];
      } else if (maxSize < originalMin && minIndex > maxIndex) {
        [keysToSave[minIndex], keysToSave[maxIndex]] = [keysToSave[maxIndex], keysToSave[minIndex]];
      }
    }
    try {
      for (const key of keysToSave) {
        await api.setSetting(key, edits[key]);
        ok++;
      }
      toast.success(`Saved ${ok} change${ok === 1 ? '' : 's'}`);
      setEdits({});
      await load();
    } catch (e: any) {
      toast.error(`${e.message}${ok ? ` (${ok} saved before error)` : ''}`);
      await load();
    } finally {
      setSaving(false);
    }
  }

  // Group rows by section, preserving first-seen order.
  const groups = useMemo(() => {
    const map = new Map<string, SettingRow[]>();
    for (const row of rows) {
      if (!inScope(row.key, scope)) continue;
      const s = sectionOf(row.key);
      if (!map.has(s)) map.set(s, []);
      map.get(s)!.push(row);
    }
    const selectorRows = map.get('selector');
    if (selectorRows) {
      selectorRows.sort((a, b) => SELECTOR_ORDER.indexOf(a.key) - SELECTOR_ORDER.indexOf(b.key));
    }
    return Array.from(map.entries());
  }, [rows, scope]);

  function valueForKey(key: string): any {
    const row = rows.find((r) => r.key === key);
    return row ? currentValue(row) : undefined;
  }

  // Only judge fields this page is showing. The torrent selector lives on
  // the Movies & Shows page, and a size complaint raised here would name
  // settings that are not on screen while disabling a Save button that
  // cannot reach them.
  const judgesSelector = groups.some(([section]) => section === 'selector');
  const minSize = Number(valueForKey('selector.min_size_gib'));
  const maxSize = Number(valueForKey('selector.max_size_gib'));
  const minSeeders = Number(valueForKey('selector.min_seeders'));
  const validationError = !judgesSelector
    ? null
    : !Number.isFinite(minSize) || minSize < 0
      ? 'Minimum torrent size must be zero or greater.'
      : !Number.isFinite(maxSize) || maxSize <= 0
        ? 'Maximum torrent size must be greater than zero.'
        : minSize > maxSize
          ? 'Minimum torrent size cannot exceed the maximum.'
          : !Number.isInteger(minSeeders) || minSeeders < 0
            ? 'Minimum seeders must be a whole number of zero or greater.'
            : null;

  return (
    <div className='mx-auto max-w-5xl pb-16'>
      <header className='flex flex-wrap items-end justify-between gap-4 pb-2'>
        <div className='flex items-center gap-2'>
          {dirtyCount > 0 && (
            <Button variant='ghost' onClick={() => setEdits({})} disabled={saving}>
              <RotateCcw data-icon='inline-start' /> Discard
            </Button>
          )}
          <Button onClick={saveAll} disabled={saving || dirtyCount === 0 || Boolean(validationError)}>
            {saving ? <Loader2 data-icon='inline-start' className='animate-spin' /> : <Save data-icon='inline-start' />}
            {dirtyCount > 0 ? `Save ${dirtyCount} change${dirtyCount === 1 ? '' : 's'}` : 'Saved'}
          </Button>
        </div>
      </header>

      {loading ? (
        <div className='space-y-3'>
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} shape='field' />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyMedia><SettingsIcon /></EmptyMedia>
          <EmptyTitle>No editable settings.</EmptyTitle>
        </Empty>
      ) : (
        <div>
          {validationError && (
            <p className='mb-4 rounded-control border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive'>
              {validationError}
            </p>
          )}
          {groups.map(([section, sectionRows]) => (
            <section
              key={section}
              className='grid gap-x-10 gap-y-6 border-t border-border/60 py-8 last:border-b md:grid-cols-[168px_1fr]'
            >
              <h2 className='eyebrow md:pt-1.5'>{sectionLabel(section)}</h2>
              <div className='flex flex-col gap-6'>
                {sectionRows.map((row) => {
                  const isBool = typeof row.value === 'boolean';
                  const val = currentValue(row);
                  const original = row.value ?? '';
                  const dirty = row.key in edits;
                  const ui = SETTING_UI[row.key];
                  return (
                    <div key={row.key} className='flex flex-wrap items-start justify-between gap-x-6 gap-y-2'>
                      <div className='min-w-0 space-y-1'>
                        <div className='flex items-center gap-2'>
                          <span className='text-foreground'>{fieldLabel(row.key)}</span>
                          {dirty && (
                            <Tooltip>
                              <TooltipTrigger render={<span aria-label='Unsaved change' className='h-1.5 w-1.5 rounded-full bg-primary' />} />
                              <TooltipContent>Unsaved change</TooltipContent>
                            </Tooltip>
                          )}
                          {row.secret && (row.is_set ? <StatusTag variant='success'>Set</StatusTag> : <StatusTag variant='muted'>Unset</StatusTag>)}
                        </div>
                        {ui?.description && <p className='max-w-md text-xs text-muted-foreground'>{ui.description}</p>}
                      </div>

                      <div className='flex items-center gap-2'>
                        {isBool ? (
                          <Switch aria-label={fieldLabel(row.key)} checked={Boolean(val)} onCheckedChange={(v) => setEdit(row.key, v, original)} />
                        ) : ui?.kind === 'quality' ? (
                          <Select
                            items={QUALITY_ITEMS}
                            value={Array.isArray(val) && val[0] === '1080p' ? '1080p' : '2160p'}
                            onValueChange={(v) => { if (v) setEdit(row.key, [v, v === '2160p' ? '1080p' : '2160p'], original); }}
                          >
                            <SelectTrigger aria-label={fieldLabel(row.key)} className='w-72'>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                <SelectItem value='1080p'>1080p</SelectItem>
                                <SelectItem value='2160p'>2160p (4K)</SelectItem>
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        ) : ui?.kind === 'choice' && ui.choices ? (
                          <Select
                            items={ui.choices}
                            value={String(val ?? '')}
                            onValueChange={(v) => { if (v) setEdit(row.key, v, original); }}
                          >
                            <SelectTrigger aria-label={fieldLabel(row.key)} className='w-72'>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {ui.choices.map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        ) : ui?.kind === 'paths' ? (
                          <textarea
                            aria-label={fieldLabel(row.key)}
                            data-slot='textarea'
                            rows={Math.max(2, String(Array.isArray(val) ? val.join('\n') : (val ?? '')).split('\n').length)}
                            value={Array.isArray(val) ? val.join('\n') : (val ?? '')}
                            spellCheck={false}
                            onChange={(e) => setEdit(row.key, e.target.value.split('\n'), original)}
                            className='w-96 resize-y material-field rounded-control px-3 py-2 font-mono text-xs outline-none'
                          />
                        ) : ui?.kind === 'number' ? (
                          <div className='flex items-center gap-2'>
                            <Input
                              aria-label={fieldLabel(row.key)}
                              type='number'
                              min={ui.min}
                              step={ui.step}
                              value={val ?? ''}
                              onChange={(e) => setEdit(row.key, e.target.value === '' ? '' : Number(e.target.value), original)}
                              className='w-60 text-right'
                            />
                            {ui.suffix && <span className='w-10 text-xs text-muted-foreground'>{ui.suffix}</span>}
                          </div>
                        ) : (
                          <InputGroup className='w-72'>
                            <InputGroupInput
                              aria-label={fieldLabel(row.key)}
                              type={row.secret && !reveal[row.key] ? 'password' : 'text'}
                              value={val ?? ''}
                              placeholder={row.secret ? 'not set' : ''}
                              onChange={(e) => setEdit(row.key, e.target.value, original)}
                            />
                            {row.secret && (
                              <InputGroupAddon align='inline-end'>
                                <InputGroupButton
                                  variant='ghost'
                                  size='icon'
                                  aria-label={reveal[row.key] ? 'Hide value' : 'Show value'}
                                  onClick={() => setReveal((r) => ({ ...r, [row.key]: !r[row.key] }))}
                                >
                                  {reveal[row.key] ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
                                </InputGroupButton>
                              </InputGroupAddon>
                            )}
                          </InputGroup>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

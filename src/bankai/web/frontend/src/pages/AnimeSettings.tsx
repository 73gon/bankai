import { useEffect, useMemo, useState } from 'react';
import { Image, Play, RefreshCw, Shuffle } from '@/icons';
import { Button, Input, Spinner, Switch, ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { Fact, Facts, LinesField, NumberField, numberFault, SecretField, Setting, SettingsForm, TextField, type SettingsPart } from '@/components/settings-form';
import { api, type AnimeAutomationStatus, type SettingRow } from '@/lib/api';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';

/** A setting's name; what it does and the rest are on hover. */
type Meta = { label: string; hint: string; more?: string; suffix?: string };

const META: Record<string, Meta> = {
  'anime.enabled': {
    label: 'Automatic downloads',
    hint: 'Follow Erai-raws on Nyaa and download what qualifies.',
    more: 'Every automatic item needs a trusted Erai-raws upload, German subtitles it lists, one clear AniList match, and a subtitle check after the download.',
  },
  'anime.backfill_enabled': {
    label: 'Historical backfill',
    hint: "Work through Erai-raws' older releases too.",
    more: 'Every 2160p and 1080p release is indexed first; 720p only fills old episodes that have nothing better.',
  },
  'anime.german_avc_fallback': {
    label: 'AVC when HEVC lacks German',
    hint: 'Take the AVC encode when only it lists German subtitles.',
    more: "Erai-raws does not give every encode the same subtitles. German is required; HEVC is only preferred.",
  },
  'anime.auto_download_new': {
    label: 'New episodes by themselves',
    hint: 'Download an episode aired in the last two weeks once a release with German is found.',
    more: 'Only for shows whose episode before is in the library. Older missing episodes stay as "N available" until you download them.',
  },
  'anime.max_hevc_upgrades_per_cycle': {
    label: 'HEVC upgrades per cycle',
    hint: 'AVC episodes swapped for their HEVC encode each cycle; 0 stops it.',
    more: 'HEVC is about half the size for the same episode.',
  },
  'anime.rss_url': {
    label: 'Nyaa feed',
    hint: "Erai-raws' uploader RSS on nyaa.si.",
    more: "Only an HTTPS Nyaa feed of Erai-raws is accepted, not the RSS of Erai-raws' own website.",
  },
  'anime.erai_feed_token': {
    label: 'Erai-raws feed token',
    hint: 'Lets bankai read which subtitles each release has.',
    more: 'On any show page on erai-raws.info, right-click FHD under RSS Links, copy the link and paste it here: bankai keeps only its token, and trusts that list over the Nyaa description.',
  },
  'anime.erai_username': {
    label: 'Erai-raws login',
    hint: 'Your erai-raws.info member name or e-mail.',
    more: 'Erai-raws often uploads German subtitles days after a release, into a members-only folder. With the login, such a release is taken with that file beside it, and library episodes without German get it added.',
  },
  'anime.erai_password': {
    label: 'Erai-raws password',
    hint: 'Kept in config.toml.',
    more: 'After a refused login bankai waits an hour before trying again, or until it is changed here.',
  },
  'anime.animez_username': {
    label: 'AnimeZ login',
    hint: 'Your animez.to member name.',
    more: "AnimeZ (the AvistaZ network's anime tracker, once AnimeTorrents) is one of Search's sources. Its releases say which audio and subtitle languages they have, so Search filters by both, as it does nekobt's.",
  },
  'anime.animez_password': {
    label: 'AnimeZ password',
    hint: 'Kept in config.toml.',
  },
  'anime.animez_pid': {
    label: 'AnimeZ PID',
    hint: 'The passkey on your animez.to profile page.',
    more: 'A private tracker: a download keeps seeding until the hit-and-run rule is met (74 hours for 1 GB up to 472 for 1000 GB, or 90% uploaded back), then bankai removes it. Leaving earlier counts as a hit and run there.',
  },
  'transfer.anime_shows_dir': {
    label: 'Library folder',
    hint: 'Where shows are laid out for Jellyfin.',
    more: 'Each show is laid out by its AniList entries, with the NFO files Jellyfin reads.',
  },
  'anime.min_free_space_gib': { label: 'Free-space reserve', hint: 'New downloads pause at or below this.', suffix: 'GiB' },
  'anime.max_concurrent_transfers': {
    label: 'Published at once',
    hint: 'Finished downloads moved into the library at the same time.',
    more: 'Downloading is not limited here: qBittorrent decides how many run at once.',
  },
  'anime.poll_interval_seconds': { label: 'Feed check every', hint: 'How often the Nyaa feed is read.', suffix: 's' },
  'anime.settle_minutes': { label: 'Settling window', hint: 'Waits for other encodes before choosing the best.', suffix: 'min' },
  'anime.max_enqueues_per_cycle': {
    label: 'Episodes per cycle',
    hint: 'Checked episodes queued per cycle.',
    more: 'A large ordered backlog is fine: qBittorrent controls how many download at once.',
  },
  'anime.backfill_request_delay_seconds': { label: 'Backfill page delay', hint: 'Pause between older catalogue pages.', suffix: 's' },
};

const SECTIONS: Array<{ id: string; title: string; keys: string[] }> = [
  { id: 'automation', title: 'Automation', keys: ['anime.enabled', 'anime.auto_download_new', 'anime.backfill_enabled', 'anime.german_avc_fallback', 'anime.max_hevc_upgrades_per_cycle'] },
  { id: 'sources', title: 'Sources', keys: ['anime.rss_url', 'anime.erai_feed_token', 'anime.erai_username', 'anime.erai_password', 'anime.animez_username', 'anime.animez_password', 'anime.animez_pid'] },
  { id: 'storage', title: 'Storage', keys: ['transfer.anime_shows_dir', 'anime.min_free_space_gib', 'anime.max_concurrent_transfers'] },
  { id: 'pacing', title: 'Pacing', keys: ['anime.poll_interval_seconds', 'anime.settle_minutes', 'anime.max_enqueues_per_cycle', 'anime.backfill_request_delay_seconds'] },
];

// Shown by their own sections (Search, Episode pictures, Artwork), not as plain rows.
const OWN_KEYS = new Set([
  'anime.publishers', 'anime.nekobt_languages',
  'anime.thumbs_enabled', 'anime.thumb_mode', 'anime.thumb_percent', 'anime.thumb_time_seconds', 'anime.thumb_width',
  'anime.artwork_tmdb', 'metadata.tmdb_api_key',
]);
const THUMB_KEYS = ['anime.thumb_mode', 'anime.thumb_percent', 'anime.thumb_time_seconds', 'anime.thumb_width'];
const LIMITS: Record<string, [number, number]> = { 'anime.thumb_percent': [1, 99], 'anime.thumb_width': [320, 3840], 'anime.max_hevc_upgrades_per_cycle': [0, 500] };
const PLACED = new Set(SECTIONS.flatMap((section) => section.keys));

/** Seconds as m:ss. */
function clock(seconds: number) {
  const whole = Math.max(0, Math.round(seconds));
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}

export default function AnimeSettings() {
  const [rows, setRows] = useState<SettingRow[]>([]);
  const [status, setStatus] = useState<AnimeAutomationStatus | null>(null);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // A frame as the episode-picture setting being edited would take it.
  const [preview, setPreview] = useState<{ url: string; episode: string; position: number } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [sample, setSample] = useState(0);

  async function load() {
    // The skeleton only while there is nothing to show yet: coming back keeps the page.
    if (!rows.length) setLoading(true);
    try {
      const [settings, automation] = await Promise.all([api.settings(), api.animeAutomation()]);
      setRows(settings.settings.filter((row) => row.key.startsWith('anime.') || row.key === 'transfer.anime_shows_dir' || row.key === 'metadata.tmdb_api_key'));
      setStatus(automation);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      void api.animeAutomation().then(setStatus).catch(() => {});
    }, 15000);
    return () => window.clearInterval(timer);
  }, []);
  const dirty = useMemo(() => Object.keys(edits), [edits]);

  // Rows no section names (a setting added later) still show, under Other.
  const others = rows.filter((row) => !PLACED.has(row.key) && !OWN_KEYS.has(row.key));

  async function save() {
    setBusy(true);
    try {
      for (const key of dirty) await api.setSetting(key, edits[key]);
      toast.success(dirty.some((key) => THUMB_KEYS.includes(key))
        ? 'Saved; every episode picture is taken again, about 20 a minute'
        : 'Saved');
      setEdits({});
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    setBusy(true);
    try {
      setStatus(await api.runAnimeAutomation());
      toast.success('Erai-raws check started');
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  function value(row: SettingRow) {
    return row.key in edits ? edits[row.key] : row.value;
  }

  function setting(key: string): any {
    const row = rows.find((item) => item.key === key);
    return row ? value(row) : undefined;
  }

  function edit(key: string, next: any) {
    const row = rows.find((item) => item.key === key);
    setEdits((old) => {
      const { [key]: _was, ...rest } = old;
      const was = Array.isArray(row?.value) ? row.value.join('\n') : row?.value ?? '';
      return row && next === was ? rest : { ...rest, [key]: next };
    });
  }

  async function showPreview(next = sample) {
    setPreviewing(true);
    try {
      const frame = await api.thumbPreview({
        mode: setting('anime.thumb_mode') ?? 'percent',
        percent: Number(setting('anime.thumb_percent') ?? 50),
        time_seconds: Number(setting('anime.thumb_time_seconds') ?? 600),
        width: Number(setting('anime.thumb_width') ?? 960),
        sample: next,
      });
      setPreview((old) => {
        if (old) URL.revokeObjectURL(old.url);
        return frame;
      });
      setSample(next);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setPreviewing(false);
    }
  }

  async function regenerate() {
    try {
      await api.regenerateThumbs();
      toast.success('Every episode picture is taken again, about 20 a minute');
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  /** What is wrong with an edited number; the first one is said in the bar. */
  function faultOf(key: string) {
    if (typeof rows.find((row) => row.key === key)?.value !== 'number') return null;
    return numberFault(META[key]?.label ?? (key === 'anime.thumb_width' ? 'Width' : 'Share'), edits[key], ...(LIMITS[key] ?? []));
  }
  const faulty = dirty.find(faultOf);

  /** A plain setting's line: a switch, a number with its unit, or a (secret) text. */
  function line(key: string) {
    const row = rows.find((item) => item.key === key);
    if (!row) return null;
    const meta = META[key] ?? { label: key, hint: '' };
    const current = value(row);
    const set = (next: any) => edit(key, next);
    return (
      <Setting key={key} label={meta.label} unit={meta.suffix} title={[meta.hint, meta.more].filter(Boolean).join('\n\n') || undefined} edited={key in edits}>
        {typeof row.value === 'boolean' ? <Switch checked={Boolean(current)} onCheckedChange={set} aria-label={meta.label} />
          : typeof row.value === 'number' ? <NumberField label={meta.label} value={current} invalid={key === faulty} onChange={set} />
          : row.secret ? <SecretField label={meta.label} value={current} isSet={row.is_set} onChange={set} />
          : <TextField label={meta.label} value={current} onChange={set} />}
      </Setting>
    );
  }

  const thumbMode: string = setting('anime.thumb_mode') ?? 'percent';
  const timed = thumbMode === 'time';
  const thumbSeconds = Number(setting('anime.thumb_time_seconds') ?? 600);
  const tmdbKey = rows.find((row) => row.key === 'metadata.tmdb_api_key');

  const share = <NumberField label='Share of the episode' value={setting('anime.thumb_percent')} min={1} max={99} invalid={faulty === 'anime.thumb_percent'} onChange={(next) => edit('anime.thumb_percent', next)} />;

  const has = (key: string) => rows.some((row) => row.key === key);
  const touched = (...keys: string[]) => keys.some((key) => key in edits);

  const parts: SettingsPart[] = [
    ...SECTIONS.map((section) => ({ id: section.id, title: section.title, edited: touched(...section.keys), children: section.keys.map(line) })),
    {
      id: 'artwork', title: 'Artwork', edited: touched('anime.artwork_tmdb', 'metadata.tmdb_api_key'),
      children: (
        <>
          <Setting label='From TMDB' title="Backdrops, logos, landscape and season posters. Off keeps only AniList's poster and banner; pictures chosen by hand stay either way." edited={touched('anime.artwork_tmdb')}>
            <Switch checked={Boolean(setting('anime.artwork_tmdb'))} onCheckedChange={(next) => edit('anime.artwork_tmdb', next)} aria-label='Artwork from TMDB' />
          </Setting>
          {tmdbKey && (
            <Setting label='TMDB API key' title='v3 key or v4 read token, from themoviedb.org under Settings, API.' edited={touched(tmdbKey.key)}>
              <SecretField label='TMDB API key' value={value(tmdbKey)} isSet={tmdbKey.is_set} onChange={(next) => edit(tmdbKey.key, next)} />
            </Setting>
          )}
        </>
      ),
    },
    {
      id: 'search', title: 'Search', edited: touched('anime.publishers', 'anime.nekobt_languages'),
      children: (
        <>
          {has('anime.publishers') && (
            <Setting tall label='Publishers' title='Release groups the publisher filter offers, one a line. Matched without spaces or punctuation: "PHT Mini" finds [PHTMini].' edited={touched('anime.publishers')}>
              <LinesField label='Publishers' value={setting('anime.publishers')} onChange={(text) => edit('anime.publishers', text)} />
            </Setting>
          )}
          {has('anime.nekobt_languages') && (
            <Setting tall label='nekobt languages' title="The codes nekobt.to's language filters offer, one a line: de, en, ja, pt-br, es-419, zh-hans." edited={touched('anime.nekobt_languages')}>
              <LinesField label='nekobt languages' value={setting('anime.nekobt_languages')} onChange={(text) => edit('anime.nekobt_languages', text)} />
            </Setting>
          )}
        </>
      ),
    },
    {
      id: 'pictures', title: 'Episode pictures', edited: touched('anime.thumbs_enabled', ...THUMB_KEYS),
      actions: <Button variant='ghost' size='sm' onClick={() => void regenerate()} disabled={busy}><RefreshCw data-icon='inline-start' /> Take all again</Button>,
      children: (
        <>
          <Setting label='Take pictures' title="Each episode's picture in Jellyfin, from the video itself, written as <episode>-thumb.jpg. Off: no new ones; those there stay." edited={touched('anime.thumbs_enabled')}>
            <Switch checked={Boolean(setting('anime.thumbs_enabled'))} onCheckedChange={(next) => edit('anime.thumbs_enabled', next)} aria-label='Take episode pictures' />
          </Setting>
          <Setting label='Position' unit={timed ? 'min : s' : '%'} title='A new position or width takes every picture again, about 20 a minute.' edited={touched('anime.thumb_mode', timed ? 'anime.thumb_time_seconds' : 'anime.thumb_percent')}>
            <ToggleGroup aria-label='Position' value={[thumbMode]} onValueChange={(values) => { if (values[0]) edit('anime.thumb_mode', values[0]); }}>
              <ToggleGroupItem value='percent'>Share</ToggleGroupItem>
              <ToggleGroupItem value='time'>Time</ToggleGroupItem>
            </ToggleGroup>
            {timed ? (
              <span className='flex items-center gap-1 font-mono text-12 text-muted-foreground'>
                <Input className='w-14 text-right' type='number' min={0} aria-label='Minutes in' value={String(Math.floor(thumbSeconds / 60))} onChange={(event) => edit('anime.thumb_time_seconds', Math.max(0, Number(event.target.value)) * 60 + (thumbSeconds % 60))} />
                :
                <Input className='w-14 text-right' type='number' min={0} max={59} aria-label='Seconds in' value={String(thumbSeconds % 60).padStart(2, '0')} onChange={(event) => edit('anime.thumb_time_seconds', Math.floor(thumbSeconds / 60) * 60 + Math.min(59, Math.max(0, Number(event.target.value))))} />
              </span>
            ) : share}
          </Setting>
          {timed && <Setting label='Shorter episodes' unit='%' title='The share taken from an episode that ends before this time.' edited={touched('anime.thumb_percent')}>{share}</Setting>}
          <Setting label='Width' unit='px' title='The height follows the video; 960 is plenty.' edited={touched('anime.thumb_width')}>
            <NumberField label='Width' value={setting('anime.thumb_width')} min={320} max={3840} invalid={faulty === 'anime.thumb_width'} onChange={(next) => edit('anime.thumb_width', next)} />
          </Setting>
          {/* The frame an episode would get with these values; nothing is written. */}
          <div className='flex items-end gap-3 py-2.5 max-sm:flex-col max-sm:items-stretch'>
            {(preview || previewing) && <div className='relative flex aspect-video w-full max-w-80 items-center justify-center overflow-hidden bg-field-surface'>
              {preview && <img src={preview.url} alt={'Frame of ' + preview.episode} className='h-full w-full object-contain' />}
              {previewing && <span className='absolute inset-0 flex items-center justify-center bg-card/40'><Spinner label='Taking the frame' /></span>}
            </div>}
            <div className='flex min-w-0 flex-1 flex-col gap-2'>
              {preview && <span className='truncate font-mono text-12 text-muted-foreground' title={preview.episode}><span className='text-foreground'>{clock(preview.position)}</span> {preview.episode}</span>}
              <span className='flex gap-1.5'>
                <Button variant='secondary' size='sm' onClick={() => void showPreview()} disabled={previewing}><Image data-icon='inline-start' /> Preview</Button>
                <Button variant='ghost' size='icon-sm' onClick={() => void showPreview(sample + 1)} disabled={previewing} aria-label='Another episode' title='Another episode'><Shuffle /></Button>
              </span>
            </div>
          </div>
        </>
      ),
    },
    ...(others.length ? [{ id: 'other', title: 'Other', edited: touched(...others.map((row) => row.key)), children: others.map((row) => line(row.key)) }] : []),
  ];

  return (
    <SettingsForm
      loading={loading}
      edited={dirty.length}
      saving={busy}
      error={faulty ? faultOf(faulty) : null}
      onSave={() => void save()}
      onDiscard={() => setEdits({})}
      parts={parts}
      top={status && (
        <div className='flex flex-wrap items-center gap-x-7 gap-y-2'>
          <Button size='sm' variant='secondary' onClick={() => void runNow()} disabled={busy || !status.enabled || status.running}>
            {status.running ? <Spinner /> : <Play data-icon='inline-start' />} {status.running ? 'Running' : 'Run now'}
          </Button>
          {status.paused ? <span className='text-13 text-warning'>Paused: {status.pause_reason}</span> : !status.enabled && <span className='text-13 text-muted-foreground'>Off</span>}
          <Facts>
            <Fact label='Last run'>{ago(status.last_success)}</Fact>
            <Fact label='Queued'>{status.last_enqueued}</Fact>
            <Fact label='Library free'>{status.free_space_gib == null ? '–' : status.free_space_gib + ' GiB'}</Fact>
            <Fact label='Downloads free'>{status.download_free_space_gib == null ? '–' : status.download_free_space_gib + ' GiB'}</Fact>
            <Fact label='Reserve'>{status.min_free_space_gib} GiB</Fact>
            <Fact label='Feed'>{status.feed_source}</Fact>
            <Fact label='Backfill' tone={status.backfill.error ? 'text-warning' : status.backfill.complete ? 'text-success' : undefined}>{status.backfill.phase}</Fact>
            <Fact label='Searches'>{status.backfill.queries_completed.toLocaleString('en')}</Fact>
            <Fact label='1080p+'>{status.backfill.found_1080.toLocaleString('en')}</Fact>
            <Fact label='720p'>{status.backfill.fallback_720.toLocaleString('en')}</Fact>
          </Facts>
          {status.backfill.error && <span className='text-13 text-warning'>{status.backfill.error}</span>}
        </div>
      )}
    />
  );
}

import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from '@/icons';
import { Button, Switch, cn } from '@zonsh/ui';
import { Fact, Facts, NumberField, numberFault, SecretField, Setting, SettingsForm, TextField } from '@/components/settings-form';
import { api, type MangaStatus, type SettingRow } from '@/lib/api';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';

const LABELS: Record<string, { label: string; description: string; suffix?: string }> = {
  'manga.enabled': { label: 'Look for releases', description: 'Read nyaa’s English literature uploads and search the series you follow. Nothing is ever downloaded without your approval in the review.' },
  'manga.novels': { label: 'Light novels', description: 'Look for light novels too, not only manga. They are filed into their own folder.' },
  'manga.library_dir': { label: 'Manga folder', description: 'Where manga are filed: a folder per series, "Vol 01.cbz" inside. OpenPanel’s manga library.' },
  'manga.novels_dir': { label: 'Light novel folder', description: 'Where light novels are filed, the same way.' },
  'manga.poll_interval_seconds': { label: 'Newest uploads every', description: 'How often nyaa’s newest English literature uploads are read.', suffix: 's' },
  'manga.search_interval_days': { label: 'Each series searched every', description: 'How often each followed series is searched for by name, to find older releases and packs.', suffix: 'days' },
  'manga.searches_per_pass': { label: 'Series searched per pass', description: 'How many followed series are searched each time the newest uploads are read.' },
  'manga.request_delay_seconds': { label: 'Pause between nyaa requests', description: 'Kept polite: nyaa is asked one search at a time.', suffix: 's' },
  'manga.min_free_space_gib': { label: 'Free-space reserve', description: 'A download is refused when it would leave less than this free on the download or library disk.', suffix: 'GiB' },
  'manga.qbittorrent_category': { label: 'qBittorrent category', description: 'Manga downloads get their own category, so the anime automation never touches them.' },
  'manga.openpanel_url': { label: 'OpenPanel address', description: 'For example http://keller:6515. OpenPanel scans only at startup or when asked: with its address and an admin login, bankai asks it to scan after every download.' },
  'manga.openpanel_username': { label: 'OpenPanel admin username', description: 'An OpenPanel admin account’s name.' },
  'manga.openpanel_password': { label: 'OpenPanel admin password', description: 'Its password. Kept in config.toml.' },
};

const STATUS_WORDS: Record<string, string> = {
  review: 'To review',
  queued: 'Waiting',
  downloading: 'Downloading',
  publishing: 'Filing',
  done: 'Filed',
  failed: 'Failed',
  discarded: 'Discarded',
  owned: 'Owned already',
};

const PARTS: Array<{ id: string; title: string; keys: string[] }> = [
  { id: 'releases', title: 'Releases', keys: ['manga.enabled', 'manga.novels', 'manga.min_free_space_gib', 'manga.qbittorrent_category'] },
  { id: 'pacing', title: 'Pacing', keys: ['manga.poll_interval_seconds', 'manga.search_interval_days', 'manga.searches_per_pass', 'manga.request_delay_seconds'] },
  { id: 'folders', title: 'Folders', keys: ['manga.library_dir', 'manga.novels_dir'] },
  { id: 'openpanel', title: 'OpenPanel', keys: ['manga.openpanel_url', 'manga.openpanel_username', 'manga.openpanel_password'] },
];

export default function MangaSettings() {
  const [rows, setRows] = useState<SettingRow[]>([]);
  const [status, setStatus] = useState<MangaStatus | null>(null);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  async function load() {
    if (!rows.length) setLoading(true);
    try {
      const [settings, manga] = await Promise.all([api.settings(), api.mangaStatus()]);
      const order = Object.keys(LABELS);
      setRows(settings.settings.filter((row) => row.key in LABELS).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)));
      setStatus(manga);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void api.mangaStatus().then(setStatus).catch(() => {}), 10000);
    return () => window.clearInterval(timer);
  }, []);
  const dirty = useMemo(() => Object.keys(edits), [edits]);

  async function save() {
    setBusy(true);
    try {
      for (const key of dirty) await api.setSetting(key, edits[key]);
      toast.success('Manga settings saved');
      setEdits({});
      await load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function lookNow() {
    setBusy(true);
    try {
      const answer = await api.runManga();
      toast.success(answer.started ? 'Looking for releases now' : 'Already looking');
      setStatus(await api.mangaStatus());
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  const looking = Boolean(status?.progress?.step);
  const faultOf = (key: string) => (typeof rows.find((row) => row.key === key)?.value === 'number' ? numberFault(LABELS[key].label, edits[key]) : null);
  const faulty = dirty.find(faultOf);
  const counts = Object.entries(status?.counts ?? {}).filter(([, count]) => count > 0);

  function line(key: string) {
    const row = rows.find((item) => item.key === key);
    if (!row) return null;
    const { label, description, suffix } = LABELS[key];
    const value = key in edits ? edits[key] : row.value;
    const set = (next: any) => setEdits((old) => {
      const { [key]: _was, ...rest } = old;
      return next === (row.value ?? '') ? rest : { ...rest, [key]: next };
    });
    return (
      <Setting key={key} label={label} unit={suffix} title={description} edited={key in edits}>
        {typeof row.value === 'boolean' ? <Switch checked={Boolean(value)} onCheckedChange={set} aria-label={label} />
          : typeof row.value === 'number' ? <NumberField label={label} value={value} invalid={key === faulty} onChange={set} />
          : row.secret ? <SecretField label={label} value={value} isSet={row.is_set} onChange={set} />
          : <TextField label={label} value={value} onChange={set} />}
      </Setting>
    );
  }

  return (
    <SettingsForm
      loading={loading}
      edited={dirty.length}
      saving={busy}
      error={faulty ? faultOf(faulty) : null}
      onSave={() => void save()}
      onDiscard={() => setEdits({})}
      top={status && (
        <div className='flex flex-wrap items-center gap-x-7 gap-y-2'>
          <Button size='sm' variant='secondary' onClick={() => void lookNow()} disabled={busy || !status.enabled || looking}>
            <RefreshCw data-icon='inline-start' className={cn(looking && 'animate-spin')} /> Look now
          </Button>
          {status.last_error ? <span className='text-13 text-warning'>nyaa: {status.last_error}</span>
            : looking && <span className='text-13 text-foreground-soft'>{status.progress.step === 'search' ? 'Searching ' + status.progress.series : 'Looking'}</span>}
          <Facts>
            <Fact label='Followed'>{status.followed}</Fact>
            <Fact label='Searched'>{status.searched}</Fact>
            <Fact label='Looked'>{ago(status.last_poll)}</Fact>
            {counts.map(([key, count]) => <Fact key={key} label={STATUS_WORDS[key] ?? key} tone={key === 'failed' ? 'text-destructive' : key === 'review' ? 'text-brand' : undefined}>{count.toLocaleString('en')}</Fact>)}
            {!status.openpanel && <Fact label='OpenPanel' tone='text-warning'>not set up</Fact>}
          </Facts>
        </div>
      )}
      parts={PARTS.map((part) => ({ id: part.id, title: part.title, edited: part.keys.some((key) => key in edits), children: part.keys.map(line) }))}
    />
  );
}

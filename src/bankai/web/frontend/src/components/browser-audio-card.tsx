import { useMemo, useState } from 'react';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Checkbox, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Spinner, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { PassLine, PassNote } from '@/components/pass-line';
import { StatusTag } from '@/components/status-tag';
import { api, type BrowserAudio as BrowserAudioState, type BrowserAudioFile, type BrowserAudioTrack, type TrackScopeName } from '@/lib/api';
import { usePolled } from '@/lib/polling';
import { ago } from '@/lib/time';
import { toast } from '@/lib/toast';
import { sizeChange } from '@/lib/utils';

const CODECS: Record<string, string> = { ac3: 'AC3', eac3: 'E-AC3', dts: 'DTS', truehd: 'TrueHD', aac: 'AAC', opus: 'Opus', flac: 'FLAC', mp3: 'MP3' };

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function count(value: number) {
  return value.toLocaleString('en-US');
}

function layout(channels: number | null) {
  return channels === 6 ? '5.1' : channels === 8 ? '7.1' : channels === 2 ? '2.0' : channels === 1 ? '1.0' : channels ? `${channels} ch` : '';
}

function kbps(value: number | null) {
  return value ? `${Math.round(value / 1000)}k` : '';
}

/** One audio track and what happens to it: "ger AC3 5.1 448k → AAC 448k". */
function TrackLine({ track }: { track: BrowserAudioTrack }) {
  const source = [track.lang, track.profile && track.codec === 'dts' ? track.profile : CODECS[track.codec ?? ''] ?? track.codec, layout(track.channels), kbps(track.bit_rate)]
    .filter(Boolean)
    .join(' ');
  const aacChannels = track.action === 'add' ? Math.min(track.channels ?? 2, 6) : track.channels;
  return (
    <li className='flex flex-wrap items-baseline gap-x-1.5 font-mono text-13'>
      <span className={track.action === 'keep' ? 'text-muted-foreground' : 'text-foreground'}>{source}</span>
      {track.name && <span className='truncate text-muted-foreground'>“{track.name}”</span>}
      {track.action === 'replace' && <span className='text-info'>→ AAC {layout(track.channels)} {kbps(track.aac_bit_rate)}</span>}
      {track.action === 'replace' && track.new_name && track.new_name !== track.name && <span className='truncate text-info'>“{track.new_name}”</span>}
      {track.action === 'add' && <span className='text-info'>kept, AAC {layout(aacChannels)} {kbps(track.aac_bit_rate)} added before it</span>}
      {track.becomes_default && !track.default && <StatusTag variant='info'>becomes default</StatusTag>}
      {track.default && !track.becomes_default && track.action !== 'add' && <StatusTag variant='muted'>default moves</StatusTag>}
    </li>
  );
}

/**
 * Tracks -> a library: Dolby and DTS audio made AAC, so browsers play the files directly. One switch for every
 * library; ticked files are done first, even while it is off.
 */
export function BrowserAudio({ scope }: { scope: TrackScopeName }) {
  const [listing, setListing] = useState(false);
  const [files, setFiles] = useState<BrowserAudioFile[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const [state, , load] = usePolled<BrowserAudioState>(() => api.browserAudio(), 15000);

  async function loadFiles() {
    try {
      setFiles((await api.browserAudioFiles(scope, 60)).files);
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  const preview = state?.scopes[scope];
  const totals = useMemo(() => {
    if (!state) return null;
    const rows = Object.values(state.scopes);
    return { files: rows.reduce((sum, row) => sum + row.files, 0), bytes: rows.reduce((sum, row) => sum + row.bytes, 0) };
  }, [state]);

  async function tryPicked() {
    setBusy(true);
    try {
      const answer = await api.tryBrowserAudio([...picked]);
      toast.success(`${answer.queued} file${answer.queued === 1 ? '' : 's'} queued`);
      setPicked(new Set());
      await Promise.all([load(), loadFiles()]);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function switchTo(enabled: boolean) {
    try {
      await api.setBrowserAudio(enabled);
      await load();
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  if (!state || !preview) return null;
  const done = state.done[scope];
  const failed = state.failed.filter((row) => row.scope === scope);
  const recent = state.recent.filter((row) => row.scope === scope).slice(-5).reverse();
  const waiting = Object.entries(state.waiting);

  return (
    <>
      <PassLine
        name='Dolby and DTS to AAC, all libraries'
        title='Browsers play no AC3, E-AC3, DTS or TrueHD: lossy tracks become AAC (same channels, bitrate no lower), lossless ones stay and get an AAC beside them.'
        on={state.enabled}
        onChange={(value) => { if (value) setConfirming(true); else void switchTo(false); }}
        figure={preview.files ? sizeChange(preview.bytes) : 'Clean'}
        failed={failed}
        actions={preview.files > 0 && (
          <Button size='sm' variant='ghost' onClick={() => { setListing(true); if (files === null) void loadFiles(); }}>Files</Button>
        )}
      >
        {preview.files > 0 && (
          <PassNote title={preview.unsure > 0 ? `${count(preview.unsure)} with DTS not read closely yet` : undefined}>
            {count(preview.replace)} tracks in {count(preview.files)} files{preview.add ? `, ${count(preview.add)} added beside lossless` : ''}{preview.default ? `, default moved in ${count(preview.default)}` : ''}
          </PassNote>
        )}
        {state.current && <PassNote running title={state.current.path} after={`${state.current.step}, ${ago(state.current.started)}`}>{fileName(state.current.path)}</PassNote>}
        {(state.enabled || state.tried.length > 0) && waiting.map(([reason, value]) => <PassNote key={reason}>{count(value)} {reason}</PassNote>)}
        {done && done.files > 0 && (
          <PassNote title={recent.map((row) => `${fileName(row.path)}: ${row.replaced} made AAC${row.added ? `, ${row.added} added` : ''}${row.default_moved ? ', default moved' : ''}, ${ago(row.at)}`).join('\n') || undefined}>
            {count(done.files)} files done, {sizeChange(done.bytes)}
          </PassNote>
        )}
      </PassLine>

      <Dialog open={listing} onOpenChange={setListing}>
        <DialogContent size='xl' className='h-[88dvh]'>
          <DialogHeader>
            <DialogTitle>Dolby and DTS to AAC</DialogTitle>
            <DialogDescription className='sr-only'>Track by track; ticked files are done first</DialogDescription>
          </DialogHeader>
          <DialogBody className='dialog-list min-h-0 flex-1 overflow-y-auto py-0'>
            {files === null ? <div className='flex h-60 items-center justify-center'><Spinner /></div> : (
              <Table variant='plain' size='sm'>
                <TableHeader>
                  <TableRow>
                    <TableHead className='w-8'><span className='sr-only'>Tick</span></TableHead>
                    <TableHead>File</TableHead>
                    <TableHead numeric>Size</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {files.map((file) => (
                    <TableRow key={file.path} data-selected={picked.has(file.path) ? '' : undefined}>
                      <TableCell className='py-2 align-top'>
                        <Checkbox
                          checked={picked.has(file.path)}
                          disabled={file.tried}
                          aria-label={'First: ' + fileName(file.path)}
                          onCheckedChange={(value) => setPicked((current) => {
                            const next = new Set(current);
                            if (value) next.add(file.path); else next.delete(file.path);
                            return next;
                          })}
                        />
                      </TableCell>
                      <TableCell className='max-w-0 w-full py-2'>
                        <p className='truncate row-name' title={file.path}>{fileName(file.path)} {file.tried && <StatusTag variant='info' className='ml-1'>Queued</StatusTag>}</p>
                        <ul className='mt-0.5 flex flex-col gap-0.5'>{file.tracks.map((track, index) => <TrackLine key={index} track={track} />)}</ul>
                      </TableCell>
                      <TableCell numeric className='whitespace-nowrap py-2 align-top font-mono text-13 text-muted-foreground'>{sizeChange(file.bytes)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </DialogBody>
          <DialogFooter>
            <Button disabled={!picked.size || busy} onClick={() => void tryPicked()}>{busy && <Spinner />} Do {picked.size || ''} first</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirming} onOpenChange={(open) => { if (!open) setConfirming(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Dolby and DTS to AAC in every library?</AlertDialogTitle>
            <AlertDialogDescription>
              {count(totals?.files ?? 0)} files written anew, one at a time, about {sizeChange(totals?.bytes ?? 0)}. The lossy tracks replaced are gone for good.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setConfirming(false)}>Cancel</Button>
            <Button onClick={() => { setConfirming(false); void switchTo(true); }}>Start</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

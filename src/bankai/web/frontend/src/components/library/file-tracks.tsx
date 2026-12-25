import { useEffect, useState } from 'react';
import { useOnChange } from '@/lib/kept';
import { Spinner } from '@zonsh/ui';
import { api, type TitleFacts } from '@/lib/api';
import { lasting } from '@/lib/time';

type Track = NonNullable<TitleFacts['files']>[number]['tracks'][number];

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
function language(code: string | null): string {
  if (!code || code === 'und') return 'Unknown';
  try { return languages.of(code === 'ger' ? 'de' : code) ?? code; } catch { return code; }
}
const CODECS: Record<string, string> = { hdmv_pgs_subtitle: 'PGS', subrip: 'SRT', dvd_subtitle: 'VobSub', mov_text: 'text' };
const CHANNELS: Record<number, string> = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };

/** A film's file from the library index: its picture, length, audio and subtitle tracks. */
export function FileTracks({ titleId, path }: { titleId?: string; path: string }) {
  const [facts, setFacts] = useState<TitleFacts | null | undefined>(titleId ? undefined : null);
  useOnChange(() => setFacts(titleId ? undefined : null), [titleId]);
  useEffect(() => {
    let alive = true;
    if (!titleId) return;
    api.titleFacts(titleId).then((answer) => { if (alive) setFacts(answer); }, () => { if (alive) setFacts(null); });
    return () => { alive = false; };
  }, [titleId]);
  if (facts === undefined) return <Spinner className='size-4' />;
  const file = facts?.files?.find((row) => row.path === path);
  const audio = file?.tracks.filter((track) => track.kind === 'audio') ?? [];
  const subtitles = file?.tracks.filter((track) => track.kind.startsWith('sub')) ?? [];
  const line = (track: Track, index: number) => (
    <span key={index} className='truncate'>
      {language(track.lang)}{track.forced ? ', forced' : ''}
      <span className='text-muted-foreground'>{[track.codec ? CODECS[track.codec] ?? track.codec.toUpperCase() : null, track.channels ? CHANNELS[track.channels] ?? `${track.channels} channels` : null, track.name].filter(Boolean).map((part) => '  ' + part).join('')}</span>
    </span>
  );
  return (
    <div className='flex flex-col gap-3 whitespace-pre font-mono text-[12.5px]'>
      {file ? (
        <div className='grid gap-x-10 gap-y-3 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)]'>
          <div className='flex flex-col'>
            <span className='eyebrow pb-0.5'>Picture</span>
            <span>{[file.video_codec?.toUpperCase(), file.bit_depth ? `${file.bit_depth} bit` : null, file.hdr].filter(Boolean).join(', ') || '–'}</span>
            {file.width && <span>{file.width}×{file.height}</span>}
            {file.duration && <span className='text-muted-foreground'>{lasting(file.duration)}</span>}
          </div>
          <div className='flex min-w-0 flex-col'><span className='eyebrow pb-0.5'>Audio</span>{audio.map(line)}{audio.length === 0 && '–'}</div>
          <div className='flex min-w-0 flex-col'><span className='eyebrow pb-0.5'>Subtitles</span>{subtitles.map(line)}{subtitles.length === 0 && '–'}</div>
        </div>
      ) : <span className='text-muted-foreground'>Tracks not read yet</span>}
      <span className='whitespace-normal break-all text-muted-foreground'>{path}</span>
    </div>
  );
}

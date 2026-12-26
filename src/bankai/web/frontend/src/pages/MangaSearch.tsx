import { useState } from 'react';
import { useKept } from '@/lib/kept';
import { Download, ExternalLink, Star } from '@/icons';
import { FindBar, Quiet, Seeds, useAskedQuery } from '@/components/find/find-bar';
import { inBackground, toast } from '@/lib/toast';
import { api, type MangaEntry, type MangaSearchRow } from '@/lib/api';
import { anilistName } from '@/lib/anilist';
import { formatBytes } from '@/lib/utils';
import { MangaPickDialog } from '@/components/MangaPickDialog';
import { StatusTag } from '@/components/status-tag';
import { releaseSpan } from '@/pages/MangaReview';
import { Button } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';

const KNOWN: Record<string, string> = {
  review: 'In Decide',
  queued: 'Downloading',
  downloading: 'Downloading',
  publishing: 'Filing',
  done: 'In the library',
  discarded: 'Discarded',
  owned: 'Have it all',
  failed: 'Failed',
};

export default function MangaSearch() {
  const [query, setQuery] = useKept('manga.search.query', '');
  const [rows, setRows] = useKept<MangaSearchRow[]>('manga.search.rows', []);
  const [searched, setSearched] = useKept('manga.search.searched', false);
  const [searching, setSearching] = useState(false);
  const [downloadFor, setDownloadFor] = useState<MangaSearchRow | null>(null);
  const [follow, setFollow] = useState<string | null>(null);

  async function search(words = query) {
    const q = words.trim();
    if (!q) return;
    setSearching(true);
    try {
      setRows((await api.mangaSearch(q)).items);
      setSearched(true);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSearching(false);
    }
  }

  useAskedQuery((asked) => {
    setQuery(asked);
    void search(asked);
  });

  return (
    <div className='flex flex-col'>
      <FindBar
        value={query}
        onChange={setQuery}
        onSearch={() => void search()}
        onClear={() => { setRows([]); setSearched(false); }}
        busy={searching}
        label='Search manga releases on nyaa'
        placeholder='Series, in as few words as will do'
        scope={<Button size='sm' variant='ghost' onClick={() => setFollow(query.trim() || ' ')} title='Every release of it waits in Decide from then on'><Star data-icon='inline-start' /> Follow a series</Button>}
      />
      {searched && rows.length === 0 && !searching && <Quiet>nyaa has nothing under those words. Fewer find more.</Quiet>}
      {rows.length > 0 && (
        <Table variant='plain' size='sm'>
          <TableHeader>
            <TableRow>
              <TableHead className='w-full'>Release</TableHead>
              <TableHead className='max-md:hidden'>Holds</TableHead>
              <TableHead className='max-lg:hidden'>Series</TableHead>
              <TableHead numeric className='max-sm:hidden'>Size</TableHead>
              <TableHead numeric>Seeds</TableHead>
              <TableHead><span className='sr-only'>Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => {
              const busy = ['queued', 'downloading', 'publishing', 'done'].includes(row.status ?? '');
              return (
                <TableRow key={row.info_hash} className='data-row'>
                  <TableCell className='max-w-0 py-1.5'>
                    <span className='flex items-center gap-2'>
                      <span className='truncate font-medium text-foreground' title={row.title}>{row.title}</span>
                      {row.status && <StatusTag variant={row.status === 'done' ? 'success' : row.status === 'owned' || row.status === 'discarded' ? 'muted' : row.status === 'failed' ? 'destructive' : 'info'}>{KNOWN[row.status] ?? row.status}</StatusTag>}
                      {row.audiobook && <StatusTag variant='warning'>Audiobook</StatusTag>}
                    </span>
                    <span className='block truncate font-mono text-12 text-muted-foreground md:hidden'>{[releaseSpan(row), formatBytes(row.size_bytes)].filter(Boolean).join(', ')}</span>
                  </TableCell>
                  <TableCell className='whitespace-nowrap py-1.5 font-mono text-13 max-md:hidden'>
                    {releaseSpan(row) || <span className='text-muted-foreground'>–</span>}{row.kind === 'novel' && <span className='ml-2 text-muted-foreground'>novel</span>}
                  </TableCell>
                  <TableCell className='max-w-56 truncate py-1.5 text-muted-foreground max-lg:hidden' title={row.match ? anilistName(row.match) : undefined}>{row.match ? anilistName(row.match) : '–'}</TableCell>
                  <TableCell numeric className='whitespace-nowrap py-1.5 max-sm:hidden'>{formatBytes(row.size_bytes)}</TableCell>
                  <TableCell numeric className='py-1.5'><Seeds count={row.seeders} /></TableCell>
                  <TableCell className='py-1'>
                    <div className='flex justify-end gap-0.5'>
                      <Button size='icon-sm' variant='ghost' disabled={busy} onClick={() => setDownloadFor(row)} aria-label={'Download ' + row.title} title='Download'><Download /></Button>
                      <Button size='icon-sm' variant='ghost' nativeButton={false} render={<a href={row.detail_url} target='_blank' rel='noreferrer' title='On nyaa' aria-label={row.title + ' on nyaa'} />}><ExternalLink /></Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <MangaPickDialog
        query={downloadFor ? (downloadFor.match ? anilistName(downloadFor.match) : query.trim()) : null}
        kind={downloadFor?.kind ?? null}
        title='Which series is this release?'
        action='Download'
        onClose={() => setDownloadFor(null)}
        onPick={async (entry: MangaEntry) => {
          const release = downloadFor;
          if (!release) return;
          setDownloadFor(null);
          void inBackground(api.downloadManga(release, entry.anilist_id), {
            loading: 'Queuing ' + release.title + '…',
            success: 'Downloading ' + release.title,
          }).then(() => setRows((current) => current.map((row) => row.info_hash === release.info_hash ? { ...row, status: 'queued' } : row)), () => undefined);
        }}
      />
      <MangaPickDialog
        query={follow}
        title='Follow a series'
        action='Follow'
        onClose={() => setFollow(null)}
        onPick={async (entry: MangaEntry) => {
          setFollow(null);
          void inBackground(api.followMangaSeries(entry.anilist_id), {
            loading: 'Following ' + anilistName(entry) + '…',
            success: 'Following ' + anilistName(entry),
          }).catch(() => undefined);
        }}
      />
    </div>
  );
}

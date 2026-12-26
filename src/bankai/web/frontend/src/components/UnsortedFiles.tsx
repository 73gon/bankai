import { useEffect, useRef, useState } from 'react';
import { Clapperboard, ExternalLink, Link2, Search, Trash2 } from '@/icons';
import { inBackground, toast } from '@/lib/toast';
import { api, type AniListAnime, type UnsortedFile, type UnsortedGroup, type UnsortedSuggestion } from '@/lib/api';
import { anilistName, anilistUrl, formatLabel } from '@/lib/anilist';
import { AniListPickDialog } from '@/components/AniListPickDialog';
import { AnimePoster } from '@/components/AnimePoster';
import { StatusTag } from '@/components/status-tag';
import { Section } from '@/components/section';
import { AlertDialog, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, cn } from '@zonsh/ui';
import { Button } from '@zonsh/ui';
import { Checkbox } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 1 ? 2 : 0)} ${units[index]}`;
}

function marker(file: UnsortedFile) {
  if (file.episode == null) return null;
  return file.season != null
    ? 'S' + String(file.season).padStart(2, '0') + 'E' + String(file.episode).padStart(2, '0')
    : 'E' + file.episode;
}

/** The numbers files get when an entry is picked: their own, where they fit it; else 1, 2, 3… */
function defaultNumbers(files: UnsortedFile[], entry: UnsortedSuggestion | null): string[] {
  const own = files.map((file) => file.episode);
  const fits = own.every((number) => number != null && number > 0)
    && new Set(own).size === own.length
    && (!entry?.episodes || own.every((number) => number! <= entry.episodes!));
  return files.map((file, index) => String(fits ? file.episode : index + 1));
}

type Matching = { group: UnsortedGroup; files: UnsortedFile[] };

/**
 * Files of downloads bankai could not tell the episode of -- OVAs and a film in a
 * show's batch, extras with no number -- matched by hand as in Shoko: tick files,
 * pick the AniList entry, adjust the numbers.
 */
export function UnsortedFiles({ onChanged, onCount }: { onChanged?: () => void; onCount?: (files: number) => void }) {
  const [groups, setGroups] = useState<UnsortedGroup[]>([]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [matching, setMatching] = useState<Matching | null>(null);
  const [entries, setEntries] = useState<UnsortedSuggestion[]>([]);
  const [entry, setEntry] = useState<UnsortedSuggestion | null>(null);
  const [first, setFirst] = useState('1');
  const [numbers, setNumbers] = useState<string[]>([]);
  // Episodes the library has already, once asked: matching then replaces them.
  const [taken, setTaken] = useState<number[] | null>(null);
  const [searchFor, setSearchFor] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState<Matching | null>(null);
  // The last box ticked, for shift-click ranges.
  const anchor = useRef<string | null>(null);
  const shift = useRef(false);

  async function load() {
    try {
      const result = await api.animeUnsorted();
      setGroups(result.groups);
      onCount?.(result.groups.reduce((sum, group) => sum + group.files.length, 0));
      const ids = new Set(result.groups.flatMap((group) => group.files.map((file) => file.id)));
      setPicked((current) => new Set([...current].filter((id) => ids.has(id))));
    } catch (error: any) {
      toast.error(error.message);
    }
  }

  useEffect(() => { void load(); }, []);

  function toggle(group: UnsortedGroup, file: UnsortedFile, on: boolean) {
    const ids = group.files.map((item) => item.id);
    let range = [file.id];
    if (shift.current && anchor.current && ids.includes(anchor.current)) {
      const [from, to] = [ids.indexOf(anchor.current), ids.indexOf(file.id)].sort((a, b) => a - b);
      range = ids.slice(from, to + 1);
    }
    anchor.current = file.id;
    setPicked((current) => {
      const next = new Set(current);
      for (const id of range) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function chosen(group: UnsortedGroup) {
    return group.files.filter((file) => picked.has(file.id));
  }

  function pickEntry(next: UnsortedSuggestion, files = matching?.files ?? []) {
    setEntry(next);
    setTaken(null);
    const defaults = defaultNumbers(files, next);
    setNumbers(defaults);
    setFirst(defaults[0] ?? '1');
  }

  function openMatch(group: UnsortedGroup) {
    const files = chosen(group);
    if (!files.length) return;
    setMatching({ group, files });
    setEntries(group.suggestions);
    setEntry(null);
    setTaken(null);
    const defaults = defaultNumbers(files, null);
    setNumbers(defaults);
    setFirst(defaults[0] ?? '1');
  }

  /** A new first episode numbers every file on from it. */
  function changeFirst(value: string) {
    setFirst(value);
    setTaken(null);
    const start = Number(value);
    if (!matching || !value.trim() || !Number.isInteger(start) || start < 0) return;
    setNumbers(matching.files.map((_, index) => String(start + index)));
  }

  async function searched(anime: AniListAnime) {
    const found: UnsortedSuggestion = {
      anilist_id: anime.anilist_id,
      title: anilistName(anime),
      format: anime.format,
      episodes: anime.episodes,
      year: anime.year,
      cover: anime.cover,
      relation: 'Searched',
    };
    setEntries((current) => [found, ...current.filter((item) => item.anilist_id !== found.anilist_id)]);
    pickEntry(found);
    setSearchFor(null);
  }

  async function match() {
    const target = matching;
    if (!target || !entry) return;
    const values = numbers.map((value) => Number(value));
    if (values.some((value, index) => !numbers[index].trim() || !Number.isInteger(value) || value < 0)) {
      toast.error('Every file needs a whole episode number');
      return;
    }
    if (new Set(values).size !== values.length) {
      toast.error('Two files cannot be the same episode');
      return;
    }
    if (taken === null) {
      // Asked in the dialog: whether the library has these episodes already is the dialog's question.
      setBusy(true);
      try {
        const check = await api.checkUnsorted(entry.anilist_id, values);
        if (check.taken.length) {
          // Asked once: the button now says it replaces them.
          setTaken(check.taken);
          return;
        }
      } catch (error: any) {
        toast.error(error.message);
        return;
      } finally {
        setBusy(false);
      }
    }
    // The filing itself goes on behind a toast; the dialog closes.
    const ids = target.files.map((file) => file.id);
    const replace = Boolean(taken?.length);
    setMatching(null);
    void inBackground(api.matchUnsorted(ids, entry.anilist_id, values, replace, `Match ${ids.length} files to ${entry.title}`), {
      loading: 'Filing ' + ids.length + ' file' + (ids.length === 1 ? '' : 's') + ' as ' + entry.title + '…',
      success: (result) => result.filed + ' file' + (result.filed === 1 ? '' : 's') + ' matched to ' + entry.title
        + (result.replaced ? ', ' + result.replaced + ' replaced' : '') + '; they are in the library now',
    }).then(() => { void load(); onChanged?.(); }, () => undefined);
  }

  /** An anime film bankai could not place: a film of its own, into Movies & Shows' film library. */
  function toMovies(group: UnsortedGroup) {
    const ids = group.files.map((file) => file.id);
    void inBackground(api.unsortedToMovies(ids), {
      loading: 'Moving ' + (group.anilist_title ?? 'the film') + ' to Movies & Shows…',
      success: () => (group.anilist_title ?? 'The film') + ' is in the Movies library',
    }).then(() => { void load(); onChanged?.(); }, () => undefined);
  }

  async function discard() {
    const target = discarding;
    if (!target) return;
    setDiscarding(null);
    void inBackground(api.discardUnsorted(target.files.map((file) => file.id)), {
      loading: 'Deleting ' + target.files.length + ' file' + (target.files.length === 1 ? '' : 's') + '…',
      success: (result) => result.deleted + ' file' + (result.deleted === 1 ? '' : 's') + ' deleted',
    }).then(() => { void load(); onChanged?.(); }, () => undefined);
  }

  if (!groups.length) return null;
  return (
    <Section title='Files to match' note={groups.reduce((sum, group) => sum + group.files.length, 0)}>
      {groups.map((group) => {
        const selected = chosen(group);
        const ids = group.files.map((file) => file.id);
        const ticked = ids.filter((id) => picked.has(id)).length;
        return (
          <div key={group.key} className='border-t border-border pb-4'>
            <div className='flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5'>
              <div className='min-w-0'>
                <p className='break-words font-mono text-13 font-semibold'>{group.release_title}</p>
                <p className='font-mono text-12 text-muted-foreground'>
                  {group.files.length} file{group.files.length === 1 ? '' : 's'}, {formatBytes(group.size)}{group.anilist_title ? `, downloaded as ${group.anilist_title}` : ''}
                  {group.film && <span className='ml-2 text-warning' title='Match it into its show’s specials, or send it to Films & shows'>a film</span>}
                </p>
              </div>
              <div className='flex flex-wrap items-center gap-1.5'>
                {group.detail_url && (
                  <Button size='sm' variant='ghost' nativeButton={false} render={<a href={group.detail_url} target='_blank' rel='noreferrer' />}>
                    <ExternalLink data-icon='inline-start' /> Nyaa
                  </Button>
                )}
                <Button size='sm' variant='secondary' disabled={!selected.length || busy} onClick={() => setDiscarding({ group, files: selected })}>
                  <Trash2 data-icon='inline-start' /> Delete
                </Button>
                {group.film && (
                  <Button size='sm' variant='secondary' disabled={busy} onClick={() => toMovies(group)} title='A film of its own: into the Movies library'>
                    <Clapperboard data-icon='inline-start' /> To Films
                  </Button>
                )}
                <Button size='sm' disabled={!selected.length || busy} onClick={() => openMatch(group)}>
                  <Link2 data-icon='inline-start' /> {selected.length ? `Match ${selected.length}` : 'Match'}
                </Button>
              </div>
            </div>
            <Table variant='plain' size='sm' containerProps={{ className: 'max-h-96 overflow-auto' }}>
              <TableHeader className='sticky top-0 z-10 bg-card'>
                <TableRow>
                  <TableHead className='w-7 pr-2'>
                    <Checkbox
                      nativeButton
                      render={<button type='button' />}
                      className='align-middle'
                      aria-label='Select every file of this download'
                      checked={ticked === ids.length}
                      indeterminate={ticked > 0 && ticked < ids.length}
                      onCheckedChange={(on) => setPicked((current) => {
                        const next = new Set(current);
                        for (const id of ids) {
                          if (on) next.add(id);
                          else next.delete(id);
                        }
                        return next;
                      })}
                    />
                  </TableHead>
                  <TableHead className='w-full'>File</TableHead>
                  <TableHead className='max-md:hidden'>Episode</TableHead>
                  <TableHead className='max-md:hidden'>Why</TableHead>
                  <TableHead numeric>Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {group.files.map((file) => (
                  <TableRow key={file.id} data-selected={picked.has(file.id) ? '' : undefined}>
                    <TableCell className='w-7 pr-2'>
                      <Checkbox
                        nativeButton
                        render={<button type='button' onClickCapture={(event) => { shift.current = event.shiftKey; }} />}
                        className='align-middle'
                        aria-label={'Select ' + file.name}
                        checked={picked.has(file.id)}
                        onCheckedChange={(on) => toggle(group, file, on)}
                      />
                    </TableCell>
                    <TableCell className='max-w-0'>
                      <p className='font-mono text-13 max-md:line-clamp-2 max-md:[overflow-wrap:anywhere] md:truncate' title={(file.folder ? file.folder + '/' : '') + file.name}>{file.folder && <span className='text-muted-foreground'>{file.folder}/</span>}{file.name}</p>
                      <p className='truncate text-12 text-muted-foreground md:hidden'>{[marker(file), file.reason].filter(Boolean).join(', ')}</p>
                    </TableCell>
                    <TableCell className='max-md:hidden font-mono text-13 text-muted-foreground'>{marker(file) ?? '–'}</TableCell>
                    <TableCell className='max-md:hidden whitespace-nowrap text-13 text-muted-foreground'>{file.reason}</TableCell>
                    <TableCell numeric className='whitespace-nowrap font-mono text-13'>{formatBytes(file.size)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        );
      })}

      <Dialog open={matching !== null} onOpenChange={(open) => { if (!open && !busy) setMatching(null); }}>
        <DialogContent size='xl' className='max-h-[90dvh]'>
          <DialogHeader>
            <DialogTitle>Match {matching?.files.length} file{matching?.files.length === 1 ? '' : 's'}</DialogTitle>
          </DialogHeader>
          {matching && (
            <DialogBody className='grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]'>
              <section className='flex min-w-0 flex-col gap-2'>
                <h3 className='flex min-h-7 items-center text-14'>Entry</h3>
                {entries.length ? (
                  <ul className='flex flex-col gap-px' role='radiogroup' aria-label='AniList entry'>
                    {entries.map((item) => {
                      const on = entry?.anilist_id === item.anilist_id;
                      return (
                        <li key={item.anilist_id}>
                          <button
                            type='button'
                            role='radio'
                            aria-checked={on}
                            onClick={() => pickEntry(item)}
                            className={cn(
                              'flex w-full cursor-pointer items-center gap-2.5 px-2 py-1.5 text-left text-13 transition-colors focus-ring',
                              on ? 'bg-brand text-brand-ink [&_*]:text-brand-ink' : 'bg-card hover:bg-lifted',
                            )}
                          >
                            <AnimePoster url={item.cover} title={item.title} className='w-8 shrink-0 rounded-cover' />
                            <span className='min-w-0 flex-1'>
                              <span className='block break-words'>{item.title}</span>
                              <span className='block font-mono text-12 text-muted-foreground'>
                                {[formatLabel(item.format), item.episodes ? item.episodes + ' ep' : null, item.year].filter(Boolean).join(', ')}
                              </span>
                            </span>
                            <span className='flex shrink-0 flex-col items-end gap-1'>
                              <StatusTag variant={item.relation === 'This release' ? 'info' : 'secondary'}>{item.relation}</StatusTag>
                              <a
                                className='font-mono text-12 text-muted-foreground hover:underline'
                                href={anilistUrl(item.anilist_id)}
                                target='_blank'
                                rel='noreferrer'
                                onClick={(event) => event.stopPropagation()}
                              >
                                id {item.anilist_id}
                              </a>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className='text-muted-foreground'>No suggestion.</p>}
                <Button
                  size='sm'
                  variant='secondary'
                  className='self-start'
                  onClick={() => setSearchFor(matching.group.anilist_title || matching.group.release_title || '')}
                >
                  <Search data-icon='inline-start' /> Search AniList
                </Button>
              </section>
              <section className='flex min-w-0 flex-col gap-2'>
                <div className='flex flex-wrap items-center justify-between gap-2'>
                  <h3 className='text-14'>Episodes</h3>
                  <label className='flex items-center gap-2 text-13 text-muted-foreground' title='Numbers them all on from it'>
                    From
                    <Input
                      type='number'
                      min={0}
                      inputMode='numeric'
                      aria-label='First episode'
                      value={first}
                      onChange={(event) => changeFirst(event.target.value)}
                      size='sm'
                      className='w-20 font-mono tabular-nums'
                    />
                  </label>
                </div>
                <ul className='flex flex-col divide-y divide-border border-y border-border'>
                  {matching.files.map((file, index) => {
                    const number = Number(numbers[index]);
                    const over = entry?.episodes != null && Number.isInteger(number) && number > entry.episodes;
                    return (
                      <li key={file.id} className='flex items-center gap-3 py-1'>
                        <div className='min-w-0 flex-1'>
                          <p className='break-all font-mono text-13'>{file.name}</p>
                          <p className='font-mono text-12 text-muted-foreground'>
                            {[file.folder ? file.folder + '/' : null, marker(file) ? 'name says ' + marker(file) : null].filter(Boolean).join(', ')}
                            {over ? <span className='ml-2 text-warning'>past the entry&apos;s {entry!.episodes}</span> : null}
                            {taken?.includes(number) ? <span className='ml-2 text-warning'>replaces the library&apos;s file</span> : null}
                          </p>
                        </div>
                        <Input
                          type='number'
                          min={0}
                          inputMode='numeric'
                          aria-label={'Episode of ' + file.name}
                          value={numbers[index] ?? ''}
                          onChange={(event) => {
                            const value = event.target.value;
                            setTaken(null);
                            setNumbers((current) => current.map((old, at) => (at === index ? value : old)));
                          }}
                          size='sm'
                          className='w-20 shrink-0 font-mono tabular-nums'
                        />
                      </li>
                    );
                  })}
                </ul>
                {taken?.length ? (
                  <p className='text-13 text-warning'>
                    Already in the library: {taken.join(', ')}.
                  </p>
                ) : null}
              </section>
            </DialogBody>
          )}
          <DialogFooter>
            <Button variant='secondary' onClick={() => setMatching(null)} disabled={busy}>Cancel</Button>
            <Button onClick={() => void match()} disabled={busy || !entry}>
              <Link2 data-icon='inline-start' />
              {busy ? 'Checking…' : !entry ? 'Pick an entry' : taken?.length ? 'Replace and match' : 'Match to ' + entry.title}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={discarding !== null} onOpenChange={(open) => { if (!open && !busy) setDiscarding(null); }}>
        <AlertDialogContent size='default'>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {discarding?.files.length} file{discarding?.files.length === 1 ? '' : 's'}?</AlertDialogTitle>
                      </AlertDialogHeader>
          <DialogBody>
            <ul className='flex max-h-60 flex-col gap-1 overflow-auto'>
              {discarding?.files.map((file) => (
                <li key={file.id} className='break-all font-mono text-13'>
                  {file.name}
                </li>
              ))}
            </ul>
          </DialogBody>
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setDiscarding(null)} disabled={busy}>Cancel</Button>
            <Button variant='destructive' onClick={() => void discard()} disabled={busy}>
              <Trash2 data-icon='inline-start' /> {busy ? 'Deleting…' : 'Delete'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AniListPickDialog
        query={searchFor}
        onClose={() => setSearchFor(null)}
        onPick={searched}
        title='Choose the AniList entry'
        action='Choose'
      />
    </Section>
  );
}

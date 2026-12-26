import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useKept } from '@/lib/kept';
import { ChevronRight, FolderCog, GripVertical, MoveRight, Pencil, Plus, RefreshCw, Search, Trash2, TriangleAlert } from '@/icons';
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, Input, InputGroup, InputGroupAddon, InputGroupInput, Popover, PopoverContent, PopoverTitle, PopoverTrigger, Skeleton, Spinner, ToggleGroup, ToggleGroupItem, cn,
} from '@zonsh/ui';
import { api, type LibraryMove, type LibraryMovePlan, type ServerDirKind, type ServerSeason, type ServerTitle } from '@/lib/api';
import { toast } from '@/lib/toast';
import { episodeName, formatBytes } from '@/lib/utils';

// Anime is listed here too: this page is where anything already on the server
// is added and renamed, whichever library it belongs to.
type LibraryKind = ServerDirKind | 'manga';
const KINDS: { kind: LibraryKind; title: string; hint: string }[] = [
  { kind: 'movie', title: 'Films', hint: '/mnt/g/media/movies' },
  { kind: 'show', title: 'Shows', hint: '/mnt/g/media/shows' },
  { kind: 'anime', title: 'Anime', hint: '/mnt/g/media/shows_anime' },
  // Manga's folders are its settings': shown and dropped onto, not edited here.
  { kind: 'manga', title: 'Manga', hint: '' },
];

// The title being dragged, kept here as well as in the drag's data: dragover cannot read the data.
let dragging: { location: string; directory: string; name: string } | null = null;
const DRAG_TYPE = 'application/x-bankai-title';

type RenameTarget = {
  kind: 'movie' | 'episode';
  name: string;
  path: string;
};

/** "movies_en" of "/mnt/g/media/movies_en", with the drive: "G movies_en". */
function rootName(path: string): { drive: string; name: string } {
  return { drive: /^\/mnt\/([a-z])\//i.exec(path)?.[1].toUpperCase() ?? '', name: path.split('/').filter(Boolean).pop() ?? path };
}

const ROW = 'group flex min-h-7 pointer-coarse:min-h-(--row-h) w-full items-center gap-1.5 px-(--page-gutter) text-left text-13';

/** Without width until its row is pointed at (or it is tabbed to): unseen, it cut every name short. */
function RenameButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <Button size='icon-sm' variant='ghost' onClick={onClick} aria-label={label} title={label} className='-my-1 shrink-0 pointer-fine:not-focus-visible:not-group-hover:-ml-1.5 pointer-fine:not-focus-visible:not-group-hover:w-0 pointer-fine:not-focus-visible:not-group-hover:min-w-0 pointer-fine:not-focus-visible:not-group-hover:overflow-hidden pointer-fine:not-focus-visible:not-group-hover:p-0 pointer-fine:not-focus-visible:not-group-hover:opacity-0'><Pencil /></Button>
  );
}

function ShowRow({ it, onRename }: { it: ServerTitle; onRename: (target: RenameTarget) => void }) {
  const [open, setOpen] = useState(false);
  const [seasons, setSeasons] = useState<ServerSeason[] | null>(null);
  const [openSeasons, setOpenSeasons] = useState<Record<string, boolean>>({});
  const canExpand = it.present && !!it.location;

  async function toggle() {
    if (!canExpand) return;
    setOpen(!open);
    if (open || seasons !== null) return;
    try {
      setSeasons((await api.serverShow(it.location!)).seasons);
    } catch (e: any) {
      toast.error(e.message);
      setSeasons([]);
    }
  }

  return (
    <div>
      <button type='button' onClick={() => void toggle()} disabled={!canExpand} aria-expanded={open} title={it.location ?? undefined} className={cn(ROW, 'focus-inset enabled:cursor-pointer enabled:hover:bg-raised')}>
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90', !canExpand && 'invisible')} aria-hidden='true' />
        <span className='truncate'>{it.name}</span>
      </button>
      {open && (
        <div className='pb-1'>
          {seasons === null ? <Spinner className='my-2 ml-[calc(var(--page-gutter)+18px)] size-3.5' />
            : seasons.length === 0 ? <p className='py-1 pl-[calc(var(--page-gutter)+18px)] text-13 text-muted-foreground'>No episodes</p>
            : seasons.map((season) => {
              const shown = openSeasons[season.name] ?? seasons.length === 1;
              return (
                <div key={season.name}>
                  <button type='button' aria-expanded={shown} onClick={() => setOpenSeasons((current) => ({ ...current, [season.name]: !shown }))} className={cn(ROW, 'cursor-pointer pl-[calc(var(--page-gutter)+18px)] text-foreground-soft hover:bg-raised focus-inset')}>
                    <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', shown && 'rotate-90')} aria-hidden='true' />
                    {season.name}
                    <span className='font-mono text-12 text-muted-foreground'>{season.episodes.length}</span>
                  </button>
                  {shown && season.episodes.map((episode) => (
                    <div key={episode.path} className={cn(ROW, 'pl-[calc(var(--page-gutter)+36px)] font-mono hover:bg-raised')} title={episode.path}>
                      <span className='min-w-0 flex-1 truncate'>{episodeName(episode.name, it.name)}</span>
                      <RenameButton label='Rename the file' onClick={() => onRename({ kind: 'episode', name: episode.name, path: episode.path })} />
                      <span className='shrink-0 text-muted-foreground'>{episode.size ? formatBytes(episode.size) : ''}</span>
                    </div>
                  ))}
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}

/** A title that can be picked up and dropped on another library folder. */
function DragRow({ it, moving, children }: { it: ServerTitle; moving: boolean; children: ReactNode }) {
  const can = it.present && !!it.location && !!it.directory && !moving;
  return (
    <div
      draggable={can}
      onDragStart={(event) => {
        if (!can) return;
        dragging = { location: it.location!, directory: it.directory!, name: it.name };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(DRAG_TYPE, it.location!);
        event.dataTransfer.setData('text/plain', it.name);
      }}
      onDragEnd={() => {
        dragging = null;
      }}
      className={cn('group/drag relative', can && 'cursor-grab active:cursor-grabbing', moving && 'opacity-50')}
      title={moving ? 'Being moved' : undefined}
    >
      {can && (
        <GripVertical aria-hidden='true' className='pointer-events-none absolute left-0 top-2 size-3 text-transparent group-hover/drag:text-muted-foreground' />
      )}
      {children}
    </div>
  );
}

/** Where a title can be dropped: a folder other than its own. The groups below and the folder
 *  rows at the top both are (scrolling down to a far folder was tedious). */
function useDropTarget(directory: string, enabled: boolean, onDrop: (location: string, targetRoot: string) => void) {
  const [over, setOver] = useState(false);
  const accepts = () => enabled && dragging !== null && dragging.directory.toLocaleLowerCase() !== directory.toLocaleLowerCase();
  const handlers = {
    onDragOver: (event: DragEvent) => {
      if (!accepts()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (!over) setOver(true);
    },
    onDragLeave: (event: DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (event: DragEvent) => {
      setOver(false);
      const location = event.dataTransfer.getData(DRAG_TYPE) || dragging?.location;
      if (!accepts() || !location) return;
      event.preventDefault();
      onDrop(location, directory);
    },
  };
  return { over, handlers };
}

const DROP = 'bg-brand/20 outline-2 -outline-offset-2 outline-brand';

/** One library folder's titles; a title of another folder dropped on it is moved there. */
function Folder({ directory, items, dropTarget, expandable, renamable, revision, moving, onRename, onDrop }: {
  directory: string;
  items: ServerTitle[];
  dropTarget: boolean;
  expandable?: boolean;
  renamable?: boolean;
  revision: number;
  moving: Set<string>;
  onRename: (target: RenameTarget) => void;
  onDrop: (location: string, targetRoot: string) => void;
}) {
  const { over, handlers } = useDropTarget(directory, dropTarget, onDrop);
  return (
    <section {...handlers} className={cn('pb-3', over && DROP)}>
      <p className='sticky top-0 z-10 flex h-7 items-center justify-between gap-3 bg-raised px-(--page-gutter) font-mono text-13 text-foreground-soft'>
        <span className='truncate' title={directory}>{directory}</span>
        <span className='shrink-0 text-muted-foreground'>{over ? 'Move here' : items.length}</span>
      </p>
      {items.map((it) => (
        <DragRow key={`${it.location ?? it.name}:${expandable ? revision : ''}`} it={it} moving={moving.has(it.location ?? '')}>
          {expandable ? <ShowRow it={it} onRename={onRename} /> : (
            <div className={cn(ROW, 'pl-[calc(var(--page-gutter)+18px)] hover:bg-raised')} title={it.location ?? undefined}>
              <span className='min-w-0 flex-1 truncate'>{it.name}</span>
              {renamable && it.present && it.location && <RenameButton label='Rename the folder and its file' onClick={() => onRename({ kind: 'movie', name: it.name, path: it.location! })} />}
            </div>
          )}
        </DragRow>
      ))}
    </section>
  );
}

/** A root as a chip in its library's head: a title dropped on it is moved there, without scrolling to it. */
function RootChip({ directory, onDrop }: { directory: string; onDrop: (location: string, targetRoot: string) => void }) {
  const { over, handlers } = useDropTarget(directory, true, onDrop);
  const { drive, name } = rootName(directory);
  return (
    <span {...handlers} title={directory} className={cn('shrink-0 rounded-item bg-lifted px-1 py-0.5 font-mono text-12 text-foreground-soft', over && DROP)}>
      {drive && <span className='mr-0.5 text-muted-foreground'>{drive}</span>}{name}
    </span>
  );
}

/** A library's folders: taken off, or another added. */
function Roots({ title, dirs, hint, busy, onAdd, onRemove }: {
  title: string; dirs: string[]; hint: string; busy: boolean; onAdd: (path: string) => Promise<void>; onRemove: (path: string) => void;
}) {
  const [path, setPath] = useState('');
  return (
    <Popover>
      <PopoverTrigger render={<Button size='icon-sm' variant='ghost' aria-label={title + ' folders'} title='Folders' className='ml-auto shrink-0' />}><FolderCog /></PopoverTrigger>
      <PopoverContent align='end' className='flex w-96 max-w-[92vw] flex-col gap-2'>
        <PopoverTitle>{title}</PopoverTitle>
        <ul>
          {dirs.map((directory) => (
            <li key={directory} className='flex items-center gap-2 border-b border-border font-mono text-13'>
              <span className='min-w-0 flex-1 truncate' title={directory}>{directory}</span>
              <Button size='icon-sm' variant='ghost' onClick={() => onRemove(directory)} disabled={busy} aria-label={'Remove ' + directory} title='Remove from bankai; its files stay'><Trash2 /></Button>
            </li>
          ))}
        </ul>
        <form className='flex gap-1.5' onSubmit={(event) => { event.preventDefault(); if (path.trim()) void onAdd(path).then(() => setPath('')); }}>
          <Input size='sm' className='flex-1 font-mono' value={path} onChange={(event) => setPath(event.target.value)} placeholder={hint} aria-label='Folder to add' />
          <Button size='icon-sm' variant='secondary' type='submit' disabled={busy || !path.trim()} aria-label='Add the folder'><Plus /></Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** One library: its name, count and roots in a line, its titles folder by folder under it. */
function Column({ title, items, filter, expandable, renamable, directories, manage, revision, moving, onRename, onDrop, className }: {
  title: string;
  items: ServerTitle[];
  filter: string;
  expandable?: boolean;
  renamable?: boolean;
  directories: string[];
  manage?: ReactNode;
  revision: number;
  moving: Set<string>;
  onRename: (target: RenameTarget) => void;
  onDrop: (location: string, targetRoot: string) => void;
  className?: string;
}) {
  const needle = filter.trim().toLowerCase();
  const filtered = needle ? items.filter((item) => item.name.toLowerCase().includes(needle)) : items;
  const same = (item: ServerTitle, directory: string) => item.directory?.toLocaleLowerCase() === directory.toLocaleLowerCase();
  const groups = directories.map((directory) => ({ directory, target: true, items: filtered.filter((item) => same(item, directory)) }));
  const loose = filtered.filter((item) => !directories.some((directory) => same(item, directory)));
  if (loose.length > 0) groups.push({ directory: 'Elsewhere', target: false, items: loose });
  return (
    <div className={cn('flex min-h-0 min-w-0 flex-col bg-card', className)}>
      <div className='flex h-10 shrink-0 items-center gap-1.5 bg-card pl-(--page-gutter) pr-2.5'>
        <h2 className='font-display text-20'>{title}</h2>
        <span className='shrink-0 whitespace-nowrap font-mono text-12 text-muted-foreground'>{needle ? `${filtered.length} of ${items.length}` : items.length}</span>
        <span className='no-bar fade-end flex min-w-0 gap-0.5 overflow-x-auto'>{directories.map((directory) => <RootChip key={directory} directory={directory} onDrop={onDrop} />)}</span>
        {manage}
      </div>
      <div data-keep-scroll={title} className='page-ground min-h-0 flex-1 overflow-y-auto'>
        {needle && filtered.length === 0 && <p className='px-(--page-gutter) py-1.5 text-13 text-muted-foreground'>Nothing matches</p>}
        {groups.filter((group) => !needle || group.items.length).map((group) => (
          <Folder key={group.directory} directory={group.directory} items={group.items} dropTarget={group.target} expandable={expandable} renamable={renamable} revision={revision} moving={moving} onRename={onRename} onDrop={onDrop} />
        ))}
      </div>
    </div>
  );
}

const KIND_NAME: Record<LibraryKind, string> = { movie: 'film', show: 'show', anime: 'anime', manga: 'manga' };

export default function Server() {
  const [contents, setContents] = useState<Record<LibraryKind, ServerTitle[]>>({ movie: [], show: [], anime: [], manga: [] });
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useKept('folders.filter', '');
  const [revision, setRevision] = useState(0);
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [dirs, setDirs] = useState<Record<LibraryKind, string[]>>({ movie: [], show: [], anime: [], manga: [] });
  // The one library a phone has room for.
  const [narrow, setNarrow] = useKept<LibraryKind>('folders.narrow', 'movie');
  const [dirBusy, setDirBusy] = useState(false);
  // A drop, checked by the server, waiting for the user's word.
  const [proposal, setProposal] = useState<LibraryMovePlan | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moves, setMoves] = useState<LibraryMove[]>([]);

  // The last answers: the same one again (coming back to the tab) changes nothing on the page.
  const lastContents = useRef<unknown>(null);
  const lastDirs = useRef<unknown>(null);

  async function load(rescan = false) {
    // The spinner only while there is nothing to show yet.
    if (rescan) setRescanning(true);
    else if (lastContents.current === null) setLoading(true);
    setError(null);
    try {
      const r = await api.serverContents(rescan);
      if (r === lastContents.current) return;
      lastContents.current = r;
      setContents({ movie: r.movies, show: r.shows, anime: r.anime ?? [], manga: r.manga ?? [] });
      setRevision((value) => value + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
      setRescanning(false);
    }
  }

  async function loadDirs() {
    try {
      const r = await api.serverDirs();
      if (r === lastDirs.current) return;
      lastDirs.current = r;
      setDirs({ movie: r.movie_dirs, show: r.show_dirs, anime: r.anime_dirs ?? [], manga: r.manga_dirs ?? [] });
    } catch (e: any) {
      toast.error(e.message);
    }
  }

  useEffect(() => {
    void load();
    void loadDirs();
  }, []);

  // Moves under way: the rows they take dim, and a finished one reads the folders again.
  const active = moves.some((move) => move.status === 'queued' || move.status === 'running');
  useEffect(() => {
    let alive = true;
    let timer = 0;
    let wasActive = false;
    async function poll() {
      try {
        const { moves: listed } = await api.libraryMoves();
        if (!alive) return;
        setMoves(listed);
        const now = listed.some((move) => move.status === 'queued' || move.status === 'running');
        if (wasActive && !now) void load();
        wasActive = now;
      } catch {
        /* the next poll may reach the server */
      }
      if (alive) timer = window.setTimeout(() => void poll(), wasActive ? 2_000 : 15_000);
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active]);
  const moving = useMemo(
    () => new Set(moves.filter((move) => move.status === 'queued' || move.status === 'running').map((move) => move.source)),
    [moves],
  );

  async function proposeMove(location: string, targetRoot: string) {
    try {
      setProposal(await api.planLibraryMove(location, targetRoot));
    } catch (e: any) {
      toast.error(`Cannot move: ${e.message}`);
    }
  }

  async function startMove() {
    if (!proposal) return;
    setMoveBusy(true);
    try {
      const started = await api.startLibraryMove(proposal.source, proposal.target.slice(0, proposal.target.lastIndexOf('/')));
      setMoves((current) => [...current, started]);
      toast.success(`Moving ${started.title}`);
      setProposal(null);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setMoveBusy(false);
    }
  }

  async function addDir(kind: ServerDirKind, path: string) {
    if (!path.trim()) return;
    setDirBusy(true);
    try {
      const r = await api.addServerDir(kind, path.trim());
      setDirs((current) => ({ ...current, [kind]: r.dirs }));
      toast.success('Folder added');
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setDirBusy(false);
    }
  }

  async function removeDir(kind: ServerDirKind, path: string) {
    setDirBusy(true);
    try {
      const r = await api.removeServerDir(kind, path);
      setDirs((current) => ({ ...current, [kind]: r.dirs }));
      toast.success('Folder removed');
      await load(true);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setDirBusy(false);
    }
  }

  function openRename(target: RenameTarget) {
    setRenameTarget(target);
    setRenameTitle(target.name);
  }

  async function renameServerItem() {
    if (!renameTarget) return;
    const title = renameTitle.trim();
    if (!title) {
      toast.error('No name given');
      return;
    }
    setRenameBusy(true);
    try {
      const result = await api.renameServerItem(renameTarget.kind, renameTarget.path, title);
      toast.success(
        result.renamed
          ? renameTarget.kind === 'movie'
            ? 'Folder and file renamed'
            : 'File renamed'
          : 'Nothing changed',
      );
      setRenameTarget(null);
      setRenameTitle('');
      await load(true);
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setRenameBusy(false);
    }
  }

  const otherKind = proposal && proposal.from_kind !== proposal.to_kind;

  return (
    <div className='-mx-(--page-gutter) -mb-(--page-bottom) flex h-[calc(100%+var(--page-bottom))] min-h-0 flex-col'>
      <div className='control-line flex flex-wrap items-center gap-2 px-(--page-gutter) pb-3'>
        <InputGroup className='w-56 max-md:w-full'>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput value={filter} onChange={(event) => setFilter(event.target.value)} placeholder='Title' aria-label='Title' />
        </InputGroup>
        <ToggleGroup aria-label='Library' className='md:hidden' value={[narrow]} onValueChange={(value) => value[0] && setNarrow(value[0] as LibraryKind)}>
          {KINDS.map(({ kind, title }) => <ToggleGroupItem key={kind} value={kind}>{title}</ToggleGroupItem>)}
        </ToggleGroup>
        <Button size='icon-sm' variant='ghost' className='ml-auto' onClick={() => void load(true)} disabled={rescanning} aria-label='Rescan' title='Rescan the folders'>
          <RefreshCw className={rescanning ? 'animate-spin' : ''} />
        </Button>
      </div>
      {error ? <p className='px-(--page-gutter) py-6 text-destructive'>{error}</p> : loading ? <Skeleton className='min-h-80 flex-1' /> : (
        <div className='grid min-h-0 flex-1 gap-px border-t border-border bg-border md:grid-cols-2 md:grid-rows-2 xl:grid-cols-4 xl:grid-rows-1'>
          {KINDS.map(({ kind, title, hint }) => (
            <Column
              key={kind}
              title={title}
              items={contents[kind]}
              directories={dirs[kind]}
              manage={kind !== 'manga' && <Roots title={title} dirs={dirs[kind]} hint={hint} busy={dirBusy} onAdd={(path) => addDir(kind, path)} onRemove={(path) => void removeDir(kind, path)} />}
              filter={filter}
              renamable={kind === 'movie'}
              expandable={kind === 'show' || kind === 'anime'}
              revision={revision}
              moving={moving}
              onRename={openRename}
              onDrop={proposeMove}
              className={kind === narrow ? undefined : 'max-md:hidden'}
            />
          ))}
        </div>
      )}

      <AlertDialog open={!!proposal} onOpenChange={(open) => !open && !moveBusy && setProposal(null)}>
        <AlertDialogContent size='default'>
          <AlertDialogHeader>
            <AlertDialogTitle>{otherKind ? `Move a ${KIND_NAME[proposal!.from_kind]} into a ${KIND_NAME[proposal!.to_kind]} folder?` : 'Move?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {proposal?.same_drive
                ? 'Same drive: renamed into place at once.'
                : 'Another drive: copied and checked, the original removed only once the copy is whole.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {proposal && (
            <div className='flex flex-col gap-3 text-13'>
              <div className='flex flex-col gap-1 bg-field-surface px-3 py-2 font-mono text-13'>
                <span className='truncate' title={proposal.source}>{proposal.source}</span>
                <span className='flex items-center gap-1.5 truncate text-foreground' title={proposal.target}>
                  <MoveRight className='size-3.5 shrink-0 text-muted-foreground' /> {proposal.target}
                </span>
              </div>
              <p className='text-muted-foreground'>
                {proposal.files} file{proposal.files === 1 ? '' : 's'}, {formatBytes(proposal.size)}
              </p>
              {proposal.warnings.map((warning) => (
                <p key={warning} className='flex items-start gap-2 text-warning'>
                  <TriangleAlert className='mt-0.5 size-4 shrink-0' /> {warning}
                </p>
              ))}
            </div>
          )}
          <AlertDialogFooter>
            <Button variant='secondary' onClick={() => setProposal(null)} disabled={moveBusy}>Cancel</Button>
            <Button variant={otherKind ? 'destructive' : 'primary'} onClick={() => void startMove()} disabled={moveBusy}>
              {moveBusy ? <Spinner /> : <MoveRight data-icon='inline-start' />}
              {otherKind ? 'Move anyway' : 'Move'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={!!renameTarget}
        onOpenChange={(open) => {
          if (!open && !renameBusy) {
            setRenameTarget(null);
            setRenameTitle('');
          }
        }}
      >
        <DialogContent data-confirm className='w-[min(40rem,92vw)]'>
          <DialogHeader>
            <DialogTitle>Rename {renameTarget?.kind === 'movie' ? 'film' : 'episode'}</DialogTitle>
            <DialogDescription>{renameTarget?.kind === 'movie' ? 'The folder and the files named like it.' : 'This file alone.'}</DialogDescription>
          </DialogHeader>
          <Input
            aria-label='New name'
            className='font-mono'
            value={renameTitle}
            onChange={(event) => setRenameTitle(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && void renameServerItem()}
            autoFocus
          />
          <DialogFooter>
            <Button variant='secondary' onClick={() => setRenameTarget(null)} disabled={renameBusy}>Cancel</Button>
            <Button onClick={() => void renameServerItem()} disabled={renameBusy || !renameTitle.trim()}>
              {renameBusy ? <Spinner /> : <Pencil data-icon='inline-start' />}
              Rename
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Plus, Save, Sparkles, Trash2, Undo2 } from '@/icons';
import { toast } from '@/lib/toast';
import { api, type AnimeArc, type AnimeArcSeason } from '@/lib/api';
import { Button } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { Input } from '@zonsh/ui';
import { Skeleton } from '@zonsh/ui';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@zonsh/ui';
import { ToggleGroup, ToggleGroupItem } from '@zonsh/ui';
import { EmptyList } from '@/components/empty-mark';
import { LoadFailed } from '@/components/load-failed';

/** An entry's arcs as rows: each arc's first episode and name; its last is the next one's first - 1. */
function Rows({ arcs, total, first, onChange }: { arcs: AnimeArc[]; total: number; /** The season the first arc is. */ first: number; onChange: (arcs: AnimeArc[]) => void }) {
  function set(index: number, change: Partial<AnimeArc>) {
    onChange(arcs.map((arc, at) => (at === index ? { ...arc, ...change } : arc)));
  }
  return (
    <Table variant='plain' size='sm'>
      <TableHeader>
        <TableRow>
          <TableHead className='w-16'>Season</TableHead>
          <TableHead className='w-28'>From</TableHead>
          <TableHead>Episodes</TableHead>
          <TableHead className='w-full'>Name</TableHead>
          <TableHead><span className='sr-only'>Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {arcs.map((arc, index) => {
          const last = index + 1 < arcs.length ? arcs[index + 1].from - 1 : total;
          return (
            <TableRow key={index}>
              <TableCell className='font-mono text-13 text-muted-foreground'>{first + index}</TableCell>
              <TableCell>
                <Input
                  size='sm'
                  className='w-20 font-mono'
                  type='number'
                  min={1}
                  aria-label={`First episode of arc ${index + 1}`}
                  value={arc.from}
                  disabled={index === 0}
                  onChange={(event) => set(index, { from: Number(event.target.value) || 1 })}
                />
              </TableCell>
              <TableCell className='whitespace-nowrap font-mono text-muted-foreground'>
                {arc.from}–{last || '…'}<span className='ml-3 text-foreground'>{last ? Math.max(0, last - arc.from + 1) : '?'}</span>
              </TableCell>
              <TableCell>
                <Input size='sm' aria-label={`Name of arc ${index + 1}`} placeholder='Arc name' value={arc.name} onChange={(event) => set(index, { name: event.target.value })} />
              </TableCell>
              <TableCell>
                <Button size='icon-sm' variant='ghost' aria-label={`Remove arc ${index + 1}`} disabled={index === 0} onClick={() => onChange(arcs.filter((_, at) => at !== index))}>
                  <Trash2 />
                </Button>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/**
 * A show's seasons split into arcs by hand: an entry that is one long season (Bleach's 366
 * episodes) becomes a season per arc, named, its episodes keeping their numbers (S02E21).
 */
export function SeasonArcsDialog({ collectionId, title, onClose, onChanged }: {
  collectionId: number | null;
  title: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [seasons, setSeasons] = useState<AnimeArcSeason[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [draft, setDraft] = useState<AnimeArc[]>([]);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    if (collectionId === null) return;
    setSeasons(null);
    setFailed(null);
    api.animeArcs(collectionId)
      .then((answer) => {
        setSeasons(answer.seasons);
        const first = answer.seasons.find((season) => season.arcs.length || season.suggested.length) ?? answer.seasons[0];
        setPicked(first?.anilist_id ?? null);
      })
      .catch((error: any) => setFailed(error.message));
  }, [collectionId, asked]);

  const season = seasons?.find((row) => row.anilist_id === picked) ?? null;
  useEffect(() => {
    if (season) setDraft(season.arcs.length ? season.arcs : [{ from: 1, name: '' }]);
  }, [season]);

  const sorted = [...draft].sort((a, b) => a.from - b.from);
  const problem = draft.length > 1 || draft[0]?.name
    ? draft.some((arc) => !arc.name.trim())
      ? 'Every arc needs a name.'
      : draft.some((arc) => arc.name.includes('/'))
        ? 'A name cannot hold /.'
        : new Set(draft.map((arc) => arc.from)).size !== draft.length
          ? 'Two arcs start at the same episode.'
          : null
    : null;

  async function save(arcs: AnimeArc[]) {
    if (collectionId === null || !season) return;
    setSaving(true);
    try {
      const answer = await api.saveAnimeArcs(collectionId, season.anilist_id, arcs);
      setSeasons(answer.seasons);
      toast.success(arcs.length ? `${arcs.length} seasons; ${answer.moved} files moved into them` : `One season again; ${answer.moved} files moved`);
      onChanged();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={collectionId !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='xl' className='max-h-[90dvh]'>
        <DialogHeader>
          <DialogTitle>{title}, split into arcs</DialogTitle>
        </DialogHeader>
        <DialogBody className='flex flex-col gap-3'>
          {seasons === null ? (failed ? <LoadFailed message={failed} onRetry={() => setAsked((times) => times + 1)} /> : <Skeleton className='h-48 w-full' />) : seasons.length === 0 ? (
            <EmptyList>Nothing here can be split</EmptyList>
          ) : (
            <>
              {seasons.length > 1 && (
                <ToggleGroup<string> aria-label='Season to split' value={[String(picked)]} onValueChange={(values) => values[0] && setPicked(Number(values[0]))}>
                  {seasons.map((row) => (
                    <ToggleGroupItem<string> key={row.anilist_id} value={String(row.anilist_id)}>{row.title}</ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}
              {season && (
                <>
                  <p className='font-mono text-12 text-muted-foreground'>
                    <span className='text-foreground'>{season.title}</span>, {season.on_disk}/{season.episodes} episodes, season {season.season}{season.arcs.length ? `, ${season.arcs.length} arcs` : ''}
                  </p>
                  <Rows arcs={draft} total={season.episodes} first={season.season} onChange={setDraft} />
                  <div className='flex flex-wrap items-center gap-2'>
                    <Button size='sm' variant='secondary' onClick={() => setDraft([...sorted, { from: (sorted[sorted.length - 1]?.from ?? 0) + 1, name: '' }])}>
                      <Plus data-icon='inline-start' /> Add arc
                    </Button>
                    {season.suggested.length > 0 && (
                      <Button size='sm' variant='secondary' onClick={() => setDraft(season.suggested)} title='The arcs of the official season split, to check and adjust'>
                        <Sparkles data-icon='inline-start' /> Fill in {season.suggested.length} known arcs
                      </Button>
                    )}
                    {problem && <span className='text-13 text-destructive'>{problem}</span>}
                  </div>
                </>
              )}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {season && season.arcs.length > 0 && (
            <Button variant='ghost' className='mr-auto' disabled={saving} onClick={() => void save([])}>
              <Undo2 data-icon='inline-start' /> One season again
            </Button>
          )}
          <Button variant='secondary' onClick={onClose}>Close</Button>
          <Button title='Moves the files at once; Jellyfin may forget what was watched of them' disabled={!season || saving || Boolean(problem) || !draft[0]?.name.trim()} onClick={() => void save(sorted)}>
            <Save data-icon='inline-start' /> {saving ? 'Moving files…' : 'Save and move files'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

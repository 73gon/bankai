import { useEffect, useState } from 'react';
import { Download, Pencil, Replace } from 'lucide-react';
import { toast } from '@/lib/toast';
import { Button } from '@zonsh/ui';
import { Checkbox, Spinner } from '@zonsh/ui';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import { api, type ReplacementPlan } from '@/lib/api';
import { AniListPickDialog } from '@/components/AniListPickDialog';

// A season pack ("Show - S01") names no last episode: every one it has.
const SEASON_PACK_LAST = 999;

export const pad = (n: number) => String(n).padStart(2, '0');

/** "episode 05", "episodes 01–12", or "the whole season" for a season pack. */
export function episodesLabel([first, last]: [number, number]) {
  if (last >= SEASON_PACK_LAST) return 'the whole season';
  return first === last ? `episode ${pad(first)}` : `episodes ${pad(first)}–${pad(last)}`;
}

export function replaceLabel(episodes: [number, number]) {
  const [first, last] = episodes;
  if (last >= SEASON_PACK_LAST) return 'Replace whole season';
  return first === last ? `Replace episode ${pad(first)}` : `Replace season ${pad(first)}–${pad(last)}`;
}

/** The release a card would take: one Erai-raws lists, or a batch held for the card. */
export interface ReplaceCandidate {
  info_hash: string;
  name: string;
  episodes: [number, number];
}

/**
 * The confirm step for taking a release in place of what a review card holds -- or, with no
 * card (``cardKey`` empty, ``verb`` "Download"), straight from the Erai-raws page for the
 * AniList entry its name says.
 *
 * Shows what it would change before anything is queued. Without a card, the entry the name was
 * matched to can be changed (Change), for this release alone. On confirm the dialog
 * closes at once and the queueing runs in the background: ``onStart`` and
 * ``onSettled`` bracket it, ``onQueued`` follows a success.
 */
export function ReplaceDialog({
  cardKey,
  label,
  candidate,
  verb = 'Replace',
  onClose,
  onStart,
  onSettled,
  onQueued,
}: {
  cardKey: string;
  label: string;
  candidate: ReplaceCandidate | null;
  verb?: 'Replace' | 'Download batch' | 'Download';
  onClose: () => void;
  onStart?: (infoHash: string) => void;
  onSettled?: (infoHash: string) => void;
  onQueued?: () => void;
}) {
  const [plan, setPlan] = useState<ReplacementPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  // Files with German replaced by a release without: only once confirmed.
  const [loseGerman, setLoseGerman] = useState(false);
  // The entry picked by hand instead of the one the name says; for this release alone.
  const [chosen, setChosen] = useState<number | undefined>(undefined);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    setChosen(undefined);
  }, [candidate]);

  useEffect(() => {
    if (!candidate) return;
    let current = true;
    setPlan(null);
    setPlanError(null);
    setLoseGerman(false);
    api
      .replacementPlan(cardKey, candidate.info_hash, chosen)
      .then((answer) => current && setPlan(answer))
      .catch((error: any) => current && setPlanError(error.message));
    return () => {
      current = false;
    };
  }, [cardKey, candidate, chosen]);

  async function confirm() {
    if (!candidate) return;
    const row = candidate;
    onClose();
    onStart?.(row.info_hash);
    try {
      const result = await api.replaceFromErai(cardKey, row.info_hash, label, loseGerman, chosen);
      toast.success(`Queued ${result.queued}`);
      onQueued?.();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      onSettled?.(row.info_hash);
    }
  }

  const Icon = verb === 'Replace' ? Replace : Download;
  const title = !candidate
    ? verb
    : verb === 'Replace'
      ? replaceLabel(candidate.episodes)
      : verb === 'Download'
        ? `Download ${episodesLabel(candidate.episodes)}`
        : `Download batch: ${episodesLabel(candidate.episodes)}`;

  const change = !cardKey && (
    <Button variant='ghost' size='sm' className='ml-1 h-6 px-2 align-baseline' onClick={() => setPicking(true)}>
      <Pencil data-icon='inline-start' /> Change
    </Button>
  );

  return (
    <>
    <AniListPickDialog
      query={picking && candidate ? candidate.name.replace(/^\[[^\]]*\]\s*/, '').replace(/\s+-\s+\d.*$/, '') : null}
      onClose={() => setPicking(false)}
      onPick={async (anime) => { setChosen(anime.anilist_id); setPicking(false); }}
      title='Which anime is it, this once?'
      action='Choose'
    />
    <Dialog open={candidate !== null && !picking} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size='sm' className='max-w-xl'>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className='font-mono text-[12.5px] [overflow-wrap:anywhere]'>{candidate?.name}</DialogDescription>
        </DialogHeader>
        <DialogBody>
        {planError ? (
          <div className='flex flex-col items-start gap-2'>
            <p className='text-destructive'>{planError}</p>
            {change}
          </div>
        ) : !plan ? (
          <Spinner />
        ) : (
          <dl className='grid grid-cols-[6.5rem_1fr] text-[13px] [&>*]:border-t [&>*]:border-border [&>*]:py-1.5 [&>dt]:text-muted-foreground'>
            <dt>Anime</dt>
            <dd>
              <span className='font-[620]'>{plan.anilist_title}</span>
              {plan.anilist_year ? <span className='ml-1.5 font-mono text-muted-foreground'>{plan.anilist_year}</span> : null}
              {plan.chosen && <span className='ml-1.5 text-muted-foreground'>picked by hand</span>}
              {change}
            </dd>
            <dt>Takes</dt>
            <dd>{episodesLabel([plan.first, plan.last])}</dd>
            <dt>Subtitles</dt>
            <dd className={plan.german ? 'text-success' : 'text-warning'}>{plan.german ? 'German' : 'no German listed'}</dd>
            <dt>Held</dt>
            <dd>{plan.held_count ? `replaces ${plan.held_count} release${plan.held_count === 1 ? '' : 's'}` : 'none of its episodes'}</dd>
            <dt>Library</dt>
            <dd>{plan.file_count ? `replaces ${plan.file_count} file${plan.file_count === 1 ? '' : 's'}` : 'has none of them'}</dd>
            {plan.german_dubs_kept.length > 0 && (
              <>
                <dt>Kept</dt>
                <dd className='text-transfer'>{plan.german_dubs_kept.map(pad).join(', ')}, German dub</dd>
              </>
            )}
            {plan.replaces_german > 0 && (
              <>
                <dt className='text-destructive!'>Loses German</dt>
                <dd>
                  <label className='flex items-center gap-2'>
                    <Checkbox checked={loseGerman} onCheckedChange={(next) => setLoseGerman(Boolean(next))} />
                    Take it anyway, {plan.replaces_german} file{plan.replaces_german === 1 ? '' : 's'} lose{plan.replaces_german === 1 ? 's' : ''} German
                  </label>
                </dd>
              </>
            )}
          </dl>
        )}
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' onClick={onClose}>Cancel</Button>
          <Button onClick={() => void confirm()} disabled={!plan || (plan.replaces_german > 0 && !loseGerman)}>
            <Icon data-icon='inline-start' /> {verb}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

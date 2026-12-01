import { useRef, useState } from 'react';
import { Clapperboard, Sparkles } from 'lucide-react';
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@zonsh/ui';
import type { FilmHome } from '@/lib/api';

/**
 * The question for an anime film bankai cannot place by itself (``anime_missing.FilmUnsure``): its show in
 * the anime library, or a film for Movies & Shows. ``ask`` resolves to the answer, or null when dismissed.
 */
export function useFilmHomeQuestion() {
  const [open, setOpen] = useState<{ title: string; reason: string } | null>(null);
  const answer = useRef<(home: FilmHome | null) => void>(() => undefined);

  function ask(title: string, reason: string): Promise<FilmHome | null> {
    return new Promise((resolve) => {
      answer.current = resolve;
      setOpen({ title, reason });
    });
  }

  function settle(home: FilmHome | null) {
    answer.current(home);
    answer.current = () => undefined;
    setOpen(null);
  }

  const dialog = (
    <Dialog open={open !== null} onOpenChange={(next) => { if (!next) settle(null); }}>
      <DialogContent size='sm' data-confirm=''>
        <DialogHeader>
          <DialogTitle>Where does {open?.title} go?</DialogTitle>
          <DialogDescription>
            AniList files it as a film, and bankai cannot tell whether it belongs to a show: {open?.reason}.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='text-sm text-muted-foreground'>
          In the anime library it is a special of its show (Season 00); in Movies & Shows it is a film of its own.
        </DialogBody>
        <DialogFooter>
          <Button variant='secondary' onClick={() => settle('movie')}><Clapperboard data-icon='inline-start' /> Movies & Shows</Button>
          <Button onClick={() => settle('anime')}><Sparkles data-icon='inline-start' /> Anime library</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return { ask, dialog };
}

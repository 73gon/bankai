import type { ArtworkText } from '@/lib/api';
import { StatusTag } from '@/components/status-tag';

const SLOT_NAMES: Record<string, string> = { poster: 'poster', landscape: 'landscape thumb' };

/** The slots (poster, thumb) with no clean picture carrying the title: only cinema advertisements ("ad") or
 *  nothing with text ("none"). A slot chosen by hand is never one. */
export function missingTextArt(art: ArtworkText | undefined): string[] {
  if (!art) return [];
  return Object.entries(art).filter(([, verdict]) => verdict === 'ad' || verdict === 'none').map(([slot]) => slot);
}

/** "No text artwork": the poster or thumb has no clean picture with the title -- choose one in Artwork. */
export function TextArtTag({ art, className }: { art: ArtworkText | undefined; className?: string }) {
  const slots = missingTextArt(art);
  if (!slots.length) return null;
  const why = slots.map((slot) => `${SLOT_NAMES[slot] ?? slot}: ${art?.[slot as 'poster'] === 'ad' ? 'only advertisement-style art with the title' : 'no art with the title'}`);
  return (
    <StatusTag variant='muted' className={className} title={`${why.join('; ')}. Choose one by hand in Artwork.`}>
      No text artwork
    </StatusTag>
  );
}

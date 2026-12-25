import { cn } from '@zonsh/ui';
import { KIND, type Kind } from '@/shell/places';

/** How far something is, behind the text of its row: a tint of its kind's colour that ends in a clear edge. The row is `relative isolate overflow-hidden`. */
export function Fill({ percent, tone = 'text-film', className }: {
  percent: number | null | undefined;
  /** The ink it is a tint of: a kind's, or a state's. */
  tone?: string;
  className?: string;
}) {
  const share = Math.max(0, Math.min(100, percent ?? 0)) / 100;
  return <span aria-hidden='true' className={cn('row-fill', tone, className)} style={{ transform: `scaleX(${share})` }} />;
}

export const kindTone = (kind: Kind) => KIND[kind].ink;
/** The kind behind an address of bankai's own: "/a/queue" is anime's. */
export const toneOfLink = (href: string | null | undefined): string =>
  !href ? 'text-foreground-soft' : href.startsWith('/a/') ? KIND.anime.ink : href.startsWith('/m/') ? KIND.manga.ink : href.startsWith('/mas/') ? KIND.film.ink : 'text-foreground-soft';

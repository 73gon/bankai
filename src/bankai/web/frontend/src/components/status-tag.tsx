import type * as React from 'react';
import { cn } from '@zonsh/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';

/* A state in a word: its colour as ink over a faint tint of it, no border. Counts use zon's Badge. */
const tints = {
  default: 'bg-[color-mix(in_oklab,var(--foreground)_10%,var(--tag-ground))] text-foreground',
  secondary: 'bg-[color-mix(in_oklab,var(--foreground)_8%,var(--tag-ground))] text-foreground-soft',
  muted: 'bg-[color-mix(in_oklab,var(--foreground)_6%,var(--tag-ground))] text-muted-foreground',
  outline: 'text-foreground-soft shadow-[inset_0_0_0_1px_var(--field-edge)]',
  queue: 'bg-[color-mix(in_oklab,var(--foreground)_10%,var(--tag-ground))] text-foreground',
  review: 'bg-[color-mix(in_oklab,var(--brand)_18%,var(--tag-ground))] text-foreground',
  success: 'bg-[color-mix(in_oklab,var(--success)_var(--tag-tint),var(--tag-ground))] text-success',
  info: 'bg-[color-mix(in_oklab,var(--info)_var(--tag-tint),var(--tag-ground))] text-info',
  warning: 'bg-[color-mix(in_oklab,var(--warning)_var(--tag-tint),var(--tag-ground))] text-warning',
  destructive: 'bg-[color-mix(in_oklab,var(--destructive)_var(--tag-tint),var(--tag-ground))] text-destructive',
  transfer: 'bg-[color-mix(in_oklab,var(--transfer)_var(--tag-tint),var(--tag-ground))] text-transfer',
  starting: 'bg-[color-mix(in_oklab,var(--starting)_var(--tag-tint),var(--tag-ground))] text-starting',
  extract: 'bg-[color-mix(in_oklab,var(--extract)_var(--tag-tint),var(--tag-ground))] text-extract',
  torrent: 'bg-[color-mix(in_oklab,var(--torrent)_var(--tag-tint),var(--tag-ground))] text-torrent',
  repack: 'bg-[color-mix(in_oklab,var(--repack)_var(--tag-tint),var(--tag-ground))] text-repack',
} as const;

/** A tag in a poster's corner, 6px from both edges: readable over any cover. */
export const CORNER_TAG = 'bg-card/94';

export type StatusVariant = keyof typeof tints;

export interface StatusTagProps extends React.ComponentProps<'span'> {
  variant?: StatusVariant | null;
  /** A leading dot in the current ink. */
  dot?: boolean;
}

/** A status label. A `title` becomes a tooltip rather than the native one. */
export function StatusTag({ variant, dot, title, className, children, ...props }: StatusTagProps) {
  const tag = (
    <span
      data-slot='status-tag'
      data-variant={variant ?? 'default'}
      className={cn(
        'inline-flex min-h-[18px] w-fit shrink-0 items-center gap-1 rounded-item px-1.5 font-mono text-12 font-medium leading-none whitespace-nowrap',
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3",
        tints[variant ?? 'default'],
        className,
      )}
      {...props}
    >
      {dot && <span aria-hidden className='state-dot bg-current' />}
      {children}
    </span>
  );
  if (!title) return tag;
  return (
    <Tooltip>
      <TooltipTrigger render={tag} />
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
}

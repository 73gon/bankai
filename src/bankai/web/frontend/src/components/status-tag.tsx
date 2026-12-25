import type * as React from 'react';
import { cn } from '@zonsh/ui';
import { Tooltip, TooltipContent, TooltipTrigger } from '@zonsh/ui';

/* A state in a word: its colour as ink over a faint tint of it, no border. Counts use zon's Badge. */
const tints = {
  default: 'bg-foreground/10 text-foreground',
  secondary: 'bg-foreground/8 text-foreground-soft',
  muted: 'bg-foreground/6 text-muted-foreground',
  outline: 'text-foreground-soft shadow-[inset_0_0_0_1px_var(--field-edge)]',
  queue: 'bg-foreground/10 text-foreground',
  review: 'bg-brand/18 text-foreground',
  success: 'bg-success/14 text-success',
  info: 'bg-info/14 text-info',
  warning: 'bg-warning/14 text-warning',
  destructive: 'bg-destructive/16 text-destructive',
  transfer: 'bg-transfer/14 text-transfer',
  starting: 'bg-starting/16 text-starting',
  extract: 'bg-extract/14 text-extract',
  torrent: 'bg-torrent/14 text-torrent',
  repack: 'bg-repack/14 text-repack',
  accent: 'bg-warning/14 text-warning',
} as const;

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
        'inline-flex min-h-[18px] w-fit shrink-0 items-center gap-1 rounded-item px-1.5 font-mono text-[12px] font-medium leading-none whitespace-nowrap',
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3",
        tints[variant ?? 'default'],
        className,
      )}
      {...props}
    >
      {dot && <span aria-hidden className='size-1.5 rounded-full shrink-0 bg-current' />}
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

import type { ReactNode } from 'react';
import { cn } from '@zonsh/ui';

/** A filter for what needs a look: its name and how many there are; lit while it filters. Gone at none. */
export function Attention({ count, on, onChange, title, children }: {
  count: number;
  on: boolean;
  onChange: (on: boolean) => void;
  title: string;
  children: ReactNode;
}) {
  if (!count && !on) return null;
  return (
    <button
      type='button'
      aria-pressed={on}
      onClick={() => onChange(!on)}
      title={title}
      className={cn(
        'press flex h-(--control-h-sm) shrink-0 cursor-pointer items-center gap-1.5 rounded-control px-2 text-[13px] whitespace-nowrap focus-ring',
        on ? 'bg-lifted text-foreground' : 'text-muted-foreground hover:bg-raised hover:text-foreground',
      )}
    >
      {children}
      <span className={cn('font-mono text-[12px]', on ? 'text-brand' : 'text-foreground-soft')}>{count}</span>
    </button>
  );
}

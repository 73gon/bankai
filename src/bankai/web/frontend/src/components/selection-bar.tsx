import type { ReactNode } from 'react';
import { X } from '@/icons';
import { Button, cn } from '@zonsh/ui';

/** What floats over a page's foot while something waits for a decision: a count, its word, the buttons. */
export function FloatingBar({ count, word, className, children }: { count: number; word: string; className?: string; children?: ReactNode }) {
  return (
    <div className={cn('sticky bottom-4 z-10 mx-auto flex flex-wrap items-center gap-2 rounded-lg bg-popover py-1.5 pl-4 pr-1.5 shadow-bar transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0', className)}>
      <span className='mr-2 inline-flex items-baseline gap-1.5 text-13 text-foreground-soft'>
        <span className='font-display text-20 leading-0 text-brand'>{count}</span>{word}
      </span>
      {children}
    </div>
  );
}

/**
 * What can be done to the ticked rows of a table, at the bottom of the view while any are ticked. It sits
 * below the table, so ticking never moves a row. Shift-click ticks a range, Ctrl+A all, Esc none.
 */
export function SelectionBar({ count, noun, onClear, children }: {
  count: number;
  noun: string;
  onClear: () => void;
  children?: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <FloatingBar className='selection-bar' count={count} word={noun + (count === 1 ? '' : 's')}>
      {children}
      <Button size='sm' variant='ghost' onClick={onClear} aria-label='Clear' title='Clear (Esc)'>
        <X data-icon='inline-start' /> <span className='max-sm:hidden'>Clear</span>
      </Button>
    </FloatingBar>
  );
}

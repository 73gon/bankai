import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from '@zonsh/ui';

/**
 * What can be done to the ticked rows of a table, at the bottom of the view while any are ticked. It sits
 * below the table, so ticking never moves a row. Shift-click ticks a range, Ctrl+A all, Esc none.
 */
export function SelectionBar({ count, noun, onClear, children }: {
  count: number;
  noun: string;
  onClear: () => void;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className='sticky bottom-4 z-10 mx-auto flex flex-wrap items-center gap-2 rounded-control surface-container px-3 py-2 shadow-overlay transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0'>
      <span className='text-xs text-muted-foreground'>
        <span className='font-mono tabular-nums text-foreground'>{count}</span> {noun}{count === 1 ? '' : 's'} selected
      </span>
      {children}
      <Button size='sm' variant='ghost' onClick={onClear} title='Esc'>
        <X data-icon='inline-start' /> Clear
      </Button>
    </div>
  );
}

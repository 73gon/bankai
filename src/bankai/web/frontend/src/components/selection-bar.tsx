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
    <div className='sticky bottom-4 z-10 mx-auto flex flex-wrap items-center gap-2 rounded-[4px] bg-lifted py-1.5 pl-4 pr-1.5 shadow-[0_10px_40px_rgb(0_0_0/0.55)] transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0'>
      <span className='mr-2 text-[13px] text-foreground-soft'>
        <span className='wide mr-1 text-[17px] font-[680] text-brand'>{count}</span> {noun}{count === 1 ? '' : 's'}
      </span>
      {children}
      <Button size='sm' variant='ghost' onClick={onClear} title='Esc'>
        <X data-icon='inline-start' /> Esc
      </Button>
    </div>
  );
}

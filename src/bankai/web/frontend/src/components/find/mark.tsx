import { Check } from '@/icons';
import { cn } from '@zonsh/ui';

/** One of these: the ring before a row that is chosen as a whole (`role='radio'` on the row). */
export function Mark({ on }: { on: boolean }) {
  return <span aria-hidden='true' className={cn('size-3.5 shrink-0 rounded-full border', on ? 'border-[4px] border-brand' : 'border-foreground/45')} />;
}

/** Any of these: the checkbox's look before a row that is ticked as a whole (`role='checkbox'` on the row). */
export function Tick({ on }: { on: boolean }) {
  return (
    <span aria-hidden='true' data-slot='checkbox' data-checked={on ? '' : undefined} className='relative inline-flex size-(--check-size) shrink-0 items-center justify-center rounded-checkbox border'>
      {on && <Check className='size-3' strokeWidth={3} />}
    </span>
  );
}

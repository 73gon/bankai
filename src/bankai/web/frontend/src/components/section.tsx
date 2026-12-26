import type { ReactNode } from 'react';
import { cn } from '@zonsh/ui';

/** A part of a page under its name: a rule across the page, the name set wide, its controls at the end of the line. */
export function Section({ title, note, actions, children, className, id }: {
  title: ReactNode;
  /** Small, beside the name: a count, a state. */
  note?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn('flex min-w-0 flex-col', className)}>
      <div className='flex min-h-[34px] flex-wrap items-center gap-x-3 gap-y-1 pb-1.5'>
        <span className='flex min-w-0 items-baseline gap-3'>
          <h2 className='font-display text-20'>{title}</h2>
          {note != null && <span className='font-mono text-12 text-muted-foreground'>{note}</span>}
        </span>
        {actions && <div className='control-line-sm ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5'>{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** A quantity in a line: name, a bar, the figure in a column of one width, so stacked bars can be compared. `warn` turns it amber. */
export function Gauge({ label, value, max = 100, text, warn, title, className }: {
  label: ReactNode;
  value: number | null | undefined;
  max?: number;
  text: ReactNode;
  warn?: boolean;
  title?: string;
  className?: string;
}) {
  const share = value == null || !max ? 0 : Math.max(0, Math.min(1, value / max));
  return (
    <div className={cn('grid grid-cols-[4.5rem_minmax(2rem,1fr)_9.5rem] items-center gap-3 py-[3px]', className)} title={title}>
      <span className='truncate text-13 text-muted-foreground'>{label}</span>
      <span className='h-1.5 overflow-hidden rounded-full bg-track' aria-hidden='true'>
        <span className={cn('block h-full rounded-full', (warn ?? share >= 0.9) ? 'bg-warning' : 'bg-foreground/75')} style={{ width: `${share * 100}%`, minWidth: share > 0 ? 6 : 0 }} />
      </span>
      <span className={cn('text-right font-mono text-13', (warn ?? share >= 0.9) && 'text-warning')}>{text}</span>
    </div>
  );
}

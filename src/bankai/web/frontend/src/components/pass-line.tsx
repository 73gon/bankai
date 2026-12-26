import { useState, type ReactNode } from 'react';
import { Spinner, Switch, cn } from '@zonsh/ui';

/** A pass over a library, in a line across the page: its switch and name, what it still has to do, its state in short notes. */
export function PassLine({ name, title, on, onChange, figure, failed, actions, children }: {
  name: string;
  title?: string;
  on: boolean;
  onChange: (on: boolean) => void;
  /** The one number that matters: how much there is to gain. */
  figure: ReactNode;
  failed: Array<{ path: string; error: string }>;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className='mb-px bg-card px-(--page-gutter) py-2'>
      <div className='flex flex-wrap items-center gap-x-5 gap-y-1 sm:items-baseline'>
        {/* The empty letter gives the switch the name's baseline, so it stays at the first line when the notes take two. */}
        <span className='flex items-center text-14 before:content-["\200b"]'><Switch checked={on} aria-label={name} onCheckedChange={onChange} /></span>
        <span className={cn('text-14 font-semibold max-sm:min-w-0 max-sm:flex-1 sm:w-[252px] sm:shrink-0 sm:whitespace-nowrap', !on && 'text-muted-foreground')} title={title}>{name}</span>
        <span className='font-display text-22 leading-none sm:w-[96px] sm:shrink-0'>{figure}</span>
        <span className='flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3.5 gap-y-0.5 max-sm:order-last max-sm:basis-full'>
          {children}
          {failed.length > 0 && <button type='button' aria-expanded={open} onClick={() => setOpen((is) => !is)} className='cursor-pointer text-13 text-warning hover:underline focus-ring'>{failed.length} failed</button>}
        </span>
        {actions}
      </div>
      {open && (
        <ul className='py-1.5 font-mono text-13'>
          {failed.map((row) => (
            <li key={row.path} className='grid gap-x-4 py-0.5 md:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]'>
              <span className='truncate' title={row.path}>{row.path.split(/[\\/]/).pop()}</span>
              <span className='break-words text-muted-foreground'>{row.error}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PassNote({ children, title, running, after }: { children: ReactNode; title?: string; running?: boolean; /** Beside it, never cut. */ after?: string }) {
  return (
    <span title={title} className={cn('flex min-w-0 items-baseline gap-1.5 font-mono text-13', running ? 'max-w-max grow basis-56 text-foreground' : 'text-muted-foreground')}>
      {running && <Spinner className='size-3 shrink-0 self-center' />}
      <span className='truncate'>{children}</span>{after && <span className='shrink-0 text-muted-foreground'>{after}</span>}
    </span>
  );
}

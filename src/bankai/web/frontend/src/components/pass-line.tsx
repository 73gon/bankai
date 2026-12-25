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
      <div className='flex flex-wrap items-center gap-x-5 gap-y-1'>
        <Switch checked={on} aria-label={name} onCheckedChange={onChange} />
        <span className={cn('text-[14px] font-semibold max-sm:min-w-0 max-sm:flex-1', !on && 'text-muted-foreground')} title={title}>{name}</span>
        <span className='text-[17px] font-semibold'>{figure}</span>
        <span className='flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-0.5 max-sm:order-last max-sm:basis-full'>
          {children}
          {failed.length > 0 && <button type='button' aria-expanded={open} onClick={() => setOpen((is) => !is)} className='cursor-pointer text-[13px] text-warning hover:underline focus-ring'>{failed.length} failed</button>}
        </span>
        {actions}
      </div>
      {open && (
        <ul className='py-1.5 font-mono text-[12.5px]'>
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

export function PassNote({ children, title, running }: { children: ReactNode; title?: string; running?: boolean }) {
  return (
    <span title={title} className={cn('flex min-w-0 items-center gap-1.5 font-mono text-[12.5px]', running ? 'text-foreground' : 'text-muted-foreground')}>
      {running && <Spinner className='size-3 shrink-0' />}
      <span className='truncate'>{children}</span>
    </span>
  );
}

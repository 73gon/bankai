/** The review studio's small parts: a lane's head, a fact of the side column, a group of the control bar. */
import type { ReactNode } from 'react';
import { cn } from '@zonsh/ui';

export function LaneHead({ name, ink, children }: { name: string; ink: string; children?: ReactNode }) {
  return (
    <div className='flex min-h-6 items-center gap-3 font-mono text-[12.5px] text-muted-foreground'>
      <span className='flex items-center gap-2 font-semibold' style={{ color: ink }}>{name}</span>
      {children}
    </div>
  );
}

export function Fact({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className='flex items-baseline justify-between gap-4 border-b border-border py-1 text-[13px]'>
      <dt className='shrink-0 text-muted-foreground'>{label}</dt>
      <dd className={cn('min-w-0 truncate text-right font-mono', tone)}>{children}</dd>
    </div>
  );
}

export function BarGroup({ label, children, className }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <div role='group' aria-label={label} className={cn('flex flex-wrap items-center gap-1 lg:border-l lg:border-border lg:pl-4 lg:first:border-0 lg:first:pl-0', className)}>
      {label && <span className='mr-1 text-[13px] text-muted-foreground'>{label}</span>}
      {children}
    </div>
  );
}

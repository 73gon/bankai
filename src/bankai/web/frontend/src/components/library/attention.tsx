import { cn } from '@zonsh/ui';

export interface AttentionItem<K extends string> {
  value: K;
  label: string;
  count: number;
  title?: string;
}

/**
 * What of a library wants sorting out, each kind with its number: pressed, only those titles are shown. A kind with
 * nothing in it is not there.
 */
export function Attention<K extends string>({ items, value, onChange }: { items: Array<AttentionItem<K>>; value: K | null; onChange: (value: K | null) => void }) {
  return (
    <div className='flex min-w-0 flex-wrap items-center gap-px' role='group' aria-label='Only what wants sorting out'>
      {items.filter((item) => item.count > 0).map((item) => {
        const on = item.value === value;
        return (
          <button
            key={item.value}
            type='button'
            aria-pressed={on}
            title={item.title}
            onClick={() => onChange(on ? null : item.value)}
            className={cn('press flex h-(--control-h-sm) cursor-pointer items-center gap-1.5 rounded-control px-2 text-[13px] focus-ring', on ? 'bg-lifted text-foreground' : 'text-muted-foreground hover:bg-raised hover:text-foreground')}
          >
            {item.label}<span className={cn('font-mono text-[12px]', on ? 'text-brand' : 'text-foreground-soft')}>{item.count}</span>
          </button>
        );
      })}
    </div>
  );
}

import { ArrowDown, ArrowUp, ArrowUpDown } from '@/icons';
import { cn } from '@zonsh/ui';
import { TableHead, type TableHeadProps } from '@zonsh/ui';

export type SortDir = 'asc' | 'desc';
export type SortState<K extends string> = { key: K; dir: SortDir };

/** A column heading that sorts, for any table that has one. In a `fit` table
 *  it takes the column's fit options (`priority`, `inline`, …) as TableHead does.
 *
 *  The arrow only appears on the column actually sorting, and faintly on
 *  hover elsewhere, so a row of headings does not read as a row of controls
 *  competing for attention.
 */
export function SortHeader<K extends string>({
  label,
  column,
  sort,
  onSort,
  align = 'left',
  className,
  ...fit
}: {
  label: string;
  column: K;
  sort: SortState<K> | null;
  onSort: (key: K) => void;
  align?: 'left' | 'right';
  className?: string;
} & Pick<TableHeadProps, 'priority' | 'inline' | 'minWidth' | 'width' | 'titleColumn'>) {
  const active = sort?.key === column;
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <TableHead
      {...fit}
      numeric={align === 'right'}
      className={className}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type='button'
        onClick={() => onSort(column)}
        className={cn(
          'group relative flex w-full after:absolute after:inset-x-0 after:-inset-y-1.5 pointer-coarse:after:-inset-y-[10px] after:content-[""] cursor-pointer items-center gap-1 rounded-item whitespace-nowrap transition-colors hover:text-foreground focus-ring',
          active && 'text-foreground',
          align === 'right' && 'flex-row-reverse',
        )}
      >
        {label}
        <Icon
          aria-hidden='true'
          className={cn('size-3 shrink-0 transition-opacity', active ? 'opacity-100' : 'opacity-0 group-hover:opacity-50')}
        />
      </button>
    </TableHead>
  );
}

/** Flip the direction when the same column is clicked, else start afresh.
 *
 *  Text reads naturally A-Z and a number is nearly always most interesting at
 *  its largest, so the first click on a column should already be the answer.
 */
export function nextSort<K extends string>(
  current: SortState<K> | null,
  key: K,
  first: Record<K, SortDir>,
): SortState<K> {
  return current?.key === key
    ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
    : { key, dir: first[key] };
}

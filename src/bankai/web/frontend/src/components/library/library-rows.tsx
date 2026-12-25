import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp } from '@/icons';
import { cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import type { SortState } from '@/components/sort-header';

export interface LibraryColumn<T, K extends string> {
  key: K;
  label: string;
  /** A grid track: "5rem", "minmax(8rem, 1fr)". */
  width: string;
  end?: boolean;
  /** Shown from this width of the list on, in px; narrower, its cell stands on the line under the title. */
  from: number;
  /** Under the title too (`true`), or left out there. */
  under?: boolean;
  cell: (row: T) => ReactNode;
}

// Below this a row takes a second line for the columns that stepped out of it.
const ONE_LINE = 41;
const TWO_LINES = 52;

/**
 * A library as a list: cover, title, year and the columns there is room for. Only the rows in view exist. zon's
 * fitting table measured and laid out all of them -- 430 films took the page 20 s and more on a busy machine (Dec 2026).
 */
export function LibraryRows<T, K extends string>({ rows, columns, titleKey, titleLabel, sort, onSort, idOf, title, year, poster, current, onOpen, onIntent, onLeave, className }: {
  rows: T[];
  columns: Array<LibraryColumn<T, K>>;
  titleKey: K;
  titleLabel: string;
  sort: SortState<K> | null;
  onSort: (key: K) => void;
  idOf: (row: T) => string;
  title: (row: T) => string;
  year?: (row: T) => ReactNode;
  poster: (row: T) => string | null | undefined;
  /** The row open beside the list. */
  current?: string | null;
  onOpen: (row: T) => void;
  /** Pointer or focus on a row: what it opens can be fetched ahead. */
  onIntent?: (row: T) => void;
  onLeave?: () => void;
  className?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width) setWidth(entry.contentRect.width); });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const shown = columns.filter((column) => width >= column.from);
  const under = columns.filter((column) => width < column.from && column.under);
  const height = under.length ? TWO_LINES : ONE_LINE;
  const grid = { gridTemplateColumns: ['minmax(0, 1fr)', ...shown.map((column) => column.width)].join(' ') };
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => height, overscan: 12 });
  useEffect(() => virtual.measure(), [height, virtual]);
  // The title open on arriving is in view.
  const at = current ? rows.findIndex((row) => idOf(row) === current) : -1;
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current || at < 0) return;
    placed.current = true;
    virtual.scrollToIndex(at, { align: 'center' });
  }, [at, virtual]);

  const head = (key: K, label: string, end?: boolean) => (
    <button
      key={key}
      type='button'
      role='columnheader'
      aria-sort={sort?.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => onSort(key)}
      className={cn('flex min-w-0 cursor-pointer items-center gap-1 focus-ring hover:text-foreground', end && 'justify-end', sort?.key === key && 'text-foreground')}
    >
      <span className='truncate'>{label}</span>
      {sort?.key === key && (sort.dir === 'asc' ? <ArrowUp className='size-3 shrink-0' /> : <ArrowDown className='size-3 shrink-0' />)}
    </button>
  );

  return (
    <div ref={scroller} data-keep-scroll='rows' role='table' aria-rowcount={rows.length} className={cn('page-ground min-h-0 overflow-y-auto', className)}>
      <div role='row' style={grid} className='eyebrow sticky top-0 z-10 grid h-7 items-center gap-x-5 bg-card px-(--row-pad,1.125rem)'>
        {head(titleKey, titleLabel)}
        {shown.map((column) => head(column.key, column.label, column.end))}
      </div>
      <div role='rowgroup' className='relative' style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((item) => {
          const row = rows[item.index];
          const id = idOf(row);
          const open = id === current;
          return (
            <div
              key={id}
              role='row'
              aria-rowindex={item.index + 1}
              aria-current={open ? 'true' : undefined}
              tabIndex={0}
              onClick={() => onOpen(row)}
              onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onOpen(row); } }}
              onPointerEnter={onIntent && (() => onIntent(row))}
              onPointerLeave={onLeave}
              onFocus={onIntent && (() => onIntent(row))}
              style={{ ...grid, height, transform: `translateY(${item.start}px)` }}
              className={cn(
                'data-row absolute inset-x-0 top-0 grid cursor-pointer items-center gap-x-5 border-b border-border px-(--row-pad,1.125rem) text-[13px] outline-none hover:bg-raised focus-visible:bg-raised',
                open && 'bg-lifted shadow-[inset_3px_0_0_var(--mark)] hover:bg-lifted',
              )}
            >
              <div role='cell' className='flex min-w-0 items-center gap-3'>
                <AnimePoster url={poster(row)} title={title(row)} className='w-6 shrink-0 rounded-[4px]' />
                <div className='min-w-0 flex-1'>
                  <div className='flex items-baseline gap-2'>
                    <span className='truncate font-semibold' title={title(row)}>{title(row)}</span>
                    {year?.(row) ? <span className='shrink-0 font-mono text-[12px] text-muted-foreground'>{year(row)}</span> : null}
                  </div>
                  {under.length > 0 && <div className='flex h-[18px] items-center gap-x-2.5 overflow-hidden whitespace-nowrap font-mono text-[12px] text-muted-foreground'>{under.map((column) => <span key={column.key} className='shrink-0'>{column.cell(row)}</span>)}</div>}
                </div>
              </div>
              {shown.map((column) => (
                <div key={column.key} role='cell' className={cn('min-w-0 overflow-hidden whitespace-nowrap font-mono text-[12.5px]', column.end && 'text-right')}>{column.cell(row)}</div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, ArrowUpDown } from '@/icons';
import { cn } from '@zonsh/ui';
import { AnimePoster } from '@/components/AnimePoster';
import { stayPut } from '@/components/library/stay-put';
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
const ONE_LINE = 40;
const TWO_LINES = 52;
// The headings' line, which stays over the rows.
const HEAD = 28;

/**
 * A library as a list: cover, title, year and the columns there is room for. Only the rows in view exist. zon's
 * fitting table measured and laid out all of them -- 430 films took the page 20 s and more on a busy machine (Dec 2026).
 */
export function LibraryRows<T, K extends string>({ rows, columns, titleKey, titleLabel, sort, onSort, idOf, title, year, poster, current, onOpen, onIntent, onLeave, className }: {
  rows: T[];
  columns: Array<LibraryColumn<T, K>>;
  titleKey: K;
  titleLabel: string;
  /** null: by title. */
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
  const [measured, setWidth] = useState<number | null>(null);
  const width = measured ?? 1200;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (element.clientWidth) setWidth(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width) setWidth(entry.contentRect.width); });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const shown = columns.filter((column) => width >= column.from);
  const under = columns.filter((column) => width < column.from && column.under);
  const height = under.length ? TWO_LINES : ONE_LINE;
  const grid = { gridTemplateColumns: ['minmax(0, 1fr)', ...shown.map((column) => column.width)].join(' ') };
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => height, overscan: 12 });
  const at = current ? rows.findIndex((row) => idOf(row) === current) : -1;
  // One line or two: the title open, or just closed, stays where it was clicked.
  const last = useRef(-1);
  if (at >= 0) last.current = at;
  const laid = useRef(0);
  const top = useRef(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || measured === null) return;
    if (laid.current && laid.current !== height) {
      top.current = stayPut({ top: top.current, at: Math.min(last.current, rows.length - 1), from: { cols: 1, pitch: laid.current }, to: { cols: 1, pitch: height }, view: element.clientHeight - HEAD });
      element.scrollTop = top.current;
      // Its scroll event comes a frame later: until then it would draw the rows of the old place.
      virtual.scrollOffset = element.scrollTop;
    }
    laid.current = height;
    virtual.measure();
  }, [height, measured === null, virtual]);
  // The title open on arriving is in view, unless the list was put back where it was left.
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current || at < 0) return;
    placed.current = true;
    if (!scroller.current?.scrollTop) virtual.scrollToIndex(at, { align: 'center' });
  }, [at, virtual]);

  const by = sort ?? { key: titleKey, dir: 'asc' as const };
  const head = (key: K, label: string, end?: boolean) => {
    const active = by.key === key;
    const Arrow = !active ? ArrowUpDown : by.dir === 'asc' ? ArrowUp : ArrowDown;
    return (
    <button
      key={key}
      type='button'
      role='columnheader'
      aria-sort={active ? (by.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => onSort(key)}
      className={cn('group flex h-(--row-h) min-w-0 cursor-pointer items-center gap-1 rounded-item focus-inset hover:text-foreground', end && 'flex-row-reverse', active && 'text-foreground')}
    >
      <span className='truncate'>{label}</span>
      <Arrow aria-hidden='true' className={cn('size-3 shrink-0', !active && 'opacity-0 group-hover:opacity-50')} />
    </button>
    );
  };

  return (
    <div ref={scroller} onScroll={(event) => { if (event.currentTarget.clientWidth) top.current = event.currentTarget.scrollTop; }} data-keep-scroll='rows' role='table' aria-rowcount={rows.length} className={cn('page-ground min-h-0 overflow-y-auto', className)}>
      <div role='row' style={grid} className='eyebrow sticky top-0 z-10 grid h-(--row-h) items-center gap-x-5 bg-card px-(--row-pad,var(--table-edge)) shadow-[0_-1px_0_var(--card)]'>
        {head(titleKey, titleLabel)}
        {shown.map((column) => head(column.key, column.label, column.end))}
      </div>
      <div role='rowgroup' className='relative' style={{ height: rows.length * height }}>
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
                'data-row absolute inset-x-0 top-0 grid cursor-pointer items-center gap-x-5 px-(--row-pad,var(--table-edge)) text-13 focus-inset hover:bg-raised',
                // One shadow or the other: with both, the hairline won and the open row had no crimson.
                open ? 'bg-lifted shadow-[inset_3px_0_0_var(--mark),inset_0_-1px_0_var(--border)] hover:bg-lifted' : 'shadow-line',
              )}
            >
              <div role='cell' className='flex min-w-0 items-center gap-3'>
                <AnimePoster url={poster(row)} title={title(row)} className='w-6 shrink-0 rounded-cover' />
                <div className='min-w-0 flex-1'>
                  <div className='flex items-baseline gap-2'>
                    <span className='truncate row-name' title={title(row)}>{title(row)}</span>
                    {year?.(row) ? <span className='shrink-0 font-mono text-12 text-muted-foreground'>{year(row)}</span> : null}
                  </div>
                  {/* Whole tags or none: what has no room wraps to a line that is not shown. */}
                  {under.length > 0 && (
                    <div className="flex h-[18px] flex-wrap content-start items-center gap-x-2 gap-y-1 overflow-hidden whitespace-nowrap font-mono text-12 text-muted-foreground before:-mr-2 before:h-[18px] before:content-[''] [&_[data-tags]]:contents [&_[role=img]]:w-[74px]">
                      {under.map((column) => <span key={column.key} className='contents'>{column.cell(row)}</span>)}
                    </div>
                  )}
                </div>
              </div>
              {shown.map((column) => (
                <div key={column.key} role='cell' className={cn('min-w-0 overflow-hidden whitespace-nowrap font-mono text-13 text-foreground-soft [&>[data-tags]]:flex [&>[data-tags]]:h-[18px] [&>[data-tags]]:flex-wrap [&>[data-tags]]:content-start [&>[data-tags]]:gap-y-1', column.end && 'text-right')}>{column.cell(row)}</div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

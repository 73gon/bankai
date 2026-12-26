import { useEffect, useRef, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, CornerDownLeft, Search, X } from '@/icons';
import { Button, Skeleton, Spinner, cn } from '@zonsh/ui';

/**
 * What the Find pages share: one line to type into, right under the page row and as wide as the window, its filters
 * in a line below, and what was found directly under that.
 */
export function FindBar({ value, onChange, onSearch, onClear, busy = false, placeholder, label, inputRef, scope, children, fields = false, input, onKeyDown }: {
  value: string;
  onChange: (value: string) => void;
  /** Enter, or the button. Without it the page searches as one types. */
  onSearch?: () => void;
  onClear?: () => void;
  busy?: boolean;
  placeholder: string;
  label: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Where it searches, at the end of the line: sources, film or show. */
  scope?: ReactNode;
  /** The filters. */
  children?: ReactNode;
  /** They are fields and selects: on a phone two to a line, each half of it. */
  fields?: boolean;
  /** More for the field itself: a combobox's attributes. */
  input?: React.InputHTMLAttributes<HTMLInputElement>;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const own = useRef<HTMLInputElement | null>(null);
  // Shown again (a kept page), the field has the cursor as on the first visit. Not on a touch screen: its keyboard covers the page.
  useEffect(() => {
    if (window.matchMedia('(pointer: fine)').matches) own.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className='-mx-(--page-gutter) -mt-(--page-top) bg-card'>
      <form
        role='search'
        onSubmit={(event) => { event.preventDefault(); onSearch?.(); }}
        className='control-line flex flex-wrap items-center gap-x-3 border-b border-border px-(--page-gutter) transition-colors has-[input:focus]:border-mark'
      >
        <label className='flex min-w-0 flex-1 items-center gap-3 max-sm:basis-full'>
          {busy ? <Spinner className='size-4 shrink-0' label='Searching' /> : <Search className='size-4 shrink-0 text-muted-foreground' aria-hidden='true' />}
          <input
            {...input}
            ref={(node) => { own.current = node; if (typeof inputRef === 'function') inputRef(node); else if (inputRef) inputRef.current = node; }}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            aria-label={label}
            autoComplete='off'
            spellCheck={false}
            className='h-(--bar-h) min-w-0 flex-1 bg-transparent text-17 outline-none placeholder:text-muted-foreground'
          />
          {value && (
            <Button type='button' size='icon-sm' variant='ghost' aria-label='Clear' title='Clear' onClick={() => { onChange(''); onClear?.(); own.current?.focus(); }}><X /></Button>
          )}
          {onSearch && value.trim() && (
            <Button type='submit' size='sm' variant='secondary' disabled={busy} title='Enter'>Search <CornerDownLeft data-icon='inline-end' /></Button>
          )}
        </label>
        {scope && <div className='no-bar flex min-w-0 max-w-full items-center gap-2 overflow-x-auto max-sm:basis-full max-sm:pb-2'>{scope}</div>}
      </form>
      {/* As high with only a switch in it as with fields: what is found starts at one height on every tab. */}
      {children && <div className={cn('control-line-sm flex min-h-[41px] flex-wrap items-center gap-1.5 border-b border-border px-(--page-gutter) py-1.5', fields && 'max-sm:grid max-sm:grid-cols-2 max-sm:[&_[data-slot=native-select-wrapper]]:w-full max-sm:[&>*]:w-full')}>{children}</div>}
    </div>
  );
}

/**
 * `?q=` from the address (the palette hands a search over with it): taken once and out of the address again, so the
 * same words can be handed over a second time, and coming back to the page finds what was searched since.
 */
export function useAskedQuery(take: (query: string) => void) {
  const [params, setParams] = useSearchParams();
  const latest = useRef(take);
  latest.current = take;
  const asked = params.get('q');
  useEffect(() => {
    if (asked === null) return;
    if (asked.trim()) latest.current(asked.trim());
    setParams((old) => {
      const next = new URLSearchParams(old);
      next.delete('q');
      return next;
    }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);
}

/** Posters, as many to a row as fit. */
export function FindGrid({ children }: { children: ReactNode }) {
  return <div className='grid grid-cols-[repeat(auto-fill,minmax(max(6.5rem,29%),1fr))] gap-x-2.5 gap-y-4 pt-3 sm:grid-cols-[repeat(auto-fill,minmax(8.25rem,1fr))]'>{children}</div>;
}

/** Posters on their way, with the room of their captions, so nothing moves when they come. */
export function FindSkeleton({ count }: { count: number }) {
  return (
    <FindGrid>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className='pb-[40px]'><Skeleton shape='item' className='aspect-[2/3] h-auto rounded-cover' /></div>
      ))}
    </FindGrid>
  );
}

/** Nothing to show, in a line. */
export function Quiet({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('py-4 text-13 text-muted-foreground', className)}>{children}</p>;
}

export function FindPager({ page, pages, hasNext, onPage, disabled = false, children }: {
  /** From 0. */
  page: number;
  pages?: number | null;
  hasNext: boolean;
  onPage: (page: number) => void;
  disabled?: boolean;
  /** Beside it: how many to a page, how many there are. */
  children?: ReactNode;
}) {
  if (page === 0 && !hasNext && !children) return null;
  return (
    <footer className='flex shrink-0 items-center justify-end gap-1 pt-3 font-mono text-12 text-muted-foreground'>
      {children && <span className='mr-auto flex items-center gap-2'>{children}</span>}
      <Button size='icon-sm' variant='ghost' aria-label='Previous page' title='Previous page' disabled={page === 0 || disabled} onClick={() => onPage(page - 1)}><ChevronLeft /></Button>
      <span className='px-1'><span className='text-foreground'>{page + 1}</span>{pages ? ` of ${pages}` : ''}</span>
      <Button size='icon-sm' variant='ghost' aria-label='Next page' title='Next page' disabled={!hasNext || disabled} onClick={() => onPage(page + 1)}><ChevronRight /></Button>
    </footer>
  );
}

/** How many have a release: a dot for whether that is enough, the number. */
export function Seeds({ count, others }: { count: number; others?: number }) {
  return (
    <span className='inline-flex items-baseline justify-end gap-1.5 whitespace-nowrap font-mono' title={others == null ? `${count} seeds` : `${count} seeds, ${others} still downloading`}>
      <span aria-hidden='true' className={cn('state-dot self-center', count >= 10 ? 'bg-success' : count > 0 ? 'bg-warning' : 'bg-muted-foreground/50')} />
      {count.toLocaleString('en')}
      {others != null && <span className='w-7 text-right text-muted-foreground'>{others}</span>}
    </span>
  );
}

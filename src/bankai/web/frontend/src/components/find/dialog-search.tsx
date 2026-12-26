import type { ReactNode } from 'react';
import { Spinner, cn } from '@zonsh/ui';
import { Search } from '@/icons';
import { AnimePoster } from '@/components/AnimePoster';

/** A dialog's search line, the same wherever a title or a release is asked for: Enter searches, the spinner takes the magnifier's place, and Enter waits for it: an earlier answer coming late would replace the newer. */
export function DialogSearch({ value, onChange, onSearch, busy, label, placeholder, autoFocus, children, className }: {
  value: string;
  onChange: (value: string) => void;
  onSearch: () => void;
  busy: boolean;
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** What narrows it, at its right end. */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <form className={cn('control-line-sm flex min-w-0 shrink-0 flex-wrap items-center gap-x-2.5 border-b border-border has-[input:focus]:border-mark', className)} onSubmit={(event) => { event.preventDefault(); if (!busy) onSearch(); }}>
      {busy ? <Spinner className='size-4 shrink-0' /> : <Search className='size-4 shrink-0 text-muted-foreground' aria-hidden='true' />}
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
        placeholder={placeholder}
        autoFocus={autoFocus}
        enterKeyHint='search'
        className='h-10 min-w-40 flex-1 bg-transparent text-14 outline-none placeholder:text-muted-foreground max-sm:text-[16px]'
      />
      {children}
    </form>
  );
}

/** A title that may be the one meant: its cover, name and year, and the line that tells namesakes apart. */
export function TitleAnswer({ poster, name, year, overview, lead, end }: {
  poster: string | null | undefined;
  name: string;
  year: number | string | null | undefined;
  overview?: string | null;
  lead?: ReactNode;
  end?: ReactNode;
}) {
  return (
    <>
      {lead}
      <AnimePoster url={poster} title={name} className='w-8 shrink-0 rounded-cover' />
      <span className='min-w-0 flex-1'>
        <span className='flex items-baseline gap-2'><span className='truncate row-name' title={name}>{name}</span><span className='font-mono text-12 text-muted-foreground'>{year ?? ''}</span></span>
        {overview && <span className='block truncate text-12 text-muted-foreground'>{overview}</span>}
      </span>
      {end}
    </>
  );
}

/** Such a row's button, before it is known whether it is chosen. */
export const titleAnswer = 'flex w-full cursor-pointer items-center gap-3 px-2 py-1.5 text-left shadow-line focus-inset';

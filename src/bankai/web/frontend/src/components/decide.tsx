import { useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { Button, cn } from '@zonsh/ui';
import { api } from '@/lib/api';
import { sized } from '@/lib/title-art';
import { posterSources } from '@/lib/posters';

/*
 * What the four reviews share: one control line that stays at the top, the list, and beside it (from 80rem) what is
 * known of the row in focus with everything that can be done to it. Narrower, a row tapped opens the same as a sheet.
 */

/** The control line: what it filters first, actions at the right (`ml-auto`). */
export function DecideBar({ children }: { children: ReactNode }) {
  return (
    <div className='bleed -mt-3.5 flex shrink-0 flex-wrap items-center gap-2 bg-background py-2 xl:sticky xl:top-0 xl:z-20 xl:h-12 xl:flex-nowrap xl:py-0'>
      {children}
    </div>
  );
}

export function DecideSplit({ list, panel, open, onClose }: {
  list: ReactNode;
  panel: ReactNode;
  /** Narrow windows: whether the sheet is up. */
  open: boolean;
  onClose: () => void;
}) {
  return (
    <div data-decide='' className='-mx-(--page-gutter) grid xl:grid-cols-[minmax(0,1fr)_25rem] min-[104rem]:grid-cols-[minmax(0,1fr)_28rem]'>
      <div className='min-w-0 [--page-gutter:0px]'>{list}</div>
      {open && <button type='button' aria-label='Close' onClick={onClose} className='fixed inset-0 z-40 bg-background/70 xl:hidden' />}
      <aside
        className={cn(
          'flex-col overflow-hidden bg-card xl:sticky xl:top-12 xl:flex xl:h-[calc(100svh-5rem-var(--spacing)*12)]',
          'max-xl:fixed max-xl:inset-x-0 max-xl:bottom-0 max-xl:z-50 max-xl:max-h-[82svh] max-xl:border-t max-xl:border-field-edge max-xl:shadow-[0_-20px_60px_rgb(0_0_0/0.6)]',
          open ? 'flex' : 'max-xl:hidden',
        )}
      >
        <Button variant='ghost' size='icon-sm' aria-label='Close' onClick={onClose} className='absolute right-2 top-2 z-10 bg-background/70 xl:hidden'><X /></Button>
        {panel}
      </aside>
    </div>
  );
}

/** The panel: a picture fading into it, the name set wide, what is known, and what can be done at its foot. */
export function DecidePanel({ backdrop, poster, title, href, facts, sub, children, actions }: {
  backdrop?: string | null;
  poster?: string | null;
  title: string;
  /** Its page on TMDB or AniList. */
  href?: string | null;
  facts?: ReactNode;
  sub?: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
}) {
  // A size the host does not have for this cover: the cover as given, then none.
  const [failed, setFailed] = useState<{ url: string; times: number } | null>(null);
  const url = backdrop ?? poster ?? null;
  const times = failed && failed.url === url ? failed.times : 0;
  const picture = !url || times > 1 ? null : times === 1 ? { src: api.posterUrl(url) } : backdrop ? { src: sized(backdrop, 'w780') } : posterSources(url);
  return (
    <>
      <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain'>
        <header className={cn('relative isolate flex flex-col justify-end gap-1 px-5 pb-3', picture ? 'h-56 max-xl:h-40' : 'pt-6')}>
          {picture && (
            <>
              <img key={picture.src} {...picture} sizes='448px' alt='' onError={() => setFailed({ url: url!, times: times + 1 })} className={cn('absolute inset-0 -z-10 h-full w-full object-cover', backdrop ? 'object-[50%_20%]' : 'object-[50%_18%]')} />
              <span aria-hidden='true' className='absolute inset-0 -z-10 bg-linear-to-t from-card via-card/70 to-transparent' />
            </>
          )}
          <h2 className={cn('line-clamp-3 font-[720] leading-[1.1] text-balance', title.length > 38 ? 'text-[17px]' : 'text-[22px]')} title={title}>
            {href ? <a href={href} target='_blank' rel='noreferrer' className='hover:text-brand focus-ring'>{title}</a> : title}
          </h2>
          {facts && <div className='flex flex-wrap items-center gap-x-3 font-mono text-[13px] text-foreground-soft'>{facts}</div>}
          {sub && <div className='truncate text-[13px] text-muted-foreground'>{sub}</div>}
        </header>
        <div className='flex flex-col gap-4 px-5 pb-5 pt-1'>{children}</div>
      </div>
      <footer className='flex shrink-0 flex-wrap gap-1.5 border-t border-border px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'>{actions}</footer>
    </>
  );
}

/** An action of the panel, its key at its end. */
export function Act({ hint, children, className, ...props }: ComponentProps<typeof Button> & { hint?: string }) {
  return (
    <Button size='sm' variant='secondary' className={cn('px-2.5', className)} {...props}>
      {children}
      {hint && <kbd className='ml-1 font-mono text-[11px] opacity-55 max-xl:hidden'>{hint}</kbd>}
    </Button>
  );
}

/** The library's copy beside this release, fact by fact; a fact neither has is left out. */
export function Versus({ rows, verdict }: { rows: Array<[label: string, has: ReactNode, brings: ReactNode]>; verdict?: ReactNode }) {
  return (
    <table className='w-full table-fixed text-[13px]'>
      <thead>
        <tr className='eyebrow text-left'>
          <th className='w-20 pb-1 font-[560]' />
          <th className='pb-1 font-[560]'>Library</th>
          <th className='pb-1 font-[560]'><span className='flex items-center gap-2'>This one {verdict}</span></th>
        </tr>
      </thead>
      <tbody>
        {rows.filter(([, has, brings]) => has != null || brings != null).map(([label, has, brings]) => (
          <tr key={label} className='border-t border-border'>
            <th className='py-1 text-left font-normal text-muted-foreground'>{label}</th>
            <td className='truncate py-1 font-mono text-foreground-soft'>{has ?? '–'}</td>
            <td className='truncate py-1 font-mono font-[600]'>{brings ?? '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One release in the panel's list; the chosen one is what the actions take. */
export function ReleaseChoice({ title, url, chosen, onChoose, facts, tags, before, after }: {
  title: string;
  url?: string | null;
  chosen: boolean;
  onChoose: () => void;
  facts: ReactNode;
  tags?: ReactNode;
  /** A tick at its head, buttons at its end. */
  before?: ReactNode;
  after?: ReactNode;
}) {
  return (
    <li
      onClick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest('a, button, input')) onChoose(); }}
      className={cn('flex cursor-pointer items-start gap-2.5 border-l-2 py-1.5 pl-2.5 pr-1.5', chosen ? 'border-brand bg-raised' : 'border-transparent hover:bg-raised/60')}
    >
      {before}
      <div className='min-w-0 flex-1'>
        <button type='button' aria-pressed={chosen} onClick={onChoose} className='block w-full cursor-pointer break-words text-left font-mono text-[13px] leading-snug focus-ring [overflow-wrap:anywhere]'>{title}</button>
        <div className='mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[12px] text-muted-foreground'>{facts}{tags}</div>
      </div>
      {after}
      {url && (
        <a href={url} target='_blank' rel='noreferrer' aria-label='Its page' title='Its page' className='shrink-0 p-1 text-muted-foreground hover:text-foreground focus-ring'><ExternalLink className='size-3.5' /></a>
      )}
    </li>
  );
}

export function ReleaseList({ children, count }: { children: ReactNode; count: number }) {
  return (
    <section>
      <h3 className='pb-1 text-[13px]'>{count === 1 ? 'Release' : `${count} releases`}</h3>
      <ul className='-ml-3 flex flex-col gap-px'>{children}</ul>
    </section>
  );
}

/** Nothing left to decide, or nothing that matches. */
export function DecideEmpty({ children }: { children: ReactNode }) {
  return (
    <div className='flex min-h-[50svh] flex-col items-center justify-center gap-4'>
      <span className='font-kanji text-[72px] text-lifted' aria-hidden='true'>無</span>
      <p className='text-muted-foreground'>{children}</p>
    </div>
  );
}

/** A decide row's looks: the crimson edge of the one in focus. */
export const rowClass = 'group/row scroll-mb-4 scroll-mt-24 cursor-pointer data-[focused]:bg-raised data-[focused]:shadow-[inset_3px_0_0_var(--brand)] [&>td]:py-1';
/** Its buttons: there on the focused row and under the pointer, always on a touch screen. */
export const rowActions = 'flex items-center justify-end gap-0.5 xl:opacity-0 xl:group-hover/row:opacity-100 xl:group-data-[focused]/row:opacity-100 xl:focus-within:opacity-100';

/** One of them: a plain button, as hundreds of rows have two or three each. */
export function RowButton({ label, className, ...props }: ComponentProps<'button'> & { label: string }) {
  return (
    <button type='button' aria-label={label} className={cn('press flex size-[26px] shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-foreground-soft hover:bg-lifted hover:text-foreground focus-ring disabled:cursor-default disabled:opacity-40 max-xl:size-8 [&_svg]:size-4', className)} {...props} />
  );
}

/** A blacklisted title: its poster, and what can be done over it once pointed at or focused. */
export function BannedCard({ poster, title, note, actions, mark }: { poster: ReactNode; title: string; note?: ReactNode; actions: ReactNode; mark?: ReactNode }) {
  return (
    <div className='poster-card group/card relative min-w-0 [contain-intrinsic-size:auto_200px]'>
      <div className='relative overflow-hidden rounded-[2px]'>
        {poster}
        <div className='absolute inset-0 flex items-end justify-center gap-1 bg-background/0 pb-2 opacity-0 transition-[opacity,background-color] duration-150 group-hover/card:bg-background/60 group-hover/card:opacity-100 focus-within:bg-background/60 focus-within:opacity-100 [@media(hover:none)]:opacity-100'>
          {actions}
        </div>
        {mark && <span className='absolute left-1 top-1'>{mark}</span>}
      </div>
      <p className='mt-1 truncate text-[12.5px] font-[560] leading-tight' title={title}>{title}</p>
      {note && <p className='truncate font-mono text-[12px] text-muted-foreground'>{note}</p>}
    </div>
  );
}

export const BANNED_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(5.75rem,1fr))] gap-x-2 gap-y-3 sm:grid-cols-[repeat(auto-fill,minmax(6.75rem,1fr))]';

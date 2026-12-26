import { useLayoutEffect, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react';
import { EmptyList } from '@/components/empty-mark';
import { ExternalLink, X } from '@/icons';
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
    <div className='control-line bleed -mt-(--page-top) flex shrink-0 flex-wrap items-center gap-2 bg-card py-2 xl:sticky xl:top-0 xl:z-20 xl:h-(--bar-h) xl:flex-nowrap xl:py-0'>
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
      {open && <button type='button' aria-label='Close' onClick={onClose} className='fixed inset-0 z-40 bg-card/70 xl:hidden' />}
      <aside
        className={cn(
          'flex-col overflow-hidden bg-card xl:sticky xl:top-(--bar-h) xl:flex xl:-mb-(--page-bottom) xl:h-[calc(var(--sheet-h)-var(--bar-h))] xl:border-l xl:border-border',
          'max-xl:fixed max-xl:inset-x-0 max-xl:bottom-0 max-xl:z-50 max-xl:max-h-[82svh] max-xl:border-t max-xl:border-field-edge max-xl:shadow-[0_-20px_60px_oklch(var(--shade))]',
          open ? 'flex' : 'max-xl:hidden',
        )}
      >
        <Button variant='ghost' size='icon-sm' aria-label='Close' onClick={onClose} className='absolute right-2 top-2 z-10 bg-card/70 xl:hidden'><X /></Button>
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
  // A toast that answers an action stands above the actions, not on them: zon lifts its toasts over a drawer's foot by this.
  const foot = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    // Nothing while the sheet of a narrow window is down.
    const observer = new ResizeObserver(() => root.setProperty('--drawer-footer-h', `${foot.current?.offsetHeight ?? 0}px`));
    observer.observe(foot.current!);
    return () => { observer.disconnect(); root.removeProperty('--drawer-footer-h'); };
  }, []);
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
          <h2 className={cn('font-display line-clamp-3 leading-[1.08] text-balance', title.length > 38 ? 'text-20' : 'text-28')} title={title}>
            {href ? <a href={href} target='_blank' rel='noreferrer' className='hover:underline hover:decoration-1 hover:underline-offset-4 focus-ring'>{title}</a> : title}
          </h2>
          {facts && <div className='flex flex-wrap items-center gap-x-3 font-mono text-13 text-foreground-soft'>{facts}</div>}
          {sub && <div className='truncate text-13 text-muted-foreground'>{sub}</div>}
        </header>
        <div className='flex flex-col gap-4 px-5 pb-5 pt-1'>{children}</div>
      </div>
      <footer ref={foot} className='flex shrink-0 flex-wrap gap-1 border-t border-border px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'>{actions}</footer>
    </>
  );
}

/** The panel's rarest action, at the right end of its foot: beside the panel only its icon, as four words did not fit one line. */
export function RareAct({ label, title, hint, icon, className, ...props }: Omit<ComponentProps<typeof Button>, 'children'> & { label: string; title: string; hint?: string; icon: ReactNode }) {
  return (
    <Button size='sm' variant='ghost' aria-label={label} title={hint ? `${title} (${hint})` : title} className={cn('gap-1.5 px-2 xl:ml-auto xl:w-(--control-h-sm) xl:px-0', className)} {...props}>
      {icon}<span className='xl:hidden'>{label}</span>
    </Button>
  );
}

/** An action of the panel, its key at its end. */
export function Act({ hint, children, className, ...props }: ComponentProps<typeof Button> & { hint?: string }) {
  return (
    <Button size='sm' variant='secondary' className={cn('gap-1.5 px-2', className)} {...props}>
      {children}
      {hint && <kbd className='font-mono text-12 opacity-75 max-xl:hidden'>{hint}</kbd>}
    </Button>
  );
}

/** The library's copy beside this release, fact by fact; a fact neither has is left out. */
export function Versus({ rows, verdict }: { rows: Array<[label: string, has: ReactNode, brings: ReactNode]>; verdict?: ReactNode }) {
  return (
    <table className='w-full table-fixed text-13'>
      <thead>
        <tr className='eyebrow text-left'>
          <th className='w-20 pb-1 font-medium' />
          <th className='pb-1 font-medium'>Library</th>
          <th className='pb-1 font-medium'><span className='flex items-center gap-2'>This one {verdict}</span></th>
        </tr>
      </thead>
      <tbody>
        {rows.filter(([, has, brings]) => has != null || brings != null).map(([label, has, brings]) => (
          <tr key={label} className='border-t border-border'>
            <th className='py-1 text-left font-normal text-muted-foreground'>{label}</th>
            <td className='truncate py-1 font-mono text-foreground-soft'>{has ?? '–'}</td>
            <td className='truncate py-1 font-mono font-semibold'>{brings ?? '–'}</td>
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
      className={cn('flex cursor-pointer items-start gap-2.5 border-l-3 py-1.5 pl-[15px] pr-[14px]', chosen ? 'border-mark bg-lifted' : 'border-transparent hover:bg-raised')}
    >
      {before}
      <div className='min-w-0 flex-1'>
        <button type='button' aria-pressed={chosen} onClick={onChoose} className='block w-full cursor-pointer break-words text-left font-mono text-13 focus-ring [overflow-wrap:anywhere]'>{title}</button>
        <div className='mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-12 text-muted-foreground'>{facts}{tags}</div>
      </div>
      {after && <div className='my-[calc((18px-var(--control-h-sm))/2)] flex shrink-0'>{after}</div>}
      {url && (
        <a href={url} target='_blank' rel='noreferrer' aria-label='Its page' title='Its page' className={cn('my-[calc((18px-var(--control-h-sm))/2)] flex size-(--control-h-sm) shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-control-hover hover:text-foreground active:bg-control-pressed focus-ring', after ? '-ml-2' : '-mr-1.5')}><ExternalLink className='size-3.5' /></a>
      )}
    </li>
  );
}

export function ReleaseList({ children, count }: { children: ReactNode; count: number }) {
  return (
    <section>
      <h3 className='pb-1 text-13'>{count === 1 ? 'Release' : `${count} releases`}</h3>
      <ul className='-mx-5 flex flex-col gap-px'>{children}</ul>
    </section>
  );
}

/** Nothing left to decide, or nothing that matches. */
export function DecideEmpty({ children }: { children: ReactNode }) {
  return (
    <EmptyList>{children}</EmptyList>
  );
}

/** A row's name with its tags, and what is said beside it: that shows with 64px of room or not at all, never as a sliver of a letter. */
export function NameBeside({ children, beside, className }: { children: ReactNode; beside?: string | null; className?: string }) {
  return (
    <div className='flex h-[20px] min-w-0 flex-wrap gap-x-2 overflow-hidden'>
      <div className='flex h-full min-w-0 max-w-full items-center gap-2'>{children}</div>
      {beside && <span className={cn('max-w-max grow basis-16 truncate text-12 leading-[20px] text-muted-foreground max-md:hidden', className)} title={beside}>{beside}</span>}
    </div>
  );
}

/** A row's release: what it holds, its name (with 40px of room, or not at all) and its tags at the end: one too many for the column falls out of sight. */
export function ReleaseCell({ holds, title, tags }: { holds?: string | null; title: string; tags: ReactNode }) {
  return (
    <span className='flex min-w-0 items-center gap-2'>
      {holds && <span className='shrink-0 font-semibold text-foreground-soft'>{holds}</span>}
      <span className='flex h-[18px] min-w-0 flex-1 flex-wrap overflow-hidden'>
        <span aria-hidden='true' className='-mr-px h-full w-px' />
        <span className='min-w-0 grow basis-10 truncate text-muted-foreground' title={title}>{title}</span>
      </span>
      <span className='flex h-[18px] flex-wrap justify-end gap-1 overflow-hidden empty:hidden'>{tags}</span>
    </span>
  );
}

/** A table's column that is let go where the panel leaves the list little room (and on a phone): the panel says it too. */
export const roomyColumn = 'max-md:hidden xl:max-2xl:hidden';

/** A decide row's looks: a crimson edge of the one in focus. */
export const rowClass = 'group/row scroll-mb-4 scroll-mt-24 cursor-pointer data-[focused]:bg-lifted data-[focused]:shadow-[inset_3px_0_0_var(--mark)] [&>td]:py-1 [--touch-target:44px]';
/** Its buttons: there on the focused row and under the pointer, always on a touch screen. */
export const rowActions = 'flex items-center justify-end gap-0.5 xl:opacity-0 xl:group-hover/row:opacity-100 xl:group-data-[focused]/row:opacity-100 xl:focus-within:opacity-100';

/** One of them: a plain button, as hundreds of rows have two or three each. */
export function RowButton({ label, className, ...props }: ComponentProps<'button'> & { label: string }) {
  return (
    <button type='button' aria-label={label} className={cn('press flex size-(--control-h-sm) shrink-0 cursor-pointer items-center justify-center rounded-control text-foreground-soft hover:bg-control-hover hover:text-foreground active:bg-control-pressed focus-ring disabled:cursor-default disabled:opacity-50 [&_svg]:size-4', className)} {...props} />
  );
}

/** A blacklisted title: its poster, and what can be done over it once pointed at or focused. */
export function BannedCard({ poster, title, note, actions, mark }: { poster: ReactNode; title: string; note?: ReactNode; actions: ReactNode; mark?: ReactNode }) {
  return (
    <div className='poster-card group/card relative min-w-0 [contain-intrinsic-size:auto_224px]'>
      <div className='relative overflow-hidden rounded-cover'>
        {poster}
        <div className='absolute inset-0 flex items-end justify-center gap-1 bg-card/0 pb-2 opacity-0 transition-[opacity,background-color] duration-150 group-hover/card:bg-card/60 group-hover/card:opacity-100 focus-within:bg-card/60 focus-within:opacity-100 [@media(hover:none)]:opacity-100'>
          {actions}
        </div>
        {mark && <span className='absolute left-1 top-1'>{mark}</span>}
      </div>
      <p className='mt-1 line-clamp-2 text-13 font-medium [overflow-wrap:anywhere]' title={title}>{title}</p>
      {note && <p className='truncate font-mono text-12 text-muted-foreground'>{note}</p>}
    </div>
  );
}

export const BANNED_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(5.75rem,1fr))] gap-x-2.5 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(6.75rem,1fr))]';

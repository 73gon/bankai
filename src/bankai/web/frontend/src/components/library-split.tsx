import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { useOnChange } from '@/lib/kept';
import { X } from '@/icons';
import { adoptServerPref, localPref, saveSharedPref, serverPrefs } from '@/lib/prefs';
import { Button, cn } from '@zonsh/ui';

/**
 * The height the page's scrolling area shows from the element's top down, less what follows it (the
 * page's bottom padding, a footer): the split fills the window below the page's header, and each pane
 * scrolls on its own instead of the page scrolling both. Measured again as the window or the header changes.
 */
/** How much room the content after an element takes, inside a scrolling area: the elements that follow
 *  it at every level up to the area (their heights and margins, and the gap of a flex or grid parent),
 *  and the paddings and borders closing each parent. By their sizes, not where they sit: a footer pinned
 *  to the page's bottom (Movies & Shows' counts, under a tab panel that fills the page) moved with
 *  nothing, so the split kept whatever height it first had -- half the screen. Elements beside it, and
 *  absolutely placed or hidden ones, take no room. */
function spaceBelow(element: HTMLElement, area: HTMLElement): number {
  let space = 0;
  let node: HTMLElement = element;
  while (node !== area && node.parentElement) {
    const parent: HTMLElement = node.parentElement;
    const parentStyle = getComputedStyle(parent);
    const gap = /flex|grid/.test(parentStyle.display) ? parseFloat(parentStyle.rowGap) || 0 : 0;
    const top = node.getBoundingClientRect().top;
    for (let next = node.nextElementSibling; next; next = next.nextElementSibling) {
      const style = getComputedStyle(next);
      if (style.position === 'absolute' || style.position === 'fixed' || next.getClientRects().length === 0) continue;
      const box = next.getBoundingClientRect();
      if (box.top <= top + 1) continue;
      space += gap + box.height + parseFloat(style.marginTop || '0') + parseFloat(style.marginBottom || '0');
    }
    node = parent;
    space += parseFloat(parentStyle.paddingBottom || '0') + (node === area ? 0 : parseFloat(parentStyle.borderBottomWidth || '0'));
  }
  return space;
}

function useFillHeight(ref: RefObject<HTMLElement | null>, min: number) {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    const area = element?.closest<HTMLElement>('[data-slot=sidebar-inset]');
    if (!element || !area) return;
    const measure = () => {
      // A kept page while hidden has no box: measured again when it shows.
      if (element.getClientRects().length === 0) return;
      const box = element.getBoundingClientRect();
      const top = box.top - area.getBoundingClientRect().top + area.scrollTop;
      // What sits below it, measured itself: the area's scrollHeight is no less than its height, so
      // on a page shorter than the screen it gave back the split's own height and it never grew.
      setHeight(Math.max(min, Math.floor(area.clientHeight - top - spaceBelow(element, area))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    if (element.parentElement) observer.observe(element.parentElement);
    // What stands above and below it: a toolbar going from two lines to one changes neither the page nor the split.
    for (const beside of element.parentElement?.children ?? []) if (beside !== element) observer.observe(beside);
    return () => observer.disconnect();
  }, [ref, min]);
  return height;
}

const KEY = 'panel.width';
const LEAST = 440;
// The list never gets narrower than two posters.
const LIST = 372;
const held = (value: unknown) => (typeof value === 'number' && value >= LEAST && value < 4000 ? value : null);

/**
 * A list with the open title beside it. The list is always the same one, whether something is open or not: it keeps
 * its place while titles are opened one after another. The edge between them is dragged; how wide the title stands is
 * kept for every device and every library (`panel.width` in the UI settings).
 */
export function LibrarySplit({ list, open, of, onClose, children }: {
  list: ReactNode;
  open: boolean;
  /** Which title is open: another one starts at its top. */
  of?: string | null;
  onClose: () => void;
  /** The open title. */
  children: ReactNode;
}) {
  const [width, setWidth] = useState<number | null>(() => held(localPref(KEY)));
  const dragged = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const height = useFillHeight(box, 400);
  const panel = useRef<HTMLDivElement>(null);
  useOnChange(() => { if (panel.current) panel.current.scrollTop = 0; }, [of]);

  useEffect(() => {
    let alive = true;
    void serverPrefs().then((prefs) => {
      const saved = held(prefs[KEY]);
      if (!alive || !saved || dragged.current) return;
      setWidth(saved);
      adoptServerPref(KEY, saved);
    });
    return () => { alive = false; };
  }, []);

  // Escape closes what is open, unless something over it (a dialog, a menu, a field) wants it.
  useEffect(() => {
    if (!open) return;
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
      if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) return;
      onClose();
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [open, onClose]);

  function drag(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !box.current) return;
    const bounds = box.current.getBoundingClientRect();
    dragged.current = true;
    const next = Math.round(Math.max(LEAST, Math.min(bounds.width - LIST, bounds.right - event.clientX)));
    setWidth(next);
    saveSharedPref(KEY, next);
  }

  return (
    // Never without a height, not even before it is measured: a list that draws only the rows in view would draw all of them once.
    <div ref={box} className='-mx-(--page-gutter) flex min-h-0' style={{ height: height ?? '70dvh' }}>
      <div className='h-full min-w-0 flex-1 [--row-pad:var(--table-edge)]'>{list}</div>
      {open && (
        <>
          <div
            role='separator'
            aria-orientation='vertical'
            aria-label='Width of the open title'
            onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
            onPointerMove={drag}
            className='group relative z-10 w-px shrink-0 cursor-col-resize touch-none bg-border before:absolute before:inset-y-0 before:-left-1.5 before:w-3 hover:bg-input'
          />
          <aside className='relative h-full shrink-0' style={{ width: width ?? 'clamp(27.5rem, 46%, 56rem)', maxWidth: `calc(100% - ${LIST}px)` }}>
            <Button variant='ghost' size='icon-sm' onClick={onClose} aria-label='Close' title='Esc' className={cn('absolute right-3 top-3 z-20 bg-card/70')}><X /></Button>
            <div ref={panel} data-keep-scroll={of ? 'open:' + of : undefined} className='page-ground flex h-full flex-col gap-4 overflow-y-auto px-(--page-gutter) pb-5'>{children}</div>
          </aside>
        </>
      )}
    </div>
  );
}

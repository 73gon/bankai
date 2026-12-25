import { readKept, writeKept } from '@/lib/kept';

/**
 * Where each page was scrolled to: the page's own scrolling area, and every list or panel inside it that names itself
 * with `data-keep-scroll`. Written down as it scrolls -- read when the page is left it is too late, the area has
 * already shrunk to the next page (Dec 2026) -- and put back when the page shows again, also after a reload, when its
 * rows arrive only later: tried until the place exists, or the user scrolls themselves.
 */
const PAGE = 'page';
const GIVE_UP_MS = 20_000;
const positions = new Map<string, number>(Object.entries(readKept<Record<string, number>>('scroll') ?? {}));

let area: HTMLElement | null = null;
let page: string | null = null;
let waiting = new Map<string, number>();
let retry = 0;
let saving = 0;

const nameOf = (element: HTMLElement) => (element === area ? PAGE : element.dataset.keepScroll);

function save() {
  window.clearTimeout(saving);
  saving = window.setTimeout(() => writeKept('scroll', Object.fromEntries(positions)), 250);
}

function remember(event: Event) {
  const element = event.target;
  if (!(element instanceof HTMLElement) || !page || !element.getClientRects().length) return;
  const name = nameOf(element);
  // Until it is back where it was, a list still filling up says nothing about where the user left it.
  if (!name || waiting.has(name)) return;
  const key = `${page}|${name}`;
  // One title's panel at a time.
  if (name.startsWith('open:')) for (const other of positions.keys()) if (other !== key && other.startsWith(`${page}|open:`)) positions.delete(other);
  positions.set(key, Math.round(element.scrollTop));
  save();
}

function settle() {
  waiting = new Map();
  window.clearTimeout(retry);
}

/** Watch the scrolling area; returns how to stop. */
export function watchScrolling(element: HTMLElement): () => void {
  area = element;
  element.addEventListener('scroll', remember, { capture: true, passive: true });
  const own = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
  for (const kind of own) window.addEventListener(kind, settle, { capture: true, passive: true });
  const leave = () => writeKept('scroll', Object.fromEntries(positions));
  window.addEventListener('pagehide', leave);
  return () => {
    element.removeEventListener('scroll', remember, { capture: true });
    for (const kind of own) window.removeEventListener(kind, settle, { capture: true });
    window.removeEventListener('pagehide', leave);
    settle();
    area = null;
  };
}

/** The page now shown: its places, as soon as they can be reached. */
export function restoreScrolling(shown: string | null): void {
  settle();
  page = shown;
  if (!area) return;
  area.scrollTop = 0;
  if (!shown) return;
  for (const [key, top] of positions) if (top > 0 && key.startsWith(shown + '|')) waiting.set(key.slice(shown.length + 1), top);
  const until = performance.now() + GIVE_UP_MS;
  const attempt = () => {
    if (!area) return;
    for (const [name, top] of waiting) {
      const element = name === PAGE ? area : [...area.querySelectorAll<HTMLElement>('[data-keep-scroll]')].find((found) => found.dataset.keepScroll === name && found.getClientRects().length > 0);
      if (!element) continue;
      if (Math.abs(element.scrollTop - top) > 1) element.scrollTop = top;
      if (Math.abs(element.scrollTop - top) <= 1) waiting.delete(name);
    }
    if (waiting.size && performance.now() < until) retry = window.setTimeout(attempt, 80);
    else settle();
  };
  attempt();
}

/** Everything of the page back to its top. */
export function scrollToTop(): void {
  if (!area) return;
  for (const element of [area, ...area.querySelectorAll<HTMLElement>('[data-keep-scroll]')]) if (element.scrollTop) element.scrollTop = 0;
}

import { useEffect, useRef, useState } from 'react';

/** Handlers that never change identity, so memoised rows stay as they are; each calls the newest one. */
export function useStable<T extends object>(handlers: T): T {
  const latest = useRef(handlers);
  latest.current = handlers;
  const [stable] = useState(() => Object.fromEntries(
    Object.keys(handlers).map((name) => [name, (...args: unknown[]) => (latest.current as Record<string, (...args: unknown[]) => unknown>)[name](...args)]),
  ) as T);
  return stable;
}

/** The element of a row, by its id. */
export const rowId = (id: string) => 'decide-' + id;

/**
 * One row of a list in focus, moved with J/K or the arrows; ``keys`` says what the other keys do with it ("d",
 * "enter", " ", "arrowleft"). When the focused row leaves the list -- decided -- the one that takes its place is in
 * focus, so a list is worked down without looking for the next. Not while typing, in a dialog, or with Ctrl held.
 */
export function useRowKeys(ids: string[], keys: Record<string, (id: string) => void>, resetOn: unknown[] = []) {
  const [wanted, setFocus] = useState<string | null>(null);
  const place = useRef(0);
  const at = wanted === null ? -1 : ids.indexOf(wanted);
  const focused: string | null = at >= 0 ? wanted : ids[Math.min(place.current, ids.length - 1)] ?? null;
  useEffect(() => {
    if (focused === null) return;
    place.current = Math.max(0, ids.indexOf(focused));
    if (focused !== wanted) setFocus(focused);
  });
  // Another view starts at its top; after the effect above, which would keep the old place.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { place.current = 0; setFocus(null); }, resetOn);

  const latest = useRef({ ids, keys, focused });
  latest.current = { ids, keys, focused };
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) return;
      const now = latest.current;
      if (!now.focused) return;
      const key = event.key.toLowerCase();
      // A button or link reached with Tab keeps its own Enter and Space.
      if ((key === 'enter' || key === ' ') && target?.closest('button, a')) return;
      const step = key === 'j' || key === 'arrowdown' ? 1 : key === 'k' || key === 'arrowup' ? -1 : 0;
      if (step) {
        event.preventDefault();
        const next = now.ids[now.ids.indexOf(now.focused) + step];
        if (!next) return;
        setFocus(next);
        document.getElementById(rowId(next))?.scrollIntoView({ block: 'nearest' });
        return;
      }
      const run = now.keys[key];
      if (!run) return;
      event.preventDefault();
      run(now.focused);
    }
    // Clicked with the pointer, a button gives the keys back to the list: the next Space ticks, it does not press it again.
    function onClick(event: MouseEvent) {
      const button = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-decide] button, [data-decide] a');
      if (button && event.detail > 0 && document.activeElement === button) button.blur();
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClick);
    };
  }, []);
  return { focused, focus: setFocus };
}

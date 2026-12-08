import { useEffect, useRef, useState, type MouseEvent } from 'react';

/**
 * Rows ticked in a table, picked the way a file manager picks them: a click on a row (or its box) ticks or
 * unticks it, Ctrl/Cmd-click the same, Shift-click ticks every row between the last one clicked and this one.
 * Ctrl+A ticks every row shown, Esc unticks them all. Only rows still shown stay ticked; a new view (another
 * tab, a filter) starts with none.
 *
 * ``order``: the ids as the table shows them, top to bottom -- what a Shift range runs over.
 */
export function useRowPicks(order: string[], resetOn: unknown[]) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const orderRef = useRef(order);
  orderRef.current = order;
  // Whether Shift was down on the last press: a checkbox's change says nothing of the keys.
  const shiftDown = useRef(false);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setPicked(new Set()); anchor.current = null; }, resetOn);
  const key = order.join('\n');
  useEffect(() => {
    setPicked((current) => {
      const shown = new Set(order);
      const kept = [...current].filter((id) => shown.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      if (event.key === 'Escape') setPicked((current) => (current.size ? new Set() : current));
      else if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && orderRef.current.length) {
        event.preventDefault();
        setPicked(new Set(orderRef.current));
      }
    }
    function onPress(event: PointerEvent) {
      shiftDown.current = event.shiftKey;
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPress, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPress, true);
    };
  }, []);

  /** A row ticked or unticked; with ``range``, every row from the last one clicked to it, set as it is set. */
  function pick(id: string, on: boolean, range = false) {
    const ids = orderRef.current;
    const from = range && anchor.current !== null ? ids.indexOf(anchor.current) : -1;
    const to = ids.indexOf(id);
    setPicked((current) => {
      const next = new Set(current);
      const span = from >= 0 && to >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
      span.forEach((one) => (on ? next.add(one) : next.delete(one)));
      return next;
    });
    anchor.current = id;
  }

  /** For a row's onClick: a click on its links and buttons is theirs, anywhere else picks the row. */
  function rowClick(id: string, event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (target.closest('a, button, input, [role="checkbox"]')) return;
    if (window.getSelection()?.toString()) return; // text being selected to copy, not a pick
    pick(id, event.shiftKey ? true : !picked.has(id), event.shiftKey);
  }

  /** For a row's onMouseDown: Shift-click would select the text between the two rows. */
  function rowMouseDown(event: MouseEvent) {
    if (event.shiftKey) event.preventDefault();
  }

  /** For a row's checkbox: Shift held, the range up to it. */
  function tick(id: string, on: boolean) {
    pick(id, on, shiftDown.current);
    shiftDown.current = false; // a Space on the box next is no range
  }

  return {
    picked,
    pick,
    tick,
    rowClick,
    rowMouseDown,
    clear: () => setPicked(new Set()),
    all: (on: boolean) => setPicked(on ? new Set(orderRef.current) : new Set()),
  };
}

/** Work over many items, a few at a time: what failed, with its reason; the rest went. */
export async function inBatches<T>(items: T[], work: (item: T) => Promise<unknown>, size = 3) {
  const failed: { item: T; error: string }[] = [];
  for (let start = 0; start < items.length; start += size) {
    const chunk = items.slice(start, start + size);
    const results = await Promise.allSettled(chunk.map(work));
    results.forEach((result, index) => {
      if (result.status === 'rejected') failed.push({ item: chunk[index], error: String(result.reason?.message ?? result.reason) });
    });
  }
  return failed;
}

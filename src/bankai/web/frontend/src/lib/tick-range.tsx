import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';

/**
 * Ticks spread over many tables (each release of the German dubs batch its own), picked like the normal
 * table's rows: Shift-click sets every tick from the last one clicked to this one, across tables. Each tick
 * registers how to set it; the range runs in the order they stand on the page.
 */
type Range = {
  setters: Map<string, (on: boolean) => void>;
  anchor: { current: string | null };
  shift: { current: boolean };
  scope: { current: HTMLDivElement | null };
};

const RangeContext = createContext<Range | null>(null);

export function TickRange({ children, className = 'contents' }: { children: ReactNode; className?: string }) {
  const range = useRef<Range>({ setters: new Map(), anchor: { current: null }, shift: { current: false }, scope: { current: null } });
  useEffect(() => {
    const press = (event: PointerEvent | KeyboardEvent) => { range.current.shift.current = event.shiftKey; };
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('keydown', press, true);
    return () => {
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('keydown', press, true);
    };
  }, []);
  return (
    <RangeContext.Provider value={range.current}>
      <div ref={(node) => { range.current.scope.current = node; }} className={className}>{children}</div>
    </RangeContext.Provider>
  );
}

/** Ids of the ticks inside ``element``, top to bottom. */
function idsIn(element: Element | null): string[] {
  return element ? [...element.querySelectorAll<HTMLElement>('[data-tick-id]')].map((node) => node.dataset.tickId!) : [];
}

/**
 * A tick in the range: give its id and how to set it; the returned function is its onCheckedChange. Put
 * ``data-tick-id={id}`` on the checkbox. Outside a TickRange, it just sets the one.
 */
export function useRangeTick(id: string, set: (on: boolean) => void): (on: boolean) => void {
  const range = useContext(RangeContext);
  const latest = useRef(set);
  latest.current = set;
  useEffect(() => {
    if (!range) return;
    const setter = (on: boolean) => latest.current(on);
    range.setters.set(id, setter);
    return () => { if (range.setters.get(id) === setter) range.setters.delete(id); };
  }, [range, id]);
  return (on: boolean) => {
    if (!range) {
      set(on);
      return;
    }
    const ids = idsIn(range.scope.current);
    const from = range.shift.current && range.anchor.current ? ids.indexOf(range.anchor.current) : -1;
    const to = ids.indexOf(id);
    const span = from >= 0 && to >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
    span.forEach((one) => range.setters.get(one)?.(on));
    range.anchor.current = id;
    range.shift.current = false;
  };
}

/** Set every tick inside ``element`` (a show's block): its "all" box. */
export function useTickAll(): (element: Element | null, on: boolean) => void {
  const range = useContext(RangeContext);
  return (element, on) => { idsIn(element).forEach((one) => range?.setters.get(one)?.(on)); };
}

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * What a page was left with -- its filters, sorting, open tab, place in the list -- for as long as this browser tab
 * is open. Moving between pages keeps it anyway (shell/kept-pages.tsx); this brings it through a reload.
 */
const PREFIX = 'bankai:kept:';

export function readKept<T>(key: string): T | undefined {
  try {
    const raw = sessionStorage.getItem(PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function writeKept(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* full or refused: it is only a convenience */
  }
}

/** `useState` that survives a reload. Plain values only: no Set, no Map. */
export function useKept<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readKept<T>(key) ?? (initial instanceof Function ? initial() : initial));
  const set = useCallback((next: SetStateAction<T>) => {
    setValue((before) => {
      const after = next instanceof Function ? next(before) : next;
      writeKept(key, after);
      return after;
    });
  }, [key]);
  return [value, set];
}

/**
 * Run when `watched` really changes. A plain effect also runs each time a kept page is shown again: "a new filter
 * starts at page one" threw the page, the ticks and the row in focus away on every return (Dec 2026).
 */
export function useOnChange(run: () => void, watched: unknown[]): void {
  const before = useRef(watched);
  useEffect(() => {
    if (before.current.length === watched.length && watched.every((value, index) => Object.is(value, before.current[index]))) return;
    before.current = watched;
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, watched);
}

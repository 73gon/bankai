import { type DependencyList, type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '@/lib/toast';

/**
 * ``run`` now and every ``everyMs`` after, again whenever ``deps`` change -- the timer each page wrote out
 * for itself. While the tab is hidden it waits, and runs once on coming back: a page left open in a
 * background tab no longer asks the server every few seconds for nobody. ``enabled`` false stops it.
 */
export function useEvery(run: () => unknown, everyMs: number, deps: DependencyList = [], enabled = true): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (document.visibilityState !== 'hidden') void latest.current();
    };
    void latest.current();
    const timer = window.setInterval(tick, everyMs);
    const back = () => document.visibilityState === 'visible' && void latest.current();
    document.addEventListener('visibilitychange', back);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', back);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [everyMs, enabled, ...deps]);
}

/**
 * What ``fetch`` answers, asked now and every ``everyMs`` (see ``useEvery``); a failure shows as a toast and
 * keeps the last answer. An answer that arrives after a newer request was made is dropped. Returns the data,
 * its setter (for a change made on the page) and ``reload`` (after an action).
 */
export function usePolled<T>(
  fetch: () => Promise<T>,
  everyMs: number,
  deps: DependencyList = [],
  enabled = true,
): [T | null, Dispatch<SetStateAction<T | null>>, () => Promise<void>] {
  const [data, setData] = useState<T | null>(null);
  const latest = useRef(fetch);
  latest.current = fetch;
  const asked = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const answer = await latest.current();
      if (mine === asked.current) setData(answer);
    } catch (error: any) {
      if (mine === asked.current) toast.error(error.message);
    }
  }, []);
  useEvery(reload, everyMs, deps, enabled);
  return [data, setData, reload];
}

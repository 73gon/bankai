import { startTransition, useEffect, useState } from 'react';

/**
 * A long list shown at once in part and the rest a batch a frame after: the German dubs review rendered its
 * 165 cards in one go, 1 s before anything showed (Dec 2026). The first ``first`` items render with the page;
 * every frame or so ``step`` more join, as a transition, so clicks and typing are never held up by them.
 */
export function useProgressive<T>(items: T[], first = 16, step = 24): T[] {
  const [count, setCount] = useState(first);
  useEffect(() => {
    if (count >= items.length) return;
    const timer = window.setTimeout(() => startTransition(() => setCount((value) => value + step)), 16);
    return () => window.clearTimeout(timer);
  }, [count, items.length, step]);
  return count >= items.length ? items : items.slice(0, count);
}

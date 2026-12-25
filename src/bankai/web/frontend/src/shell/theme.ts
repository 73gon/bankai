import { useSyncExternalStore } from 'react';

const KEY = 'bankai:theme';
const listeners = new Set<() => void>();

/** Dark unless the light one was chosen; index.html sets it before the first paint the same way. */
export type Theme = 'dark' | 'light';
const now = (): Theme => (document.documentElement.classList.contains('light') ? 'light' : 'dark');

export function setTheme(theme: Theme): void {
  document.documentElement.classList.toggle('light', theme === 'light');
  document.documentElement.classList.toggle('dark', theme === 'dark');
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'light' ? '#ececee' : '#0d0e10');
  try { localStorage.setItem(KEY, theme); } catch { /* not kept */ }
  for (const listener of listeners) listener();
}

export function useTheme(): Theme {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, now);
}

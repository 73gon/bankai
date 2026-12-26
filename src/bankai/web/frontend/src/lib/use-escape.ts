import { useEffect } from 'react';

/** Escape, while ``on`` and nothing else (a dialog, a menu, a field) takes it. */
export function useEscape(on: boolean, run: () => void): void {
  useEffect(() => {
    if (!on) return;
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-over-page]')) return;
      if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
      run();
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });
}

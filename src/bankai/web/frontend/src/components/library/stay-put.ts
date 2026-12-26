/** How a list or grid is laid out: how many stand in a row, and from one row to the next in px. */
export interface Laid { cols: number; pitch: number }

/**
 * Where to scroll when a list is laid out anew (a title opens beside it, its edge is dragged): the title open, or
 * else the first one in view, stays at the height it was at. In pixels alone another part of the library slid in,
 * and the title just opened was nowhere beside its own panel (Dec 2026).
 */
export function stayPut({ top, at, from, to, view, edge = 0 }: {
  /** Scrolled so far, in the old layout. */
  top: number;
  /** The title open (or just closed); -1: none. */
  at: number;
  from: Laid;
  to: Laid;
  /** How much of the rows shows, in px. */
  view: number;
  /** Kept free of the pane's edges. */
  edge?: number;
}): number {
  const was = (index: number) => Math.floor(index / from.cols) * from.pitch - top;
  const seen = at >= 0 && was(at) > -from.pitch / 2 && was(at) < view - from.pitch / 4;
  if (!seen && top <= 0) return 0;
  const index = seen ? at : Math.ceil(top / from.pitch) * from.cols;
  const y = Math.max(edge, Math.min(was(index), view - to.pitch - edge));
  return Math.max(0, Math.round(Math.floor(index / to.cols) * to.pitch - y));
}

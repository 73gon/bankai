/** "in 42 s", "in 3 min", "now": work that is scheduled. */
export function timeUntil(ts: number | null | undefined): string {
  if (!ts) return '–';
  const diff = ts - Date.now() / 1000;
  if (diff <= 1) return 'now';
  if (diff < 60) return `${Math.round(diff)} s`;
  if (diff < 3600) return `${Math.round(diff / 60)} min`;
  return `${Math.round(diff / 3600)} h`;
}

/** "2 h 5 min": how long, in seconds. */
export function lasting(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  return `${Math.floor(seconds / 86400)} d ${Math.floor((seconds % 86400) / 3600)} h`;
}

/** "5m", "3h", "2d": how long ago, where the column says so. */
export function ago(ts: number | null | undefined): string {
  if (!ts) return '–';
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** A file's or library's size: a decimal from GiB up, a dash for none. */
export function sizeText(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes < 1) return '–';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i > 2 ? 1 : 0)} ${units[i]}`;
}

/** What a change adds or frees: "+22.7 GiB", "−191 MiB". */
export function sizeChange(bytes: number): string {
  const size = sizeText(Math.abs(bytes));
  return size === '–' ? size : (bytes < 0 ? '−' : '+') + size;
}

/** "x265" as releases write it; every other codec in capitals (HEVC, AV1). */
export function codecName(codec: string | null | undefined): string {
  return codec?.toUpperCase().replace(/^X(?=26[45])/, 'x') ?? '';
}

/** A speed, the same on every page: one decimal, none from 100 up. */
export function formatSpeed(rate: number): string {
  if (!(rate >= 1)) return '0 B/s';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  const i = Math.min(Math.floor(Math.log(rate) / Math.log(1024)), units.length - 1);
  const value = rate / 1024 ** i;
  return `${value.toFixed(i && value < 99.95 ? 1 : 0)} ${units[i]}/s`;
}

/** How far something is. 100% only once it is; `fine` gives a decimal under 10. */
export function percentText(percent: number | null | undefined, fine = false): string {
  if (percent == null) return '–';
  if (percent >= 100) return '100%';
  if (fine && percent >= 0.05 && percent < 9.95) return `${percent.toFixed(1)}%`;
  return `${Math.min(99, Math.max(0, Math.round(percent)))}%`;
}

/** "25.12.2026", whatever language the browser speaks; with `time` "25.12.2026 14:05". */
export function dateText(ts: number, time = false): string {
  const at = new Date(ts * 1000);
  const two = (value: number) => String(value).padStart(2, '0');
  const day = `${two(at.getDate())}.${two(at.getMonth() + 1)}.${at.getFullYear()}`;
  return time ? `${day} ${two(at.getHours())}:${two(at.getMinutes())}` : day;
}

export function timeAgo(ts: number | null): string {
  if (!ts) return '—';
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/** An episode's file under its show: without the show's name, which every row would begin with (and be cut within). */
export function episodeName(file: string, show: string): string {
  const name = show.replace(/\s*\(\d{4}\)$/, '');
  if (!file.toLowerCase().startsWith(name.toLowerCase())) return file;
  const rest = file.slice(name.length);
  if (/^[\p{L}\p{N}]/u.test(rest)) return file;
  const short = rest.replace(/^\s*\(\d{4}\)/, '').replace(/^[\s.–-]+/, '');
  return short.length > 5 ? short : file;
}

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
/** A language's English name from its code; the code where it has none. */
export function languageName(code: string | null): string {
  if (!code || code === 'und') return 'Unknown';
  try { return languages.of(code === 'ger' ? 'de' : code) ?? code; } catch { return code; }
}

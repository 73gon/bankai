import type { DriveLoad } from '@/lib/api';

// Above these a drive cannot keep up with a film: each read waiting long, alone or while it is busy all the time.
export const DRIVE_BUSY = 80;
export const DRIVE_SLOW_MS = 50;
export const DRIVE_WAIT_MS = 20;

/** Busy all the time and still answering at once is fine; only both together, or slow alone, holds a film up. */
export const driveSlow = (disk: DriveLoad) =>
  (disk.latency_ms ?? 0) >= DRIVE_SLOW_MS || ((disk.busy ?? 0) >= DRIVE_BUSY && (disk.latency_ms ?? 0) >= DRIVE_WAIT_MS);

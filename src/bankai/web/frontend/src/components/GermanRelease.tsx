import { StatusTag } from '@/components/status-tag';
import { cn } from '@/lib/utils';

/** What a German release is made from, by its name; `risky`: filmed in a cinema. */
export function releaseTier(value: string): { label: string; risky: boolean } | null {
  const normalized = value.toLocaleUpperCase();
  if (/\b(?:HD)?CAM(?:RIP)?\b/.test(normalized)) return { label: 'Cam', risky: true };
  if (/\b(?:HD)?TELESYNC\b|\bTS\b/.test(normalized)) return { label: 'Telesync', risky: true };
  if (/\bTELECINE\b|\bTC\b/.test(normalized)) return { label: 'Telecine', risky: true };
  if (/\bWEB[- .]?(?:DL|RIP)\b|\bWEB\b/.test(normalized)) return { label: 'Web', risky: false };
  if (/\b(?:BLU[- .]?RAY|BDRIP|BRRIP)\b/.test(normalized)) return { label: 'Blu-ray', risky: false };
  return null;
}

/** A German release's file name and what it is made from. */
export function GermanRelease({ value, className }: { value?: string | null; className?: string }) {
  if (!value) return null;
  const tier = releaseTier(value);
  return (
    <span className={cn('flex min-w-0 items-baseline gap-2', className)}>
      <span className='min-w-0 truncate font-mono text-[12.5px] text-muted-foreground' title={value}>{value}</span>
      {tier && <StatusTag variant={tier.risky ? 'destructive' : 'success'} title={tier.risky ? 'Filmed in a cinema' : undefined}>{tier.label}</StatusTag>}
    </span>
  );
}

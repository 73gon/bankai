import { ExternalLink } from 'lucide-react';
import type { HevcUpgradePlan } from '@/lib/api';
import { Checkbox } from '@zonsh/ui';

function formatSize(bytes: number) {
  if (!bytes) return '—';
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? gib.toFixed(1) + ' GB' : (bytes / 1024 ** 2).toFixed(0) + ' MB';
}

function span(first: number, last: number) {
  return first === last ? 'episode ' + first : first + '–' + last;
}

/** The approved form an upgrade request carries: each ticked release with the paths shown for it. */
export function approvedOf(plans: HevcUpgradePlan[], picked: Set<string>): Record<string, string[]> {
  return Object.fromEntries(plans.filter((plan) => picked.has(plan.info_hash)).map((plan) => [plan.info_hash, plan.replaces.map((row) => row.path)]));
}

/**
 * Each HEVC release an upgrade would download: what bankai takes it for and every file it would
 * replace, so a release taken for the wrong entry is seen before anything is downloaded (Re:Zero's
 * second season replaced its first, Nov 2026). Only the ticked releases are queued.
 */
export function HevcUpgradePlans({
  plans,
  picked,
  onPickedChange,
}: {
  plans: HevcUpgradePlan[];
  picked: Set<string>;
  onPickedChange: (next: Set<string>) => void;
}) {
  return (
    <div className='flex flex-col'>
      {plans.map((plan) => (
        <section key={plan.info_hash} className='border-b border-border py-2'>
          <label className='flex items-start gap-2.5'>
            <Checkbox
              className='mt-0.5'
              aria-label={'Upgrade with ' + plan.title}
              checked={picked.has(plan.info_hash)}
              onCheckedChange={(on) => {
                const next = new Set(picked);
                if (on) next.add(plan.info_hash);
                else next.delete(plan.info_hash);
                onPickedChange(next);
              }}
            />
            <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
              <span className='text-[13.5px] font-[600] break-words'>
                {plan.title}
                {plan.detail_url && (
                  <a href={plan.detail_url} target='_blank' rel='noreferrer' className='ml-1.5 inline-flex align-middle text-muted-foreground hover:text-foreground' aria-label='Open on Nyaa'>
                    <ExternalLink className='size-3.5' />
                  </a>
                )}
              </span>
              <span className='font-mono text-[12.5px] text-muted-foreground'>
                <span className='text-foreground' title='What the release is taken for'>{plan.entry}</span>, {span(plan.first, plan.last)}, {formatSize(plan.size_bytes)}
                {plan.keeps.length > 0 && <span className='text-transfer'>, German dub kept: {plan.keeps.join(', ')}</span>}
              </span>
            </span>
          </label>
          <ul className='mt-1 pl-[1.6rem] font-mono text-[12.5px] text-muted-foreground'>
            {plan.replaces.map((row) => (
              <li key={row.path} className='grid grid-cols-[2rem_minmax(0,1fr)_auto_4.5rem] gap-3' title={row.path}>
                <span className='text-right text-foreground-soft'>{row.episode}</span>
                <span className='truncate'>{row.name}</span>
                <span className='truncate max-sm:hidden'>{row.folder}</span>
                <span className='text-right'>{formatSize(row.size)}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

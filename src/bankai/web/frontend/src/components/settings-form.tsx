import { useState, type ReactNode } from 'react';
import { Eye, EyeOff, Save, Undo2 } from '@/icons';
import { Button, Input, InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, Skeleton, Spinner, cn } from '@zonsh/ui';

/** A group of settings: its place in the jump list, its lines, and whether something in it is edited. */
export interface SettingsPart {
  id: string;
  title: string;
  edited?: boolean;
  /** Beside the name: a button of the group's own. */
  actions?: ReactNode;
  /** Takes both columns. */
  wide?: boolean;
  children: ReactNode;
}

const anchor = (id: string) => 'settings-' + id;

/**
 * Every settings page: the groups' names at the left on a wide screen, the groups in two columns, each setting a
 * line with its name and its control; what was edited waits in a bar at the bottom until saved or dropped.
 */
export function SettingsForm({ top, parts, loading, edited, saving, error, onSave, onDiscard }: {
  /** Over the groups: the state of what they set. */
  top?: ReactNode;
  parts: SettingsPart[];
  loading: boolean;
  edited: number;
  saving: boolean;
  error?: string | null;
  onSave: () => void;
  onDiscard: () => void;
}) {
  if (loading) return <Skeleton className='h-[36rem] w-full' />;
  const line = 'mb-7 break-inside-avoid scroll-mt-4';
  const draw = (part: SettingsPart, className?: string) => (
    <section key={part.id} id={anchor(part.id)} aria-label={part.title} className={cn(line, className)}>
      <div className='flex min-h-8 items-center gap-3 border-b border-border pb-1'>
        <h2 className='text-[15px]'>{part.title}</h2>
        {part.actions && <div className='ml-auto flex items-center gap-1.5'>{part.actions}</div>}
      </div>
      {part.children}
    </section>
  );
  return (
    <div className='flex flex-col gap-5'>
      {top}
      <div className='grid items-start gap-x-10 lg:grid-cols-[9rem_minmax(0,1fr)]'>
        <nav aria-label='Settings' className='sticky top-3.5 flex flex-col max-lg:hidden'>
          {parts.map((part) => (
            <button
              key={part.id}
              type='button'
              onClick={() => document.getElementById(anchor(part.id))?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
              className='flex cursor-pointer items-center gap-2 py-1 text-left text-[13px] text-muted-foreground hover:text-foreground focus-ring'
            >
              {part.title}
              {part.edited && <span className='size-1.5 rounded-full bg-brand' aria-label='edited' />}
            </button>
          ))}
        </nav>
        <div className='min-w-0 max-w-[92rem]'>
          <div className='gap-x-14 xl:columns-2'>{parts.filter((part) => !part.wide).map((part) => draw(part))}</div>
          {parts.filter((part) => part.wide).map((part) => draw(part))}
        </div>
      </div>
      {edited > 0 && (
        <div className='sticky bottom-4 z-10 mx-auto flex flex-wrap items-center gap-2 rounded-lg bg-lifted py-1.5 pl-4 pr-1.5 shadow-[0_10px_40px_rgb(0_0_0/0.3)] transition-[opacity,translate] duration-150 ease-out starting:translate-y-2 starting:opacity-0'>
          <span className='mr-2 text-[13px] text-foreground-soft'>
            <span className='mr-1 text-[17px] font-semibold text-brand'>{edited}</span> edited
          </span>
          {error && <span className='mr-2 text-[13px] text-destructive'>{error}</span>}
          <Button size='sm' variant='ghost' onClick={onDiscard} disabled={saving}><Undo2 data-icon='inline-start' /> Discard</Button>
          <Button size='sm' onClick={onSave} disabled={saving || Boolean(error)}>{saving ? <Spinner /> : <Save data-icon='inline-start' />} Save</Button>
        </div>
      )}
    </div>
  );
}

/** One setting: its name (what it means on hover) and its control. ``tall`` puts a big control under the name on a phone. */
export function Setting({ label, unit, title, edited, tall, children }: { label: string; unit?: string; title?: string; edited?: boolean; tall?: boolean; children: ReactNode }) {
  return (
    <div className={cn('flex min-h-10 items-center justify-between gap-x-6 gap-y-1.5 border-b border-border py-1', tall && 'items-start py-2 max-sm:flex-col')}>
      <span title={title} className={cn('flex min-w-0 items-center gap-2 text-[13.5px]', tall && 'pt-1', edited && 'font-semibold')}>
        {label}
        {unit && <span className='-ml-0.5 font-mono text-[12.5px] font-normal text-muted-foreground'>{unit}</span>}
        {edited && <span className='size-1.5 rounded-full shrink-0 bg-brand' aria-label='edited' />}
      </span>
      <span className={cn('flex shrink-0 items-center justify-end gap-2', tall && 'max-sm:w-full')}>{children}</span>
    </div>
  );
}

const FIELD = 'w-72 max-sm:w-44';

export function NumberField({ label, value, min = 0, max, step, onChange }: {
  label: string;
  value: unknown;
  min?: number;
  max?: number;
  step?: number | 'any';
  /** An emptied field: ''. */
  onChange: (value: number | '') => void;
}) {
  return (
    <Input className='w-24 text-right' type='number' min={min} max={max} step={step} aria-label={label} value={String(value ?? '')} onChange={(event) => onChange(event.target.value === '' ? '' : Number(event.target.value))} />
  );
}

export function TextField({ label, value, onChange }: { label: string; value: unknown; onChange: (value: string) => void }) {
  return <Input className={cn(FIELD, 'font-mono')} autoComplete='off' spellCheck={false} aria-label={label} title={value ? String(value) : undefined} value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />;
}

/** A key or password: hidden, and shown only while the eye is on. */
export function SecretField({ label, value, isSet, onChange }: { label: string; value: unknown; isSet?: boolean; onChange: (value: string) => void }) {
  const [shown, setShown] = useState(false);
  const text = String(value ?? '');
  return (
    <InputGroup className={FIELD}>
      <InputGroupInput aria-label={label} autoComplete='off' type={shown ? 'text' : 'password'} placeholder={isSet ? 'set, type to replace' : 'not set'} value={text} onChange={(event) => onChange(event.target.value)} />
      {text !== '' && (
        <InputGroupAddon align='inline-end'>
          <InputGroupButton variant='ghost' size='icon-sm' aria-label={shown ? 'Hide' : 'Show'} onClick={() => setShown((on) => !on)}>{shown ? <EyeOff /> : <Eye />}</InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

/** One entry a line. */
export function LinesField({ label, value, onChange }: { label: string; value: unknown; onChange: (text: string) => void }) {
  const text = Array.isArray(value) ? value.join('\n') : String(value ?? '');
  return (
    <textarea
      aria-label={label + ', one a line'}
      data-slot='textarea'
      spellCheck={false}
      rows={Math.min(12, Math.max(2, text.split('\n').length))}
      value={text}
      onChange={(event) => onChange(event.target.value)}
      className='w-72 resize-y rounded-control px-2.5 py-1.5 font-mono text-[13px] outline-none material-field max-sm:w-full'
    />
  );
}

/** Facts beside each other, each under its name: a state in a line or two. */
export function Facts({ children }: { children: ReactNode }) {
  return <dl className='flex flex-wrap items-baseline gap-x-7 gap-y-1.5 text-[13px]'>{children}</dl>;
}
export function Fact({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className='flex items-baseline gap-1.5'>
      <dt className='text-muted-foreground'>{label}</dt>
      <dd className={cn('font-mono', tone)}>{children}</dd>
    </div>
  );
}

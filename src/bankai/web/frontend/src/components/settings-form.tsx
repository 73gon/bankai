import { useState, type ReactNode } from 'react';
import { FloatingBar } from '@/components/selection-bar';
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
  const line = 'mb-6 break-inside-avoid scroll-mt-4';
  const draw = (part: SettingsPart, className?: string) => (
    <section key={part.id} id={anchor(part.id)} aria-label={part.title} className={cn(line, className)}>
      <div className='flex min-h-[34px] items-center gap-3 pb-1.5 shadow-line'>
        <h2 className='font-display text-20'>{part.title}</h2>
        {part.actions && <div className='ml-auto flex items-center gap-1.5'>{part.actions}</div>}
      </div>
      {part.children}
    </section>
  );
  return (
    <div className='flex flex-col gap-5 lg:min-h-[calc(var(--sheet-h)-var(--page-top)-var(--page-bottom))]'>
      {top}
      <div className='grid flex-1 items-start gap-x-7 lg:grid-cols-[10rem_minmax(0,1fr)]'>
        <nav aria-label='Settings' className='sticky top-(--page-top) flex flex-col max-lg:hidden'>
          {parts.map((part) => (
            <button
              key={part.id}
              type='button'
              onClick={() => document.getElementById(anchor(part.id))?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
              className='flex cursor-pointer items-center gap-2 whitespace-nowrap py-1 text-left text-13 text-muted-foreground hover:text-foreground focus-ring'
            >
              {part.title}
              {part.edited && <span className='state-dot bg-brand' aria-label='edited' />}
            </button>
          ))}
        </nav>
        <div className='flex min-w-0 max-w-[92rem] flex-col self-stretch'>
          <div className='gap-x-14 xl:columns-2'>{parts.filter((part) => !part.wide).map((part) => draw(part))}</div>
          {parts.filter((part) => part.wide).map((part) => draw(part))}
          {/* Over the sheet's foot, however short the form is. */}
          {edited > 0 && (
            <FloatingBar className='mt-auto' count={edited} word='edited'>
              {error && <span className='mr-2 text-13 text-destructive max-sm:order-first max-sm:w-full'>{error}</span>}
              <Button size='sm' variant='ghost' className='max-sm:ml-auto' onClick={onDiscard} disabled={saving}><Undo2 data-icon='inline-start' /> Discard</Button>
              <Button size='sm' onClick={onSave} disabled={saving || Boolean(error)}>{saving ? <Spinner /> : <Save data-icon='inline-start' />} Save</Button>
            </FloatingBar>
          )}
        </div>
      </div>
    </div>
  );
}

/** One setting: its name (what it means on hover) and its control. ``tall`` puts a big control under the name on a phone. */
export function Setting({ label, unit, title, edited, tall, children }: { label: string; unit?: string; title?: string; edited?: boolean; tall?: boolean; children: ReactNode }) {
  return (
    <div className={cn('flex min-h-[40px] items-center justify-between gap-x-6 gap-y-1.5 py-1 max-sm:gap-x-3 shadow-line', tall && 'items-start max-sm:flex-col max-sm:py-2')}>
      <span title={title} className={cn('flex min-w-0 items-center gap-2 text-13', tall && 'sm:h-[32px]', edited && 'font-semibold')}>
        {label}
        {unit && <span className='-ml-0.5 font-mono text-12 font-normal text-muted-foreground'>{unit}</span>}
        {edited && <span className='state-dot bg-brand' aria-label='edited' />}
      </span>
      <span className={cn('flex shrink-0 items-center justify-end gap-2', tall && 'max-sm:w-full')}>{children}</span>
    </div>
  );
}

/** Every field with words in it; one with a number is w-24. */
export const FIELD = 'w-72 max-2xl:w-64 max-sm:w-[212px]';

/** What is wrong with a number typed in, or null. */
export function numberFault(label: string, value: unknown, min = 0, max?: number): string | null {
  if (value === '' || !Number.isFinite(Number(value))) return label + ': a number';
  if (max !== undefined && (Number(value) < min || Number(value) > max)) return `${label}: ${min} to ${max}`;
  return Number(value) < min ? `${label}: ${min} or more` : null;
}

export function NumberField({ label, value, min = 0, max, step, invalid, onChange }: {
  label: string;
  value: unknown;
  min?: number;
  max?: number;
  step?: number | 'any';
  /** Not to be saved like this. */
  invalid?: boolean;
  /** An emptied field: ''. */
  onChange: (value: number | '') => void;
}) {
  return (
    <Input className='w-24 text-right' type='number' min={min} max={max} step={step} aria-invalid={invalid || undefined} aria-label={label} value={String(value ?? '')} onChange={(event) => onChange(event.target.value === '' ? '' : Number(event.target.value))} />
  );
}

export function TextField({ label, value, onChange }: { label: string; value: unknown; onChange: (value: string) => void }) {
  return <Input className={cn(FIELD, 'font-mono')} autoComplete='off' spellCheck={false} aria-label={label} placeholder='not set' title={value ? String(value) : undefined} value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />;
}

/** A key or password: hidden, and shown only while the eye is on. */
export function SecretField({ label, value, isSet, onChange }: { label: string; value: unknown; isSet?: boolean; onChange: (value: string) => void }) {
  const [shown, setShown] = useState(false);
  const text = String(value ?? '');
  return (
    <InputGroup className={FIELD}>
      <InputGroupInput aria-label={label} autoComplete='off' type={shown ? 'text' : 'password'} placeholder={isSet ? 'set' : 'not set'} value={text} onChange={(event) => onChange(event.target.value)} />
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
      className='w-72 resize-y rounded-control px-3.5 py-1.5 font-mono text-13 outline-none material-field max-2xl:w-64 max-sm:w-full max-sm:text-[16px] max-sm:leading-[24px]'
    />
  );
}

/** Facts in the line they stand in (flex-wrap), going on after its button: a state in a line or two. */
export function Facts({ children }: { children: ReactNode }) {
  return <dl className='contents'>{children}</dl>;
}
export function Fact({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className='flex items-baseline gap-1.5 text-13'>
      <dt className='text-muted-foreground'>{label}</dt>
      <dd className={cn('font-mono', tone)}>{children}</dd>
    </div>
  );
}

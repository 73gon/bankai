import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue, cn } from '@zonsh/ui';

/** '' is a choice like any other ("As it runs"); zon would grey it as an empty field. */
const FIRST = '(first)';

/**
 * One of a few, in a line of controls: zon's Select (a phone opens its own picker). As wide as its longest entry, so
 * choosing moves nothing beside it. The one in use picked again is no change (Base UI reports it; the libraries' order would turn round).
 */
export function Pick<T extends string>({ label, title, value, items, onChange, className }: {
  /** What is chosen here, for a screen reader. */
  label: string;
  title?: string;
  value: T;
  items: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
  className?: string;
}) {
  const entries = items.map(([id, name]) => ({ value: id || FIRST, label: name }));
  return (
    <Select items={entries} value={value || FIRST} onValueChange={(next) => { if (next != null && next !== (value || FIRST)) onChange((next === FIRST ? '' : next) as T); }}>
      <SelectTrigger size='sm' aria-label={label} title={title} className={cn('w-fit min-w-0 shrink-0 gap-2', className)}>
        <SelectValue>
          {(chosen: string) => (
            <span className='grid text-left'>
              {entries.map(({ value: id, label: name }) => <span key={id} aria-hidden={id !== chosen} className={cn('truncate [grid-area:1/1]', id !== chosen && 'invisible')}>{name}</span>)}
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent positioner={{ align: 'start', alignOffset: -5 }}>
        <SelectGroup>{entries.map(({ value: id, label: name }) => <SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectGroup>
      </SelectContent>
    </Select>
  );
}

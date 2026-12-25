import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { Search } from 'lucide-react';
import { InputGroup, InputGroupAddon, InputGroupInput, cn } from '@zonsh/ui';

export interface Suggestion {
  /** What a pick puts into the field. */
  value: string;
  label: ReactNode;
  /** Shown faint beside it: why it matched, how much there is. */
  hint?: ReactNode;
}

/**
 * A free-text field that suggests as one types (Enter searches what is typed): a list once two letters are in --
 * arrows move through it, Enter or a click takes one, Escape closes it. zon's Combobox accepts listed values only.
 * `input` goes onto the field, `typed` is called for every letter, `list` stands in a positioned box around it.
 */
export function useSuggestions({ value, onValueChange, load, label }: {
  value: string;
  onValueChange: (value: string) => void;
  load: (query: string) => Promise<Suggestion[]>;
  label: string;
}) {
  const id = useId();
  const [items, setItems] = useState<Suggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // Only what was typed asks for suggestions: a pick or a restored search does not open the list.
  const typed = useRef(false);
  const asked = useRef(0);

  useEffect(() => {
    if (!typed.current) return;
    const query = value.trim();
    if (query.length < 2) {
      setItems([]);
      setOpen(false);
      return;
    }
    const ask = ++asked.current;
    const timer = window.setTimeout(() => {
      load(query)
        .then((found) => {
          if (ask !== asked.current) return;
          setItems(found);
          setActive(-1);
          setOpen(found.length > 0);
        })
        .catch(() => undefined);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [value, load]);

  function pick(item: Suggestion) {
    typed.current = false;
    asked.current++;
    onValueChange(item.value);
    setOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' && items.length) {
      event.preventDefault();
      setOpen(true);
      setActive((at) => (at + 1) % items.length);
    } else if (event.key === 'ArrowUp' && open) {
      event.preventDefault();
      setActive((at) => (at <= 0 ? items.length - 1 : at - 1));
    } else if (event.key === 'Enter' && open && active >= 0) {
      event.preventDefault();
      pick(items[active]);
    } else if (event.key === 'Enter') {
      setOpen(false);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    }
  }
  return {
    typed: (next: string) => { typed.current = true; onValueChange(next); },
    onKeyDown,
    input: {
      role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': open, 'aria-controls': id,
      'aria-activedescendant': open && active >= 0 ? `${id}-${active}` : undefined,
      onBlur: () => setOpen(false),
      onFocus: () => { if (items.length > 0 && typed.current) setOpen(true); },
    } as const,
    list: open ? (
        <ul
          id={id}
          role='listbox'
          aria-label={label + ': suggestions'}
          className='absolute left-0 top-full w-full max-w-xl z-30 mt-1 max-h-80 overflow-auto rounded-[4px] border border-field-edge bg-popover py-1 shadow-[0_10px_40px_rgb(0_0_0/0.55)]'
        >
          {items.map((item, index) => (
            <li
              key={item.value + index}
              id={`${id}-${index}`}
              role='option'
              aria-selected={index === active}
              data-active={index === active ? '' : undefined}
              // Before the field's blur closes the list.
              onMouseDown={(event) => {
                event.preventDefault();
                pick(item);
              }}
              onMouseEnter={() => setActive(index)}
              className='flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-[13px] data-active:bg-lifted'
            >
              <span className='min-w-0 flex-1 truncate'>{item.label}</span>
              {item.hint && <span className='max-w-[50%] shrink-0 truncate font-mono text-[12.5px] text-muted-foreground'>{item.hint}</span>}
            </li>
          ))}
        </ul>
    ) : null,
  };
}

export function SuggestField({ value, onValueChange, load, placeholder, label, inputRef, className }: {
  value: string;
  onValueChange: (value: string) => void;
  load: (query: string) => Promise<Suggestion[]>;
  placeholder?: string;
  label: string;
  inputRef?: Ref<HTMLInputElement>;
  className?: string;
}) {
  const suggest = useSuggestions({ value, onValueChange, load, label });
  return (
    <div className={cn('relative', className)}>
      <InputGroup>
        <InputGroupAddon><Search aria-hidden='true' /></InputGroupAddon>
        <InputGroupInput
          ref={inputRef}
          {...suggest.input}
          value={value}
          aria-label={label}
          autoComplete='off'
          placeholder={placeholder}
          onChange={(event) => suggest.typed(event.target.value)}
          onKeyDown={suggest.onKeyDown}
        />
      </InputGroup>
      {suggest.list}
    </div>
  );
}

import { NativeSelect, NativeSelectOption } from '@zonsh/ui';
import { CATALOG_PAGE_SIZES, type CatalogPageSize } from '@/lib/catalog';

/** How many titles a page holds. */
export function PageSize({ value, onChange }: { value: CatalogPageSize; onChange: (size: CatalogPageSize) => void }) {
  return (
    <NativeSelect size='sm' wrapperClassName='w-fit shrink-0' value={String(value)} onChange={(event) => onChange(Number(event.target.value) as CatalogPageSize)} aria-label='Titles a page' title='Titles a page'>
      {CATALOG_PAGE_SIZES.map((size) => <NativeSelectOption key={size} value={String(size)}>{size}</NativeSelectOption>)}
    </NativeSelect>
  );
}

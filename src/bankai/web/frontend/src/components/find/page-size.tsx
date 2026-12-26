import { Pick } from '@/components/pick';
import { CATALOG_PAGE_SIZES, type CatalogPageSize } from '@/lib/catalog';

/** How many titles a page holds. */
export function PageSize({ value, onChange }: { value: CatalogPageSize; onChange: (size: CatalogPageSize) => void }) {
  return (
    <Pick label='Titles a page' title='Titles a page' value={String(value)} items={CATALOG_PAGE_SIZES.map((size) => [String(size), String(size)] as const)} onChange={(size) => onChange(Number(size) as CatalogPageSize)} />
  );
}

import type { ReactNode } from 'react';
import { Empty, EmptyActions, EmptyTitle } from '@zonsh/ui';
import { Inbox } from '@/icons';

/** Over the one line an empty page has. */
export function EmptyMark() {
  return <Inbox className='size-9 text-lifted' aria-hidden='true' />;
}

/** A list with nothing in it, the same on every page: the mark, a word or two, and what can be done about it. */
export function EmptyList({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <Empty>
      <EmptyMark />
      <EmptyTitle>{children}</EmptyTitle>
      {action && <EmptyActions>{action}</EmptyActions>}
    </Empty>
  );
}

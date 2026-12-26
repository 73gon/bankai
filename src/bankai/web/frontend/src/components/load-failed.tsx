import { Button } from '@zonsh/ui';

/** Where a spinner stood whose request failed: what was answered, and asking again. */
export function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role='alert' className='flex min-h-60 flex-col items-center justify-center gap-3 text-center'>
      <p className='max-w-xl text-13 text-destructive [overflow-wrap:anywhere]'>{message}</p>
      <Button size='sm' variant='secondary' onClick={onRetry}>Try again</Button>
    </div>
  );
}

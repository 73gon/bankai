/** On a phone a review row has no columns: the release's name and its facts under its title. */
export function ReleaseLine({ title, url, facts }: { title: string; url?: string | null; facts: Array<string | null | undefined> }) {
  return (
    <div className='flex min-w-0 flex-col gap-0.5 pt-0.5 md:hidden'>
      {url ? (
        <a href={url} target='_blank' rel='noreferrer' className='truncate font-mono text-[0.68rem] text-foreground hover:underline'>{title}</a>
      ) : <span className='truncate font-mono text-[0.68rem]'>{title}</span>}
      <span className='truncate font-mono text-[0.68rem] tabular-nums text-muted-foreground'>{facts.filter(Boolean).join(' · ')}</span>
    </div>
  );
}

import { Fragment } from 'react';

/** A path that breaks after its slashes, and within a word only where one is longer than the line. */
export function PathText({ path }: { path: string }) {
  return (
    <span className='[overflow-wrap:anywhere]'>
      {path.split(/(?<=[/\\])/).map((part, index) => <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>)}
    </span>
  );
}

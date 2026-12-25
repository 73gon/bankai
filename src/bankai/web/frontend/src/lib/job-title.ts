export interface JobParts {
  name: string;
  year?: string;
  /** "S01": what of the title it is. */
  middle: string;
  release: string;
}

/** "Resident Evil (2026) · German release · Resident.Evil.2026…" as its parts. */
export function jobParts(title: string): JobParts {
  const parts = title.split(' · ');
  const release = parts.length > 1 ? parts[parts.length - 1] : '';
  const middle = parts.slice(1, -1).filter((part) => part !== 'German release').join(', ');
  const year = /\((\d{4})\)$/.exec(parts[0]);
  return { name: parts[0].replace(/ \(\d{4}\)$/, ''), year: year?.[1], middle, release };
}

/** A release's name without its punctuation: qBittorrent, the indexer and the job write it differently. */
export const plainName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');

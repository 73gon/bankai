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

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç' };
/** "Look Who&#039;s Back": some indexers put a web page's escapes into the torrent's own name. */
export const unescaped = (name: string): string =>
  !name.includes('&') ? name : name.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (whole, dec, hex, word) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[word] ?? whole);

/** A release's name without its punctuation: qBittorrent, the indexer and the job write it differently. */
export const plainName = (name: string) => unescaped(name).toLowerCase().replace(/[^a-z0-9]+/g, '');

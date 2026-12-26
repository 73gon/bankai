import { useEffect, useState, type ReactNode } from 'react';
import { useOnChange } from '@/lib/kept';
import { Play, Star } from '@/icons';
import { cn, Skeleton } from '@zonsh/ui';
import { api, type TitleArt, type TitleFacts } from '@/lib/api';
import { sized } from '@/lib/title-art';
import { AnimePoster } from '@/components/AnimePoster';

/** Its height with a backdrop; without one it is as high as what is in it. */
const PICTURE = 'min-h-[clamp(17rem,42vh,27rem)] pt-10';

/** Logos by address: true where they are white or pale grey, which the light sheet swallows (index.css inks them there). */
const paleLogos = new Map<string, boolean>();

/** Whether most of a logo's ink is near white and without a colour of its own. */
function isPale(image: HTMLImageElement): boolean {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = Math.max(1, Math.round((64 * image.naturalHeight) / (image.naturalWidth || 64)));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return false;
  try {
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let ink = 0;
    let light = 0;
    let spread = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (data[at + 3] < 128) continue;
      const [red, green, blue] = [data[at], data[at + 1], data[at + 2]];
      ink += 1;
      // sRGB's luminance, its curve taken as a square: near enough to tell white from colour.
      if ((0.2126 * red * red + 0.7152 * green * green + 0.0722 * blue * blue) / 65025 > 0.6) light += 1;
      spread += Math.max(red, green, blue) - Math.min(red, green, blue);
    }
    return ink > 0 && light / ink >= 0.7 && spread / ink < 25;
  } catch {
    return false; // A picture the browser will not let be read.
  }
}

/** The head's shape while a title loads. */
export function TitleHeadSkeleton({ cover = false }: { cover?: boolean }) {
  return (
    <div className={cn('bleed flex shrink-0 flex-col justify-end pb-4', PICTURE)} aria-busy='true' aria-label='Loading the title'>
      <div className='flex items-end gap-5'>
        {cover && <Skeleton shape='item' className='aspect-[2/3] h-auto w-32 shrink-0 rounded-cover max-sm:hidden' />}
        <div className='flex min-w-0 flex-1 flex-col gap-2.5'>
          <Skeleton shape='item' className='h-[40px] w-[20rem] max-w-full' />
          <Skeleton shape='item' className='h-[14px] w-[24rem] max-w-full' />
          <Skeleton shape='item' className='h-[14px] w-[34rem] max-w-full' />
          <Skeleton shape='item' className='h-[14px] w-[30rem] max-w-full' />
          <Skeleton shape='item' className='mt-1 h-[28px] w-[16rem] max-w-full rounded-control' />
        </div>
      </div>
    </div>
  );
}

/**
 * The head of an open title: its backdrop fading into the page, its logo (or its name, set wide), a line of facts,
 * the plot, and what can be done with it. Anything of the page's own goes in `facts` (small, inline) and `actions`.
 */
export function TitleHead({ art, title, year, sub, poster, cover = false, plot, facts, actions, children }: {
  art?: TitleArt;
  title: string;
  /** Where the library index does not know the title. */
  year?: number | null;
  /** Under the name: another title, the folder. */
  sub?: ReactNode;
  poster?: string | null;
  /** The poster beside a backdrop too (a manga: its cover says more than its banner). */
  cover?: boolean;
  /** The plot, where the library index does not know the title. */
  plot?: string | null;
  facts?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [found, setFound] = useState<TitleFacts | null>(null);
  const [logoGone, setLogoGone] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  const [, setJudged] = useState(0);
  const id = art?.id;
  useOnChange(() => { setFound(null); setWhole(false); }, [id]);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    api.titleFacts(id).then((answer) => { if (alive) setFound(answer); }, () => undefined);
    return () => { alive = false; };
  }, [id]);
  const text = found?.text?.en?.plot ? found.text.en : found?.text?.de;
  const logo = art?.logo && logoGone !== art.logo ? sized(art.logo, 'w500') : undefined;
  return (
    <header className={cn('bleed relative isolate flex shrink-0 flex-col justify-end overflow-hidden pb-4', art?.backdrop ? PICTURE : 'pt-[50px] lg:pt-5')}>
      {art?.backdrop && (
        <div className='absolute inset-y-0 right-0 -z-10 w-full lg:w-[78%]' aria-hidden='true'>
          <img key={art.backdrop} src={sized(art.backdrop, 'w1280')} alt='' decoding='async' className='h-full w-full object-cover object-[50%_28%] transition-opacity duration-300 starting:opacity-0' />
          {/* A pixel past the picture's edge, which falls between two: a line of it showed. */}
          <div className='absolute inset-y-0 -left-px right-0 bg-linear-to-r from-card via-card/55 to-card/5' />
          <div className='absolute -left-px bottom-0 right-0 h-3/4 bg-linear-to-t from-card via-card/70 to-transparent' />
        </div>
      )}
      <div className='flex items-end gap-5'>
        {(cover || !art?.backdrop) && <AnimePoster url={poster ?? art?.poster} title={title} className='w-32 shrink-0 max-sm:hidden' />}
        {/* Without a picture it all stands at the top: beside the panel's close button, or on a page of its own under "Library". */}
        <div className={cn('flex min-w-0 flex-1 flex-col gap-2.5', !art?.backdrop && 'pr-10')}>
          {logo ? (
            <h1 className='m-0'>
              <img
                src={logo}
                crossOrigin='anonymous'
                alt={title}
                data-pale={paleLogos.get(logo) || undefined}
                onLoad={(event) => {
                  if (paleLogos.has(logo)) return;
                  paleLogos.set(logo, isPale(event.currentTarget));
                  setJudged((count) => count + 1);
                }}
                onError={() => setLogoGone(art!.logo)}
                className='max-h-28 max-w-[min(24rem,80%)] object-contain object-left-bottom [filter:var(--logo-shadow)]'
              />
            </h1>
          ) : <h1 className={cn('font-display leading-[1.04]', title.length > 34 ? 'max-w-[34ch] text-[clamp(1.5rem,2.4vw,2.1rem)]' : 'max-w-[24ch] text-[clamp(1.9rem,3.4vw,3rem)]')}>{title}</h1>}
          {/* Over the picture muted ink is too weak: here it is the soft one, whoever adds a fact. */}
          <div className='flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-13 text-foreground-soft [--muted-foreground:var(--foreground-soft)]'>
            {logo && <span className='font-semibold text-foreground'>{title}</span>}
            {sub}
            {(art?.year ?? year) && <span>{art?.year ?? year}</span>}
            {found?.rating ? <span className='flex items-center gap-1'><Star className='size-3 fill-current text-warning' />{found.rating.toFixed(1)}</span> : null}
            {found?.runtime ? <span>{found.runtime} min</span> : null}
            {found?.age_rating && <span>{found.age_rating}</span>}
            {found?.genres?.length ? <span>{found.genres.filter((genre) => genre !== 'Anime').slice(0, 3).join(', ')}</span> : null}
            {found?.trailer_youtube && (
              <a href={`https://www.youtube.com/watch?v=${found.trailer_youtube}`} target='_blank' rel='noreferrer' className='hit-touch flex items-center gap-1 hover:text-foreground focus-ring'>
                <Play className='size-3' /> Trailer
              </a>
            )}
            {facts}
          </div>
          {(text?.plot || plot) && (
            <button type='button' onClick={() => setWhole((on) => !on)} className={cn('max-w-[72ch] cursor-pointer text-left text-13 text-foreground-soft focus-ring', whole ? 'whitespace-pre-line' : 'line-clamp-2')}>
              {text?.plot || plot}
            </button>
          )}
          {actions && <div className='mt-1 flex flex-wrap items-center gap-1.5'>{actions}</div>}
        </div>
      </div>
      {children}
    </header>
  );
}

# Frontend (React SPA)

How the SPA is built and the rules its pages follow. Designed anew twice on Dec 25 2026. Earlier looks, each a git tag and
a finished build with a `restore.sh`: `ui-before-redesign` (`/home/malik/bankai-ui-before-redesign/`, with a screenshot of
every page) and `ui-kanji` (`/home/malik/bankai-ui-kanji/`).

## 0. The design

Built for one person, who knows what everything is. What counts, in this order: everything is easy to find, everything
takes few steps, then the look. Licht and Licht Icons are given (the user's own typeface and icon set): no other font, no
other icon set, ever.

**Where things are** (`src/shell/places.ts`, `NAV`). The sidebar names every page, always, under what one wants of it:
Inbox (decide), Library (have), Add (get), Downloads, Upkeep, Settings -- with its count. The user turned down a bar of six
places that hid the pages behind them (`ui-kanji`): never put a page where it is not named. Pages that belong to one entry
are tabs over the page (an inbox and its blacklist, the settings). Addresses never change; Films and Shows are
`/mas/library?kind=movies|shows`. On a phone the sidebar is a sheet, and a bar at the bottom has the four main ones.

**One search** (`src/shell/search.tsx`; `/` or Ctrl+K anywhere): the library, what could be added (TMDB and AniList, asked
as typing rests; a film or show opens `TitleDialog` where one is), every page (its `also` words), and the same words handed
to the release searches by `?q=`.

**Beside, not instead** (`components/library-split.tsx`). From 64rem an open title stands beside its list, posters or rows;
the list is the same element open or closed, so it keeps its place. Esc closes, the edge is dragged (`panel.width`, kept for
every device). The inboxes work the same: list, panel (`components/decide.tsx`), keys (`lib/row-keys.ts`).

**Look** (`src/index.css`). A ground (`bg-background`) with one sheet on it, the page (`bg-card`: also a page's own ground,
`page-ground`); on it `bg-raised` (tiles, rows with a state) and `bg-lifted` (hover, chosen). Dark, or light by the switch at
the sidebar's foot (`shell/theme.ts`): use the tokens, never a fixed colour, and look at both.
- Neutral: the grounds carry no hue (tried blue, then plum: both fought the posters). The mark's crimson is where one is --
  the page in the sidebar, the tab, the row or title open, the field typed in (`mark`) -- and nothing else; never progress,
  never an error (`destructive` is oranger).
- Colour only means something: the four kinds (`text-film`, `text-show`, `text-anime`, `text-manga`, each with its icon in
  `KIND`) and the states (`success`, `warning`, `info`, `destructive`). Progress is `Fill`
  (`components/fill.tsx`), a tint of the kind's colour with a line under it. What is ticked is the ink itself (`brand`).
  Downloading is `info`, seeding `success`, everywhere.
- Type: `font-display` is Licht, light, for names and figures from 19px up (section names, titles, counts, percentages);
  Licht Sans for everything else, its figures tabular; 13-14px, 12-12.5px for facts. `font-mono` is Licht Sans too (it marks
  figures and file names); Licht Mono only in logs (`.ansi-log`).
- Icons from `@/icons` (`src/icons/index.ts`, by what they mean); `lucide-react`, which zon/ui asks for, is aliased to
  `src/icons/zon.ts`. An icon the set lacks takes the nearest it has.
- Corners: sheet 14px, tiles 12px, rows and buttons 8px, posters 4-6px. No borders around things that have a ground.

**Nothing is lost** (the user, Dec 25 2026: moving between pages must keep state and scroll). Pages stay built
(`shell/kept-pages.tsx`; Films and Shows are two, `pageKey`), and a plain link comes back to the address left, open title and
all. Three rules keep it so:
- What a page is left with goes through a reload too: `useKept(key, …)` (`lib/kept.ts`), not `useState`, for a filter, a
  sorting, a tab, a page number.
- An effect runs again each time a kept page shows. "A new filter starts at page one" is `useOnChange`, never `useEffect`: as
  an effect it threw page, ticks and focus away on every return.
- Scroll is written down as it happens (`shell/scroll-memory.ts`): read on leaving, the area has already shrunk to the next
  page. A list or panel that scrolls inside a page names itself with `data-keep-scroll`.
The entry of the page one is on goes to its top.

**Home** keeps unlike things apart: Downloading (titles only, a torrent and its job one row, matched by `plainName`, which
undoes HTML escapes in torrent names), Working (encoding, filing, the passes at work), Next up (what waits for a slot),
Schedule (the passes, at the foot).

**Words.** No page titles, no descriptions, no hints saying what a thing does. A label names; a `title` may say the rest.
Facts stand apart by space, not "·" chains. Sentence case. Times are short (`lib/time.ts`). Empty: `EmptyMark` and one line.

**Parts.** `components/section.tsx` (`Section`, `Gauge`), `components/title-head.tsx` (`TitleHead`; pictures by
`useTitleArt()` from `/api/title-art`, `web/title_art.py`), `StatusTag`, `library-page.tsx`, `library-rows.tsx`,
`queue-page.tsx` (`QueueList`/`QueueRow`), `decide.tsx`, `settings-form.tsx`, `find/find-bar.tsx`, `SelectionBar`,
`EpisodeBar`, `AnimePoster`. A page's controls are one line at its top: what it filters first, actions at the right. A page
that throws says so in its own place, the shell stays (`PageBoundary`).

**Motion.** Only a fill growing. Nothing opened from the keyboard moves.

## 6. Frontend tech stack

| Thing             | Detail                                                                               |
| ----------------- | ------------------------------------------------------------------------------------ |
| Framework         | React 19 + TypeScript                                                                |
| Build             | Vite 6                                                                               |
| CSS               | **Tailwind v4** (`@import 'tailwindcss'`) — no `tailwind.config.js`                  |
| PostCSS           | `@tailwindcss/postcss` (replaces v3's `tailwindcss: {}`)                             |
| Component library | zon/ui (`@zonsh/ui` from npm, on Base UI); `render` prop, no `asChild`               |
| Theme             | §0; zon/ui's behaviour (`@zonsh/ui`, trimmed in `src/zon.css`), every one of its tokens set in `index.css` |
| Dark mode         | Always on (`<html class="dark">`)                                                    |
| Fonts             | Licht, Licht Sans, Licht Mono (npm `licht`, imported by `main.tsx`); icons `licht-icons` (§0) |
| State             | React hooks only (no Redux/Zustand)                                                  |
| API               | `src/lib/api.ts` — typed `fetch` wrappers, all endpoints relative to window origin   |

**zon/ui.** From npm since Nov 10 2026: `@zonsh/ui` (0.7.0 since Nov 19), imported as `@zonsh/ui` (`@zonsh/ui/resizable` for the
split view's panes); the sources copied into `src/zon/` before are gone. Styles: not `@zonsh/ui/styles.css` but
`src/zon.css`, generated by `npm run zon:styles` (`scripts/zon-styles.mjs`, run it after updating the package):
the package's `styles/core.css` and React Flow's base styles (`parts/react-flow.css`: the relation graphs use
`@xyflow/react` directly; left out with the graph part in 0.6, their nodes lay unplaced, Nov 20 2026) -- none of its other parts (prose and code blocks, illustration, pdf,
editor, ai, graph, brand), whose selectors were matched against every element at every style recalculation (code
blocks alone 400,000 tries a page) -- and Tailwind pointed only at the components bankai imports, by the `@source`
lines of the package's `sources/<component>.css` (all of them scanned, button-group's `:nth-child(… of …)`
selectors were generated and matched against every element). 0.6.0 moved the parts out of `index.css` into
`core.css` + part files; the 0.5 script then trimmed nothing. Fonts: npm `licht` (also a dependency of zon/ui),
imported by `main.tsx` (`import 'licht/all.css'`), so Vite rebases its `./files/*.woff2` and copies them into the
build. Not through zon's `fonts.css`: Tailwind's `@import` inlines it without rebasing the URLs, and the fonts
404'd. The script writes `src/zon-fonts.css`, zon's `fonts.css` (the size-matched fallbacks) less its Licht
import. The patch-package patch for 0.5.0 (fit table, sidebar rule, toggle sizing) is gone: 0.6.0 has all of it.
0.6.0 renamed Card `variant='square'` to `'region'`, Table `dense` to `size='sm'`, FileDropItem `removeLabel` to
`labels={{ remove: (name) => … }}`.
React 19 is needed (`ref` as a prop). Status labels use `StatusTag` (`components/status-tag.tsx`), counts use
zon `Badge`, toasts come from `@/lib/toast` (`inBackground`: a dialog's work after it closes, a spinner toast
turning into the outcome). Run the dev server against live data with
`BANKAI_API=http://seireitei:7003 npm run dev`.

In the review tables (MasReview, AnimeGerman) the action column is sticky at the right edge, and on a phone the row's
facts go under its title (`ReleaseLine`).

**One library, three times** (Nov 2026): what the anime, Movies & Shows and manga libraries share lives in
`components/library/library-page.tsx` -- `useLibraryView(scope)` (posters or list, kept in the browser as
`bankai.<scope>.library.view`; `split`: room for the open title beside it, `useWide`), `useLibraryAddress(scope, params, {split})` (the
open title in the address, open/close/Back, for
one or several parameters: Movies & Shows' `movie` and `show`), `LibraryHeader` (search, the page's own
buttons, `ViewSwitch`, Rescan), `LibraryBody` (spinner, empty state, `PosterGrid` of `PosterCard`s, the table,
or the table beside the open title in `LibrarySplit`), `TitlePage` ("← Library" over a title opened where there is no room beside the list), `LibraryFooter` / `FooterStat`, `formatSize`. Each page brings its rows, columns, card contents and
title page. Written three times they had drifted: Movies & Shows' view switch was three icon buttons, manga's
cards another design. A new library uses these.

**One queue, twice** (Nov 2026): the anime queue and the Movies & Shows queue (`pages/Library.tsx`'s table) are
built from `components/queue/queue-page.tsx` -- `QueueHeader` (Show completed, Refresh), `QueueFilters` (title
search, status chips with counts in the order work flows, `useQueueChips`), `QueueBody`, `QueueTick` /
`useQueuePicks`, `QueueProgress`, `QueueSelectionBar` + `QueueDeleteDialog`, `QueuePager`. The anime queue's design
is the model; Movies & Shows took it over (one tick per job row -- library rows are files, deleted by their own
button; done and deleted hidden until Show completed).

**Library titles open by their address** (Oct 30 2026). The anime, Movies & Shows and manga libraries read the open title from
the address -- `/a/library?show=<key>`, `/mas/library?movie=<key>` / `?show=<key>`, `/m/library?series=<id>` -- and show it
beside the list, or under 64rem as a page of its own ("← Library"; opened from the list, Back closes it). The height of list
and title is what the scrolling area shows below their top (`useFillHeight`, `spaceBelow`), so each scrolls on its own. The anime and Movies & Shows lists are `components/library/library-rows.tsx`
(`LibraryRows`: only the rows in view exist, a column that does not fit stands under the title); zon's fitting table laid
out all 430 films at once, 20-30 s of a blocked page on a busy machine (Dec 2026). Never give such a list a parent without
a height, not even before it is measured (`library-split.tsx`): it draws every row. Episode columns are one `EpisodeBar`
(`components/episode-bar.tsx`): a show's episodes end to end, season after season (`strip`, from
`anime_library.episode_strip` / the MAS library), each stretch lit where the library has them and coloured
by encode (anime) or language (shows).

**Speed** (Oct 30 2026, measured tab by tab in the browser; most of the lag was the browser, not the
server). Pages are kept once visited (`shell/kept-pages.tsx` `KeptPages`: React `<Activity>`, each page reading the
address it was last shown at, memoised so a hidden page never renders again on someone else's click, its
scroll position kept): coming back is instant, effects (fetching, polling) rest while hidden and run again
when shown. A GET whose answer text is unchanged returns the same object (`lib/api.ts` `request`), so a
page refreshing or coming back sets state it already has and React does nothing; keep it so -- derive
lists with `useMemo`, not into state (a `filter` into state made the anime library lay out 243 rows on
every visit), and show a spinner only while there is nothing to show yet. Posters: `lib/posters.ts`
(`srcset` of AniList's small/medium/large or TMDB's widths, `sizes="auto"`, lazy, async decoding) -- a
32px thumbnail took the 460px cover, and Blacklist spent 3 s decoding covers; `poster-card` /
`offscreen-skip` cards skip rendering out of view (`content-visibility`; not on fit-table rows: a
contained row cannot be a subgrid). Slow tab endpoints are snapshots (`/api/genres`, `/api/tracks`,
`/api/encode` too now).
Scrolling areas are opaque (`page-ground`): see-through, Chrome painted the whole page again every scroll frame (20-30 fps on the
manga review), opaque they scroll on the compositor (60) -- give a new page-level scroller `page-ground`. A long list of heavy cards is virtualized (`@tanstack/react-virtual`; the manga review: 178 cards,
30,000 elements, a tick or a letter typed redrew them all in a third of a second), and search fields filter
through `useDeferredValue` (Nov 2026).

**Tailwind v4 deprecated aliases still work** (e.g. `bg-gradient-to-b`) but the
linter will suggest `bg-linear-to-b`. The build succeeds either way.

---

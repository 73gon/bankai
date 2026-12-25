# Frontend (React SPA)

How the SPA is built and the rules its pages follow. Redesigned from the ground up in Dec 2026; the UI before it is
the git tag `ui-before-redesign`, with its build and a screenshot of every page in `/home/malik/bankai-ui-before-redesign/`
(`restore.sh` there puts it back).

## 0. The design

Built for one person, who knows what everything is. Dense, readable, quick with the keyboard.

**Places** (`src/shell/places.ts`). Six, each a question, with its pages in the row under it: 今 Now (what is going on),
審 Decide (every review), 蔵 Library, 探 Find, 列 Queue, 機 Machine (upkeep and settings). Addresses never change. Keys:
`1`-`6` a place, `[` `]` the page beside, `/` or Ctrl+K the palette (`shell/palette.tsx`: any page, any library title, the
same words handed to a search by `?q=`). The machine's vitals stand in the second row on every page (`shell/vitals.tsx`).
On a phone the places are a bar at the bottom.

**Look** (`src/index.css`, `src/type.css`).
- Ground: blackened plum in steps, `bg-background` < `bg-card` < `bg-raised` < `bg-lifted` (hover, chosen). Depth is these
  steps and hairlines (`border-border`); no shadow but under what floats, no gradient but over artwork.
- Crimson `brand` means *you*: where you are, what is ticked or focused, what waits for you. Never an error
  (`destructive` is red-orange), never a plain button. A page has at most one filled button (`Button`, bone); the rest are
  `ghost` or `secondary`.
- The cut: one slant. `cut` (both ends) is the place you are in, `cut-end` the edge of anything that fills up. Nowhere else.
- Archivo in three widths: `.wide` / `h1`-`h4` for names and big numbers, the plain cut for text, `font-mono` (the narrow
  cut, tabular) for numbers, file names, facts, times. A real monospace only in logs (`.ansi-log`).
- Sizes: 13px is the working size, 12-12.5px for facts beside it, 11px for column heads only. Big numbers 30-34px `.wide`.
- Square: 2-4px radii. No pills, no card inside a card, no box around a page's main content: it runs to the window's edges
  (`bleed`, or `Table variant='plain'`).

**Words.** No page titles, no descriptions, no hints saying what a thing does, no "Point at…". A label names; a `title`
attribute may say the rest. Lines join facts with commas or gaps, not "·" chains. Sentence case. Times are short (`ago`,
`lasting`, `timeUntil` in `lib/time.ts`). Empty: one short line, with the kanji 無 / 空 where the page is empty.

**Parts.** `components/section.tsx` (`Section`: a name, a note, its actions; `Gauge`: one quantity in a line),
`components/title-head.tsx` (`TitleHead`: an open title's backdrop, logo, facts, plot, actions; pictures by
`useTitleArt()` in `lib/title-art.ts` from `/api/title-art`, `web/title_art.py`), `StatusTag` (a tinted word),
`library-page.tsx`, `library-rows.tsx`, `queue-page.tsx` (`QueueList`/`QueueRow`: running, waiting, failed, done), `decide.tsx`
(the reviews: list, panel, keys by `lib/row-keys.ts`), `settings-form.tsx`, `find/find-bar.tsx`, `SelectionBar`, `EpisodeBar`,
`AnimePoster`. A page that throws shows that in its own place, the shell stays (`PageBoundary`). A page's controls are one line at its
top: what it filters first, actions at the right, icon buttons with `aria-label` and `title` for refresh and rescan.

**Motion.** Only what tells something: a fill growing, a poster under the pointer. Nothing opened from the keyboard moves.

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
| Fonts             | Archivo (`@fontsource-variable/archivo`, faces in `src/type.css`), eight glyphs of Kaisei Tokumin for the places, Licht Mono in logs |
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
`components/library/library-page.tsx` -- `useLibraryView(scope)` (grid / table / split, kept in the browser as
`bankai.<scope>.library.view`; split only from 64rem, `useWide`), `useLibraryAddress(scope, params, {split})` (the
open title in the address, open/close/Back and the split view's remembered title -- `useRememberedOpen` -- for
one or several parameters: Movies & Shows' `movie` and `show`), `LibraryHeader` (search, the page's own
buttons, `ViewSwitch`, Rescan), `LibraryBody` (spinner, empty state, `PosterGrid` of `PosterCard`s, the table,
or the table beside the open title in `LibrarySplit`), `TitlePage` ("← Library" over a title opened outside the
split view), `LibraryFooter` / `FooterStat`, `formatSize`. Each page brings its rows, columns, card contents and
title page. Written three times they had drifted: Movies & Shows' view switch was three icon buttons, manga's
cards another design. A new library uses these.

**One queue, twice** (Nov 2026): the anime queue and the Movies & Shows queue (`pages/Library.tsx`'s table) are
built from `components/queue/queue-page.tsx` -- `QueueHeader` (Show completed, Refresh), `QueueFilters` (title
search, status chips with counts in the order work flows, `useQueueChips`), `QueueBody`, `QueueTick` /
`useQueuePicks`, `QueueProgress`, `QueueSelectionBar` + `QueueDeleteDialog`, `QueuePager`. The anime queue's design
is the model; Movies & Shows took it over (one tick per job row -- library rows are files, deleted by their own
button; done and deleted hidden until Show completed).

**Library titles open as pages, not drawers** (Oct 30 2026). The anime, Movies & Shows and manga
libraries read the open title from the address -- `/a/library?show=<key>`, `/mas/library?movie=<key>` /
`?show=<key>`, `/m/library?series=<id>` -- and show it as its own page ("← Library"; opened from the list,
Back closes it). The view toggle's **Split** (64rem and wider, an experiment) is `components/library-split.tsx`
(zon `Resizable`, `react-resizable-panels`): where its divider sits is a UI setting kept for every device
(`split.<id>`; `lib/prefs.ts` keeps it in the browser at once and PUTs it to `/api/ui/prefs/<key>` a moment
later, `web/ui_prefs.py` -> `ui_prefs.json`; `/api/ui/` writes invalidate no snapshot), and the title open in
it is opened again on coming back from another tab (`useRememberedOpen`). The split takes the height the
scrolling area shows below its top (`useFillHeight`, less what follows it, measured by its size, not where it sits: `spaceBelow` -- a footer pinned to the page's bottom, Movies & Shows' counts, moved with nothing and kept the split at its first height, half the screen (Nov 2026); the area's scrollHeight is never under its height, so on a page shorter than a tall screen it gave back the split's own height and the split stayed at its 400 px floor), so each pane scrolls on its own: the group sets
`width`/`height: 100%` inline, which beat any class on it, and the page scrolled both panes (Nov 2026). Where AGENTS.md still says
"drawer" it means that view. The anime and Movies & Shows lists are `components/library/library-rows.tsx`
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

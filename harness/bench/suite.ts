// What the bench measures. Exact benchmarks (size, layout-*) run in `check` against harness/budgets.json; timing
// benchmarks run in `trend`, where each metric says whether it gates and how big a change matters. Specs are the
// evaluator's: changing them in the same branch as app code fails `check` (gate.ts).

import {
  ALL_VIEWS,
  PWA_LANDSCAPE,
  PWA_PORTRAIT,
  SAFARI_LANDSCAPE,
  SAFARI_NARROW,
  SAFARI_PORTRAIT,
  WEB,
} from './engines/browser'
import type { View } from './engines/browser'
import { cdpPerf } from './engines/cdp'
import {
  ACCOUNT_STATE_FINDINGS,
  accountStateAudit,
} from './probes/account-state'
import { carouselAdvanceAudit } from './probes/carousel-advance'
import { controlShadeAudit } from './probes/control-shade'
import { DOCK_NAV_FINDINGS, dockNavAudit } from './probes/dock-nav'
import { sizeDragAudit } from './probes/drag-perf'
import type { DragCase } from './probes/drag-perf'
import { firstLoadAudit } from './probes/first-load'
import { firstPicturesAudit } from './probes/first-pictures'
import { homeVisit } from './probes/home'
import { homeListsAudit } from './probes/home-lists'
import { keyboardAudit } from './probes/keyboard'
import { landscapeParityAudit } from './probes/landscape-parity'
import { LAYOUT_FINDINGS, layoutAudit, layoutPages } from './probes/layout'
import type { LayoutPage, OpenedState } from './probes/layout'
import { lyricBreakAudit } from './probes/lyric-break'
import { lyricDockAudit } from './probes/lyric-dock'
import { lyricPlaceAudit } from './probes/lyric-place'
import { lyricShiftAudit } from './probes/lyric-shift'
import { lyricUndockAudit } from './probes/lyric-undock'
import { MINI_BAR_FINDINGS, miniBarAudit } from './probes/mini-bar'
import { HERO_FLIGHT, motionAudit } from './probes/motion'
import type { Morph } from './probes/motion'
import { NAV_MOTION_FINDINGS, navMotionAudit } from './probes/nav-motion'
import { OPEN_SONG_FINDINGS, openSongAudit } from './probes/open-song'
import { playerSession } from './probes/player'
import {
  PRESS_RELEASE_FINDINGS,
  pressReleaseAudit,
} from './probes/press-release'
import { ROW_SWAP_FINDINGS, rowSwapAudit } from './probes/row-swap'
import { ROW_TAP_FINDINGS, rowTapAudit } from './probes/row-tap'
import { buildSize } from './probes/size'
import { SONG_OPEN_FINDINGS, songOpenAudit } from './probes/song-open'
import {
  THEATER_MOTION_FINDINGS,
  theaterMotionAudit,
} from './probes/theater-motion'
import { UPDATE_SONG_FINDINGS, updateSongAudit } from './probes/update-song'
import type { Benchmark, BenchScope, MetricSpec } from './types'

const ms = (key: string, gate = true, floor = 30, pct = 0.1): MetricSpec => ({
  better: 'lower',
  floor,
  gate,
  key,
  pct,
  unit: 'ms',
})
const loadMs = (key: string, gate = true) => ms(key, gate, 50, 0.05)
const fps = (key: string, gate = true): MetricSpec => ({
  better: 'higher',
  floor: 3,
  gate,
  key,
  pct: 0.05,
  unit: 'fps',
})
const ratio = (key: string, gate = true): MetricSpec => ({
  better: 'lower',
  floor: 0.03,
  gate,
  key,
  pct: 0,
  unit: 'ratio',
})
const cls = (gate = true): MetricSpec => ({
  better: 'lower',
  floor: 0.01,
  gate,
  key: 'cls',
  pct: 0,
  unit: 'cls',
})
const kb = (key: string): MetricSpec => ({
  better: 'lower',
  exact: true,
  floor: 0.5,
  gate: true,
  key,
  pct: 0.01,
  unit: 'kb',
})
const count = (key: string, gate = true): MetricSpec => ({
  better: 'lower',
  exact: true,
  floor: 1,
  gate,
  key,
  pct: 0,
  unit: 'count',
})

const DESKTOP = WEB.surface
// Audited in iPhone Safari on its side too: where the layout is busiest, and where the top bar's menus are opened
const ON_ITS_SIDE = new Set(['home', 'gallery', 'player', 'search', 'privacy'])

/** The route of the player, which most probes play a song on */
const PLAYER = '/v/:videoId'

/** A check's scope (scope.ts): the routes it visits, its module in probes/, and the shell modules it measures */
const probe = (
  name: string,
  routes: string[],
  shell?: string[]
): BenchScope => ({
  probe: `harness/bench/probes/${name}.ts`,
  routes,
  ...(shell === undefined ? {} : { shell }),
})

/** The top bar: it floats over the player's stage, so audits of the stage's chrome and morphs into it observe it */
const TOP_BAR = 'src/components/shared/top-bar.tsx'
/**
 * What runs and rides a page change besides the root layout and the stylesheet (which reach every audit): the router
 * that picks and starts the transition, the bars the page slides under, and what moves focus when a page arrives
 */
const PAGE_CHANGE = [
  'src/lib/nav/app-router.tsx',
  TOP_BAR,
  'src/components/shared/tab-bar.tsx',
  'src/components/shared/route-arrival.tsx',
]
/** The tabs, which load the mini bar: it is on every tab page, in no route's own code */
const TAB_BAR = 'src/components/shared/tab-bar.tsx'

/** What swaps a new version of the app in, and what holds it back while a song is under way */
const UPDATE_PATH = [
  'src/lib/pwa.ts',
  'src/lib/nav/app-router.tsx',
  'src/lib/listening/store.tsx',
  'src/components/shared/tab-bar.tsx',
]

/**
 * Lighthouse's mobile lab: a mid-range phone on slow 4G, where load regressions show first. The service worker is
 * blocked: on a first visit it only installs after load, but its 1.9 MB precache over slow 4G kept the network busy
 * for over a minute per run without changing a single load metric.
 */
const MOBILE_LAB = [
  '--mobile',
  '--cpu',
  '4',
  '--net',
  'slow4g',
  '--settle',
  '2000',
  '--block',
  '*://localhost:*/sw.js',
]

const cdpLoad = (
  path: string,
  pick: Record<string, string>,
  flags = MOBILE_LAB
): Pick<Benchmark, 'run'> => ({
  run: async (ctx, runs) => ({
    errors: [],
    samples: await cdpPerf(ctx, { flags, path, pick, runs }),
  }),
})

const player = (videoId: string): Benchmark => ({
  id: `player-${videoId}`,
  metrics: [
    ms('iframeMs'),
    ms('readyMs', true, 100),
    ms('lyricsDataMs', true, 100),
    ms('firstLineMs', false, 200),
    ms('playingMs', true, 100),
    ms('pauseMs', true, 50, 0.2),
    ms('resumeMs', true, 50, 0.2),
    ms('seekMs', true, 100, 0.2),
    fps('playbackFps'),
    ratio('playbackDroppedRatio'),
    ms('playbackP95FrameMs', false, 4),
    { ...count('lyricLines', false), exact: false },
    { ...cls(false) },
    loadMs('lcpMs', false),
  ],
  run: playerSession(videoId),
  runs: 12,
  surface: DESKTOP,
  title: `Player session for ${videoId}: iframe, ready, lyrics, autoplay, pause, resume, seek, playback frames`,
})

const layout = (
  page: LayoutPage,
  { label, name, surface }: View,
  state?: OpenedState
): Benchmark => ({
  id: `layout-${page.name}-${name}${state ? `+${state.name}` : ''}`,
  metrics: [
    ...LAYOUT_FINDINGS.map((key) => count(key)),
    count('targets', false),
    count('pressTested', false),
  ],
  run: layoutAudit(page, surface, state),
  runs: 1,
  scope: probe('layout', [page.route]),
  surface,
  title: `Layout of ${page.name} (${page.path})${state ? ` with ${state.name} open` : ''} in ${name} (${label}): target sizes, covered targets, overflow, safe areas, painted insets, pan, zooming fields, clipped text, page and console errors`,
})

/**
 * Two Lines on the player, played: how often a line change moves what should stay (probes/lyric-shift.ts). On the
 * installed app on its side, and upright turned by Lock Landscape (the iPhone's way to its side)
 */
const lyricShift = (name: string, view: View, turned: boolean): Benchmark => ({
  id: `lyric-shift-${name}`,
  metrics: [
    count('otherLineMoves'),
    count('lowerRomajiMoves'),
    count('dockedTranslationMoves'),
    count('lineChanges', false),
  ],
  run: lyricShiftAudit(view.surface, turned),
  runs: 1,
  scope: probe('lyric-shift', [PLAYER], [TOP_BAR]),
  surface: view.surface,
  timing: true,
  title: `Two Lines on the player, translation docked, in ${name} (${view.label}${turned ? ', turned by Lock Landscape' : ''}): moves of the other line, the lower line's romaji and the docked translation on each line change`,
})

/**
 * Karaoke Style's rows and translation, by real pointer drags: never a dead end (probes/lyric-dock.ts). On desktop
 * and the installed app on its side: Karaoke Style is off upright
 */
const lyricDock = (name: string, view: View): Benchmark => ({
  id: `lyric-dock-${name}`,
  metrics: [
    count('rowsCantReachTop'),
    count('rowsBelowCantReachTop'),
    count('rowsMovedByTranslation'),
    count('rowsOntoNoDock'),
    count('savedOverlapped'),
  ],
  run: lyricDockAudit(view.surface),
  runs: 1,
  scope: probe('lyric-dock', [PLAYER], []),
  surface: view.surface,
  title: `Karaoke Style's rows and translation in ${name} (${view.label}): the rows' text reaches the top with the translation moved down and with it below them, a translation let go at the foot below the rows neither docks nor rests over them (and doesn't move them when there's room), the rows dropped onto the translation dock, a layout saved overlapped loads usable`,
})

/**
 * The lyrics' saved place, which only the listener's own move writes (probes/lyric-place.ts). On desktop and the
 * installed app on its side: Karaoke Style is off upright
 */
const lyricPlace = (name: string, view: View): Benchmark => ({
  id: `lyric-place-${name}`,
  metrics: [
    count('placeWrites'),
    count('openMoves'),
    count('placesLost'),
    count('roundTrips'),
    count('leftOver'),
    count('translationLost'),
    count('floorDetours'),
    count('dockSwings'),
  ],
  run: lyricPlaceAudit(view.surface),
  runs: 1,
  scope: probe('lyric-place', [PLAYER], []),
  surface: view.surface,
  title: `The lyrics' saved place in ${name} (${view.label}), Karaoke Style: opening a song or a shared style, a resize or a turn, full screen and the text size write none of it and give the rows back their place, the first frame draws the lyrics where they stay, Translations or Karaoke Style off and on ends on the number it began with, rows moved onto the translation don't stay over it, the translation on its own stands where a page opened at that window and size has it, the docked rows go straight to a new size's place, and with no room beside the rows the translation settles docked or not`,
})

/**
 * Karaoke Style's rows through a break in the singing (probes/lyric-break.ts): kept, unseen, so nothing is laid out anew
 * as it resumes. One view: which elements are kept doesn't depend on the engine
 */
const lyricBreak: Benchmark = {
  id: 'lyric-break-pwa-landscape',
  metrics: [count('rebuilds'), count('leftInBreak')],
  run: lyricBreakAudit(PWA_LANDSCAPE.surface),
  runs: 1,
  scope: probe('lyric-break', [PLAYER], []),
  surface: PWA_LANDSCAPE.surface,
  title: `Karaoke Style across a break in the singing in ${PWA_LANDSCAPE.label}: nothing of the lyrics is left on the stage in the break, and the song's lines aren't laid out anew as singing resumes`,
}

/**
 * Karaoke Style's docked translation dragged off the rows and back, by real pointer drags, every frame sampled
 * (probes/lyric-undock.ts): the rows never move, and the translation never overlaps them. On desktop, the installed app
 * on its side and upright turned by Lock Landscape: Karaoke Style is off upright
 */
const lyricUndock = (name: string, view: View, turned: boolean): Benchmark => ({
  id: `lyric-undock-${name}`,
  metrics: [
    count('undockRowsMoved'),
    count('undockOverlap'),
    count('undockRefused'),
    count('undockEndedInside'),
    count('redockRowsMoved'),
    count('redockFailed'),
    count('rowsMovedMaxPx', false),
    count('overlapMaxPx', false),
    // Targets made again because the player moved under a drag: the machine's, reported
    count('redos', false),
  ],
  run: lyricUndockAudit(view.surface, turned),
  runs: 1,
  scope: probe('lyric-undock', [PLAYER], []),
  surface: view.surface,
  title: `Karaoke Style's docked translation in ${name} (${view.label}${turned ? ', turned by Lock Landscape' : ''}), the block dragged to the middle, the translation pulled to the bottom, the top, just under the block and onto the rows, then dragged back: the rows' lines never move, the translation never overlaps them or the block, comes off where there is room, and docks again`,
})

/**
 * The swap between the rail's Translations and Romaji buttons, clicked, every frame sampled
 * (probes/row-swap.ts): the two rows and the two buttons trade places and nothing else moves or starts over. On
 * desktop (the row under the video), the installed app on its side (the rail's column) and upright turned by Lock
 * Landscape
 */
const rowSwap = (name: string, view: View, turned: boolean): Benchmark => ({
  id: `row-swap-${name}`,
  metrics: [
    ...ROW_SWAP_FINDINGS.map((key) => count(key)),
    count('frames', false),
    // A row hidden and shown again, made again because a stalled frame hid the fade: the machine's, reported
    count('redos', false),
  ],
  run: rowSwapAudit(view.surface, turned),
  runs: 1,
  scope: probe('row-swap', [PLAYER], []),
  surface: view.surface,
  timing: true,
  title: `The swap between the rail's Translations and Romaji buttons in ${name} (${view.label}${turned ? ', turned by Lock Landscape' : ''}), a swap, a swap back, a second press mid-move, a row hidden and shown, a press under Reduce Motion: rows and buttons out of order, the lyrics' block moved, rows or fill drawn anew, a button's part jumping, overshooting or creeping in, another button moved, travel under Reduce Motion, the control popping, focus lost`,
})

/**
 * The player's controls on a phone on its side, shown: none sits in a shade band wider than it (probes/control-shade.ts).
 * On the installed app on its side, and upright turned by Lock Landscape
 */
const controlShade = (
  name: string,
  view: View,
  turned: boolean
): Benchmark => ({
  id: `control-shade-${name}`,
  metrics: [count('shadedControls'), count('controls', false)],
  run: controlShadeAudit(view.surface, turned),
  runs: 1,
  scope: probe('control-shade', [PLAYER], [TOP_BAR]),
  surface: view.surface,
  title: `The player's controls in ${name} (${view.label}${turned ? ', turned by Lock Landscape' : ''}), shown: controls sitting in a shade band many times their size`,
})

/**
 * Real presses on the top bar (probes/press-release.ts): a tab, the account menu and a dialog button act when they
 * should, and a press taken back does nothing. The scan in every layout audit covers every control; this proves
 * activation still works and the mouse's press-drag-release menu pick
 */
const pressRelease = (view: View): Benchmark => ({
  id: `press-release-${view.name}`,
  metrics: PRESS_RELEASE_FINDINGS.map((key) => count(key)),
  run: pressReleaseAudit(view.surface),
  runs: 1,
  scope: probe('press-release', ['/privacy']),
  surface: view.surface,
  title: `Real presses on the top bar in ${view.name} (${view.label}): tabs, the account menu and a dialog button act on release, and a press taken back does nothing`,
})

/**
 * One element turning into another, driven for real and judged frame by frame (probes/motion.ts): nothing teleports,
 * nothing scales against the morph's way, attached parts stay attached, and at least `minFlights` passes are seen to
 * fly (so an audit can't pass on a morph that stopped happening). The page's own frame work gates in Chromium;
 * WebKit's headless frame timing is reported, not judged
 */
const motion = (morph: Morph, view: View, minFlights: number): Benchmark => ({
  id: `motion-${morph.name}-${view.name}`,
  metrics: [
    count('teleports'),
    count('scaleReversals'),
    count('detachments'),
    count('missingFlights'),
    count('overshoots'),
    count('slants'),
    count('settles'),
    count('unseenParts'),
    count('droppedFrames', view.surface.engine === 'chromium'),
    count('lateFrames', false),
    count('slowFrames', false),
    count('flights', false),
    // Frame gaps over the stall limit, and passes run again because one hid a jump: the machine's, reported
    count('stalledFrames', false),
    count('redos', false),
  ],
  run: motionAudit(morph, view.surface, minFlights),
  runs: 1,
  scope: probe('motion', [morph.path], [TOP_BAR]),
  surface: view.surface,
  timing: true,
  title: `${morph.name} in ${view.name} (${view.label}), each way, slow and fast: teleports, scale against the morph's way, detached parts, passes with no flight, parts never shown, frames of the morph over 34ms of main-thread work (over 25ms reported)`,
})

/**
 * Lyrics Style's size slider dragged back and forth by a real pointer, every frame timed (probes/drag-perf.ts): no
 * drag step may re-lay out the song. Karaoke Style where the view has it (not upright), and one line; an upright
 * phone's slider is on the full-screen player only
 */
const sizeDrag = (view: View, cases: DragCase[]): Benchmark => ({
  id: `drag-lyrics-size-${view.name}`,
  metrics: [
    count('slowDrags'),
    { ...ms('blockedPerMoveMs', false, 1, 0), exact: true },
    count('slowFrames', false),
    { ...ms('worstFrameMs', false, 16, 0), exact: true },
    count('redos', false),
  ],
  run: sizeDragAudit(view.surface, cases),
  runs: 1,
  scope: probe('drag-perf', [PLAYER], []),
  surface: view.surface,
  timing: true,
  title: `Lyrics Size dragged in ${view.name} (${view.label}): ${cases.map((c) => c.label).join(', ')}; frames over 50ms and main-thread time per move against the budgets in probes/drag-perf.ts`,
})
const KARAOKE_DRAG: DragCase = {
  fullscreen: false,
  label: 'Karaoke Style',
  layout: 'karaoke',
}
const ONE_LINE_DRAG: DragCase = {
  fullscreen: false,
  label: 'one line',
  layout: 'one-line',
}

/**
 * A signed-in device whose sign-in check fails or finds the session expired: nothing it holds is lost, sent to another
 * account, or drawn as a guest's, and nothing of an account that was deleted or signed out
 * stays (probes/account-state.ts)
 */
const accountState = (v: View): Benchmark => ({
  id: `account-state-${v.name}`,
  metrics: ACCOUNT_STATE_FINDINGS.map((key) => count(key)),
  run: accountStateAudit(v),
  runs: 1,
  scope: probe(
    'account-state',
    ['/', '/library', '/you'],
    [
      'src/lib/auth.ts',
      'src/lib/library/sync.tsx',
      // What clears an account's things, and the stores that hold them
      'src/lib/deleted-account.tsx',
      'src/lib/forget-account.ts',
      'src/lib/forget-tabs.ts',
      'src/lib/sign-out.ts',
      'src/lib/stored-atom.ts',
      'src/lib/library/store.ts',
      'src/lib/listening/store.tsx',
      'src/lib/offline/sync.ts',
      'src/lib/prefs/storage.ts',
      'src/components/topbar/notifications.tsx',
      'src/components/topbar/profile-button.tsx',
    ]
  ),
  surface: v.surface,
  title: `A signed-in device (${v.label}): its sign-in check fails (pages drawn signed out), its session expired (songs lost, unsent changes lost or sent to another account), or the account was deleted or signed out (what the device still holds of it)`,
})

/** Home's Recommendations row pressed while it moves (probes/row-tap.ts) */
const rowTap = (v: View): Benchmark => ({
  id: `row-tap-${v.name}`,
  metrics: ROW_TAP_FINDINGS.map((key) => count(key)),
  run: rowTapAudit(v.surface),
  runs: 1,
  scope: probe('row-tap', ['/']),
  surface: v.surface,
  title: `Home’s Recommendations row pressed while it moves (${v.label}): a tap while it steps on that opens no song, a tap that catches a flick and opens one, a drag begun mid-step that doesn’t follow the hand, a rest off the middle`,
})

/** A song opened in the installed app: when the rows under it come (probes/open-song.ts) */
const OPEN_SONG: Benchmark = {
  id: 'open-song-pwa-portrait',
  metrics: [
    ...OPEN_SONG_FINDINGS.map((key) => count(key)),
    { ...ms('firstFrameMs', false), exact: true },
    { ...ms('longestHoldMs', false), exact: true },
    { ...ms('launchPaintMs', false), exact: true },
  ],
  run: openSongAudit,
  runs: 1,
  scope: probe('open-song', ['/', PLAYER]),
  surface: PWA_PORTRAIT.surface,
  title:
    'A song opened from a card and from the mini bar (installed app): the rows under it built while the opening still draws, missing, or gone for a frame after a turn of the phone or the end of Full Screen, and the bar’s grow played again there',
}

/**
 * The first song of a session and a cold load of one: the page takes over from its placeholder without moving the
 * video or bringing the top bar back (probes/song-open.ts)
 */
const songOpen = (v: View): Benchmark => ({
  id: `song-open-${v.name}`,
  metrics: SONG_OPEN_FINDINGS.map((key) => count(key)),
  run: songOpenAudit(v),
  runs: 1,
  scope: probe('song-open', ['/', PLAYER], [TOP_BAR]),
  surface: v.surface,
  title: `A song opening (${v.label}), first from Home and by a cold load, every frame: how far the video moves as the page takes over from its placeholder, and the top bar coming or going more than once`,
})

/** A page's audits in its views: at rest, then each state it opens in that view */
const layouts = (page: LayoutPage, views: View[]): Benchmark[] =>
  views.flatMap((v) => [
    layout(page, v),
    ...(page.states ?? [])
      .filter((s) => s.views === undefined || s.views.includes(v.name))
      .map((s) => layout(page, v, s)),
  ])

const cdpFlow = (
  flow: { name: string; path: string; steps: object[] },
  flags: string[],
  pick: Record<string, string>
): Pick<Benchmark, 'run'> => ({
  run: async (ctx, runs) => ({
    errors: [],
    samples: await cdpPerf(ctx, {
      flags,
      flow: { name: flow.name, stepSettleMs: 500, steps: flow.steps },
      path: flow.path,
      pick,
      runs,
    }),
  }),
})

const HERO_BOX = '[data-bench=hero-input]'
const HERO_TYPE = {
  name: 'hero-type',
  path: '/',
  steps: [
    { action: 'waitFor', name: 'box', selector: HERO_BOX },
    { action: 'type', name: 'query', selector: HERO_BOX, text: 'yoasobi idol' },
  ],
}

export const SUITE: Benchmark[] = [
  {
    id: 'size',
    metrics: [kb('initialJsKB'), kb('cssKB'), kb('allJsKB')],
    run: buildSize,
    runs: 1,
    scope: 'always',
    surface: null,
    title: 'Bytes shipped (brotli): first-load JS and CSS, all JS',
  },
  {
    id: 'home',
    metrics: [
      loadMs('fcpMs'),
      // On this desktop run the largest paint is the first one; gating both would double-count one number
      loadMs('lcpMs', false),
      cls(),
      ms('heroInputMs'),
      ms('interactiveMs'),
      ms('carouselMs', true, 50),
      ms('chartsMs', true, 50),
      // Both chart pages arrive before the first row renders today; reported until they come apart
      ms('chartsDoneMs', false, 50),
      { ...count('chartsRows', false), exact: false },
      ms('galleryMs', true, 50),
      ms('carouselNextMs', true, 50, 0.15),
      fps('carouselNextFps', false),
      fps('galleryFps'),
      ratio('galleryDroppedRatio'),
      ratio('galleryBlankRatio'),
      ms('galleryP95FrameMs', false, 4),
      ms('galleryScrollBlockingMs', true, 30, 0.25),
    ],
    run: homeVisit,
    runs: 12,
    surface: DESKTOP,
    title:
      'Home visit (desktop, 4× CPU): paint, first input, carousel, charts, gallery, Next press, gallery scroll',
  },
  {
    id: 'home-load',
    metrics: [
      loadMs('fcpMs'),
      loadMs('lcpMs'),
      cls(),
      ms('tbtMs', true, 30, 0.15),
      loadMs('ttiMs', false),
      ms('scriptMs', false),
      { ...kb('transferKB'), exact: false, gate: false },
    ],
    ...cdpLoad('/', {
      cls: 'load.cls',
      fcpMs: 'load.fcpMs',
      lcpMs: 'load.lcpMs',
      scriptMs: 'load.scriptMs',
      tbtMs: 'load.tbtMs',
      transferKB: 'load.transferKB',
      ttiMs: 'load.ttiMs',
    }),
    runs: 12,
    surface: null,
    title:
      'Home page load, mobile lab (cdp-perf: 4× CPU, slow 4G, 412px phone)',
  },
  player('6rG_irmOQsM'),
  // Every route in src/app.tsx in all views, so a new page is audited without anyone adding it; iPhone Safari
  // too (its own top bar, no tab bar), on its side on a few
  ...layoutPages().flatMap((page) =>
    layouts(page, [
      ...ALL_VIEWS,
      SAFARI_PORTRAIT,
      ...(ON_ITS_SIDE.has(page.name) ? [SAFARI_LANDSCAPE] : []),
      SAFARI_NARROW,
    ])
  ),
  // A browser's top bar: the installed app's tabs take the place of these controls
  ...[WEB, SAFARI_PORTRAIT].map(pressRelease),
  ...[WEB, PWA_PORTRAIT].map(accountState),
  ...[WEB, PWA_PORTRAIT].map(rowTap),
  OPEN_SONG,
  ...[...ALL_VIEWS, SAFARI_PORTRAIT].map(songOpen),
  // Home's search flies into the top bar in a browser: on desktop every pass, both ways at both speeds; in iPhone
  // Safari (both ways up) at least the flights home, since a bar that has slid away by the time the field leaves
  // takes it in unseen. The installed app's top bar has no search on Home (measured: no flight in pwa-portrait or
  // pwa-landscape)
  motion(HERO_FLIGHT, WEB, 4),
  motion(HERO_FLIGHT, SAFARI_PORTRAIT, 2),
  motion(HERO_FLIGHT, SAFARI_LANDSCAPE, 2),
  lyricShift('pwa-landscape', PWA_LANDSCAPE, false),
  lyricDock('web', WEB),
  lyricDock('pwa-landscape', PWA_LANDSCAPE),
  lyricPlace('web', WEB),
  lyricPlace('pwa-landscape', PWA_LANDSCAPE),
  lyricBreak,
  lyricUndock('web', WEB, false),
  lyricUndock('pwa-landscape', PWA_LANDSCAPE, false),
  lyricUndock('pwa-turned', PWA_PORTRAIT, true),
  controlShade('pwa-landscape', PWA_LANDSCAPE, false),
  controlShade('pwa-turned', PWA_PORTRAIT, true),
  lyricShift('pwa-turned', PWA_PORTRAIT, true),
  rowSwap('web', WEB, false),
  rowSwap('pwa-landscape', PWA_LANDSCAPE, false),
  rowSwap('pwa-turned', PWA_PORTRAIT, true),
  sizeDrag(WEB, [KARAOKE_DRAG, ONE_LINE_DRAG]),
  sizeDrag(PWA_LANDSCAPE, [KARAOKE_DRAG, ONE_LINE_DRAG]),
  sizeDrag(PWA_PORTRAIT, [
    { fullscreen: true, label: 'one line, full screen', layout: 'one-line' },
  ]),
  {
    // Theater Mode on the wide watch page, both ways, frame by frame: nothing jumps, appears from nowhere or vanishes
    // while visible, sizes move one way, the video stays on the stage, the YouTube iframe is never rebuilt
    // (probes/theater-motion.ts)
    id: 'theater-motion',
    metrics: [
      ...THEATER_MOTION_FINDINGS.map((key) => count(key)),
      count('droppedFrames', false),
      count('frames', false),
      count('stalledFrames', false),
      count('redos', false),
      // From the press's release to the first frame that changes, and to the last: reported, the timing is a
      // headless browser's
      ...['enterStartMs', 'enterDoneMs', 'exitStartMs', 'exitDoneMs'].map(
        (key): MetricSpec => ({ ...ms(key, false, 16, 0), exact: true })
      ),
    ],
    run: theaterMotionAudit,
    runs: 1,
    scope: probe('theater-motion', [PLAYER], [TOP_BAR]),
    surface: WEB.surface,
    timing: true,
    title:
      'Theater Mode in and out on the wide watch page (1440×900), every frame: teleports, size reversals, the video or the bar off the stage, the YouTube iframe reloaded; dropped frames reported',
  },
  {
    // Page changes in the installed app, frame by frame: You → About slides in (push), Back slides it off (pop), a
    // tab cross-fades. Judged on the snapshots' computed styles, against the curve (probes/nav-motion.ts)
    id: 'nav-motion',
    metrics: [
      ...NAV_MOTION_FINDINGS.map((key) => count(key)),
      // On the animations' clock, from the first drawn frame: reported beside the rule that judges them
      ...['pushMs', 'popMs', 'fadeMs', 'fadeHeldMs'].map((key): MetricSpec => ({
        ...ms(key, false, 16, 0),
        exact: true,
      })),
      // The worst margins: the largest step as a share of its budget, the pages' and bars' largest offsets
      count('stepBudgetPct', false),
      count('endOffMaxPx', false),
      count('barMoveMaxPx', false),
      count('opacityMinPct', false),
      count('fadeOffCurvePct', false),
      count('droppedFrames', false),
      count('frames', false),
      count('stalledFrames', false),
      count('redos', false),
    ],
    run: navMotionAudit,
    runs: 1,
    scope: probe('nav-motion', ['/you', '/about', '/search'], PAGE_CHANGE),
    surface: PWA_PORTRAIT.surface,
    timing: true,
    title:
      'Page changes in the installed app (WebKit, 390×844), every frame: the push and pop slide and the tab fade against their curves: teleports, a page off its path or its ends, a page not opaque, a bar that moves, the wrong kind or html[data-nav] left behind, the wrong length; margins reported',
  },
  {
    // The installed app's tab bar across page changes: small on a scrolled page, it holds still through the change,
    // then grows back once, and a page put back at its scroll place never shrinks it (probes/dock-nav.ts)
    id: 'dock-nav',
    metrics: [
      ...DOCK_NAV_FINDINGS.map((key) => count(key)),
      { ...ms('tabFreezeMs', true, 0, 0), exact: true },
    ],
    run: dockNavAudit,
    runs: 1,
    scope: probe('dock-nav', ['/', '/you', '/about', '/search'], PAGE_CHANGE),
    surface: PWA_PORTRAIT.surface,
    timing: true,
    title:
      'The tab bar across page changes in the installed app (WebKit, 390×844), every frame: moving during the change, turning back after it, or ending small; its pill not sliding to the tab; a tab opening blank; a quick second tap on a tab lost; Home not as it was left; the bars, focus or "/" answering to the page that was left; the longest freeze after a tab is tapped',
  },
  {
    // One song across the player page and the installed app's mini bar, against a stand-in for YouTube's player: its
    // end, a next song that never starts or fails offline, down to the bar and back (probes/mini-bar.ts)
    id: 'mini-bar',
    metrics: MINI_BAR_FINDINGS.map((key) => count(key)),
    run: miniBarAudit,
    runs: 1,
    scope: probe('mini-bar', ['/', PLAYER], [TAB_BAR]),
    surface: PWA_PORTRAIT.surface,
    title:
      'A song across the player page and the mini bar in the installed app (WebKit, 390×844), YouTube played by a stand-in: ends that don’t lead to exactly one next song, a song that never starts or failed offline left as it is, Pause shown over silence, and trips to the bar and back that jump, reload, mute, stop or count the song again',
  },
  {
    // A new version of the app waiting while a song plays, on the real service worker (probes/update-song.ts): it
    // never cuts the song off, goes in once the song is paused, and the mini bar comes back as it was
    id: 'update-song',
    metrics: UPDATE_SONG_FINDINGS.map((key) => count(key)),
    run: updateSongAudit,
    runs: 1,
    scope: probe('update-song', ['/', '/you', PLAYER], UPDATE_PATH),
    surface: PWA_PORTRAIT.surface,
    title:
      'An app update waiting in the installed app (WebKit, 390×844) with a song under way: songs cut off by the update’s page load, updates not taken once the song is paused, songs or their place lost from the mini bar after it',
  },
  // Home's Recommendations row and Top 100 (probes/home-lists.ts): how many elements Home is made of, and a song on
  // screen without its picture or title while the lists are flicked, dragged, tabbed through and come back to
  ...[WEB, PWA_PORTRAIT].map((view): Benchmark => ({
    id: `home-lists-${view.name}`,
    metrics: [count('elements'), count('blankSongs'), count('frames', false)],
    run: homeListsAudit(view.surface),
    runs: 1,
    scope: probe('home-lists', ['/']),
    surface: view.surface,
    title: `Home’s two long lists on ${view.name}: the elements Home is made of, and songs on screen without a picture or a title while the lists are flicked, dragged, tabbed through and come back to`,
  })),
  ...[WEB, PWA_PORTRAIT].map((view): Benchmark => ({
    id: `first-pictures-${view.name}`,
    metrics: [
      count('wrongFirst'),
      count('aheadOfLargest'),
      count('turnedAway'),
      count('offScreenFirst', false),
    ],
    run: firstPicturesAudit(view.surface),
    runs: 1,
    scope: probe('first-pictures', ['/']),
    surface: view.surface,
    title: `Home’s pictures on a first visit on ${view.name}: openings of the Recommendations row on a song whose picture is not the one marked to come first, pictures of the row asked for ahead of it, and turns that leave it on another song`,
  })),
  {
    // A first visit on slow 4G with the web fonts and the similar songs late (probes/first-load.ts): pages that move
    // once they have been drawn. Desktop Chromium, as WebKit reports no layout shifts
    id: 'first-load-web',
    metrics: [count('pagesMoved')],
    run: firstLoadAudit(WEB.surface),
    runs: 1,
    scope: probe('first-load', ['/', '/privacy', '/whats-new', PLAYER]),
    surface: WEB.surface,
    title:
      'A first visit on slow 4G with the fonts and the similar songs late: pages (Home, Privacy, What’s New, a song) that move once they have been drawn',
  },
  {
    // Home's Recommendations row moving on by itself, every frame: each advance one motion of one slide, ending
    // centred, after load and after coming back to Home (probes/carousel-advance.ts)
    id: 'carousel-advance-pwa-portrait',
    metrics: [
      count('splitAdvances'),
      count('reversals'),
      count('wrongTravel'),
      count('restsOffSlide'),
      count('focusOffRow'),
      count('focusOffMax', false),
      count('offMaxPx', false),
      count('advances', false),
      count('swipes', false),
    ],
    run: carouselAdvanceAudit(),
    runs: 1,
    scope: probe('carousel-advance', ['/']),
    surface: PWA_PORTRAIT.surface,
    timing: true,
    title:
      'Home’s Recommendations row in the installed app (WebKit, 390×844), 3 auto-advances and a trackpad swipe after load and again after coming back to Home, every frame: each one motion, no reversal, ending within 1px of centre (an advance exactly one slide on), each card’s brightness and size in step with the row',
  },
  {
    // The full-screen player on an iPhone on its side, turned by CSS (rotation lock on) and rotated by iOS (lock off,
    // also reached again from the watch page): the same layout within 1px, black side bands (probes/landscape-parity.ts)
    id: 'landscape-parity',
    metrics: [
      count('layoutDiffs'),
      count('blackBandsMissing'),
      count('insetControls'),
      count('boxes', false),
    ],
    run: landscapeParityAudit(),
    runs: 1,
    scope: probe('landscape-parity', [PLAYER], [TOP_BAR]),
    surface: PWA_LANDSCAPE.surface,
    title:
      'The full-screen player on an iPhone on its side, turned by Full Screen with rotation lock on vs rotated by iOS: element boxes within 1px, safe-area bands black',
  },
  {
    // The app by keyboard alone, as a TV remote drives it (A121): Home → a song → Play/Pause → Lyrics Style → a colour
    // → Escape → search → a result, every stop with a visible focus indicator (probes/keyboard.ts)
    id: 'keyboard-journey',
    metrics: [
      count('unreachableSteps'),
      count('invisibleFocus'),
      count('focusLost'),
      count('weakFocus', false),
      count('tabs', false),
    ],
    run: keyboardAudit(),
    runs: 1,
    scope: probe('keyboard', ['/', PLAYER, '/search']),
    surface: WEB.surface,
    title:
      'Keyboard only at 1920×1080: every journey step reachable by Tab/Enter/Escape, a visible focus indicator at every stop, focus never lost',
  },
  player('x1FV6IrjZCY'),
  player('ZRtdQ81jPUQ'),
  {
    id: 'player-load',
    metrics: [
      loadMs('fcpMs'),
      loadMs('lcpMs'),
      cls(),
      ms('tbtMs', true, 30, 0.15),
    ],
    ...cdpLoad('/v/6rG_irmOQsM', {
      cls: 'load.cls',
      fcpMs: 'load.fcpMs',
      lcpMs: 'load.lcpMs',
      tbtMs: 'load.tbtMs',
    }),
    runs: 12,
    surface: null,
    title: 'Player page load, mobile lab (cdp-perf)',
  },
  {
    id: 'hero-type',
    metrics: [
      ms('flowInpMs', true, 16, 0.2),
      ms('flowBlockingMs', true, 30, 0.25),
    ],
    ...cdpFlow(HERO_TYPE, ['--cpu', '4', '--settle', '1000'], {
      flowBlockingMs: 'flow.blockingMs',
      flowInpMs: 'flow.inpMs',
    }),
    runs: 12,
    surface: null,
    title:
      'Typing in the hero box (cdp-perf flow, 4× CPU): interaction latency and blocking',
  },
  player('Dta27KjGpJs'),
]

// Karaoke Style's docked translation taken off the rows and put back, by real pointer drags: the rows never move
// (owner, 2026-10-27). The translation docked under the rows, the block dragged to the middle of the stage, then the
// translation dragged out of it to four places, each followed by a drag back onto the block:
// - bottom: past the stage's foot;
// - top: past the stage's top;
// - below: just under the block (as close as a pull that comes off allows);
// - inside: onto the rows' lines, inside the block.
// Sampled on every frame of each drag and of its settling, boxes in the page's axes (Lock Landscape's turned page
// included):
// - the rows' drawn lines may not move (more than 1px) from where they were before the drag;
// - the translation's drawn text may never overlap the rows' lines, and once off the rows never the block's area (the
//   rows' lines plus the place the docked translation took);
// - pulled to the bottom or the top with room there for it, it comes off (a fix that never lets it go passes nothing);
// - let go inside the block, it ends docked or outside the block;
// - dragged back onto the block, it docks.
// At the default size and the largest on the song's first line (two rows), and at the largest on a one-row line
// (LINE_ONE_ROW_SEC), where the translation pulled up against the rows overlapped them by 1px (2026-11-11). Each
// failing case counts 1 in its metric; `check` gates each at 0. The largest row move and overlap in pixels are
// reported beside them.
//
// The rows are judged only while the player holds still. The page starts the video once, whenever it arrives, and its
// time passes through 0 on the way, which redraws the rows; under load that start lands inside a drag (2026-11-27:
// the rows moved 46px on the last frame of a drag). A target whose drag saw the player's phase, time or sung line
// change is put back on the block and made again once the player holds still (REDOS times at most; `redos`), and one
// the player moved under on every attempt leaves no sample, which `check` retries. Every drag's frames are kept in the
// run's frames.json.
//
// Each target starts from the block in the middle, looked at, not assumed: of 109 recorded runs on a phone on its side
// (2026-12-25 to 27) it stood within 1px of the middle in 105, and the two that failed were among the four where the
// drag that takes it there had left it 34 to 62px off. A block that isn't there is taken there again, REDOS times at
// most, then no sample.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'
import {
  LAYOUT_PAGES,
  PLAYER_LINE_SEC,
  PLAYER_SONG,
  twoRowsHeld,
} from './layout'
import { REDOS } from './motion'

/** Past this a move is a move; below it, subpixel rounding */
const MOVED_PX = 1
/** Past this an overlap is an overlap (antialiased glyph edges touch) */
const OVERLAP_PX = 1
const LIMIT_MS = 240_000
/** Moves per drag, a frame apart */
const STEPS = 24
/** The block's middle this close to the stage's is in the middle (1px at most in the runs above) */
const MIDDLE_PX = 3
/** A drop's places come to rest: the drag's end, a 200ms ease, any settle the app does after a drop */
const SETTLE_MS = 1000
/** The player holds still: its time moves no more than this under a drag, and stays put this long before a redo */
const PLAYER_TIME_S = 0.05
const HOLD_MS = 500
const SEEK =
  '[role=slider][aria-label="Seek"], [aria-label="Seek"] [role=slider]'

const ROWS = '[data-lyric-rows-area] [data-lyrics-style-toggle]'
const TRANSLATION = '[data-lyric-translation] [data-lyrics-style-toggle]'
const DOCKED_TEXT =
  '[data-docked-translation="docked"] .docked-translation-text'

/** A start inside PLAYER_SONG's line at 77.7 s to 85.2 s, for a link's `?t=`: one row of lines, the other empty */
const LINE_ONE_ROW_SEC = 80

/** The default Karaoke size and the largest the slider gives, on the first line; the largest on a one-row line */
const CASES = [
  { label: 'default size', pref: null, sec: PLAYER_LINE_SEC },
  { label: 'largest size', pref: '1.1', sec: PLAYER_LINE_SEC },
  { label: 'largest size, one-row line', pref: '1.1', sec: LINE_ONE_ROW_SEC },
] as const

const KARAOKE = {
  lyricsShowTranslation: 'true',
  lyricsTranslationDocked: 'true',
  lyricsTwoLines: JSON.stringify({ default: true, theater: true }),
}

interface Box {
  top: number
  bottom: number
  left: number
  right: number
}

/** One frame: every box in the page's axes, within the lyrics' layer */
interface Frame {
  layer: Box
  /** Each of the rows' lines, drawn (their glyphs) */
  rows: (Box | null)[]
  rowsText: Box | null
  /** The rows' block, the docked translation's place included */
  block: Box | null
  /** Where the docked translation sits, while it is docked */
  slot: Box | null
  docked: boolean
  /** The translation's drawn text, docked (pulled or not) or on its own; previews of where it would go left out */
  translation: Box | null
  /** The player stage's phase (loading, playing, paused…) */
  phase: string
  /** The rows' lines and which of them is sung, as a hash: a line change is a new number */
  line: number
  /** The player's time in seconds, as the Seek slider shows it (-1 without one) */
  time: number
}

/** What installMeter leaves in the page */
interface UndockMeter {
  measure: () => Frame
  start: () => void
  stop: () => Frame[]
  turned: () => boolean
}
declare global {
  interface Window {
    __undockMeter?: UndockMeter
  }
}

/** Installed in every page: measures a Frame, and records one per animation frame between start and stop */
const installMeter = () => {
  interface PageBox {
    top: number
    bottom: number
    left: number
    right: number
  }
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
  const turned = () =>
    Object.hasOwn(document.documentElement.dataset, 'landscapeLock') &&
    matchMedia('(orientation: portrait)').matches
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
  const flipped = () =>
    Object.hasOwn(document.documentElement.dataset, 'landscapeFlip')
  // A screen box in the page's axes: turned clockwise the page's y runs from the screen's right edge, flipped from its
  // left; its x down the screen (flipped: up from the page's end)
  const inPage = (r: DOMRect): PageBox => {
    if (!turned()) {
      return { bottom: r.bottom, left: r.left, right: r.right, top: r.top }
    }
    if (flipped()) {
      const end = document.body.getBoundingClientRect().bottom
      return {
        bottom: r.right,
        left: end - r.bottom,
        right: end - r.top,
        top: r.left,
      }
    }
    return {
      bottom: innerWidth - r.left,
      left: r.top,
      right: r.bottom,
      top: innerWidth - r.right,
    }
  }
  const union = (boxes: PageBox[]): PageBox | null =>
    boxes.length === 0
      ? null
      : {
          bottom: Math.max(...boxes.map((b) => b.bottom)),
          left: Math.min(...boxes.map((b) => b.left)),
          right: Math.max(...boxes.map((b) => b.right)),
          top: Math.min(...boxes.map((b) => b.top)),
        }
  const range = document.createRange()
  // What is drawn: the glyph boxes of an element's text, transforms included
  const glyphs = (element: Element | null): PageBox | null => {
    if (element === null) {
      return null
    }
    range.selectNodeContents(element)
    return union(
      [...range.getClientRects()]
        .filter((r) => r.width > 1 && r.height > 1)
        .map(inPage)
    )
  }
  const boxOf = (element: Element | null): PageBox | null => {
    const r = element?.getBoundingClientRect()
    return r && r.height > 0 ? inPage(r) : null
  }
  const within = (box: PageBox | null, layer: PageBox): PageBox | null =>
    box === null
      ? null
      : {
          bottom: box.bottom - layer.top,
          left: box.left - layer.left,
          right: box.right - layer.left,
          top: box.top - layer.top,
        }
  const measure = () => {
    const layerElement = document.querySelector('[data-lyric-layer]')
    const layer = boxOf(layerElement) ?? {
      bottom: 0,
      left: 0,
      right: 0,
      top: 0,
    }
    const rowElements = [
      ...document.querySelectorAll('[data-lyric-rows-area] [data-lyric-row]'),
    ]
    const rows = rowElements.map((row) => within(glyphs(row), layer))
    const present = rows.filter((row): row is PageBox => row !== null)
    const docked = document.querySelector('[data-docked-translation="docked"]')
    const own = document.querySelector(
      '[data-lyric-translation] [data-lyrics-style-toggle]'
    )
    const text =
      docked === null
        ? glyphs(own)
        : glyphs(docked.querySelector('.docked-translation-text'))
    let line = 0
    for (const char of rowElements
      .map(
        (row) =>
          `${row instanceof HTMLElement ? row.dataset.lyricRow : ''}:${row.textContent}`
      )
      .join('|')) {
      line = Math.imul(line, 31) + (char.codePointAt(0) ?? 0)
    }
    return {
      block: within(
        boxOf(
          document.querySelector(
            '[data-lyric-rows-area] [data-lyrics-style-toggle]'
          )
        ),
        layer
      ),
      docked: docked !== null,
      layer: {
        bottom: layer.bottom - layer.top,
        left: 0,
        right: layer.right - layer.left,
        top: 0,
      },
      line,
      phase:
        document.querySelector<HTMLElement>('[data-player-stage]')?.dataset
          .phase ?? 'none',
      rows,
      rowsText: union(present),
      slot: within(boxOf(docked), layer),
      time: Number(
        document
          .querySelector(
            '[role=slider][aria-label="Seek"], [aria-label="Seek"] [role=slider]'
          )
          ?.getAttribute('aria-valuenow') ?? -1
      ),
      translation: within(text, layer),
    }
  }
  let frames: ReturnType<typeof measure>[] = []
  let running = false
  const loop = () => {
    if (!running) {
      return
    }
    // A frame caught mid-remount can't be measured; the next one can
    try {
      frames.push(measure())
    } finally {
      requestAnimationFrame(loop)
    }
  }
  window.__undockMeter = {
    measure,
    start: () => {
      frames = []
      running = true
      requestAnimationFrame(loop)
    },
    stop: () => {
      running = false
      return frames
    },
    turned,
  }
}

const measure = async (page: Page): Promise<Frame> =>
  await page.evaluate(() => {
    if (window.__undockMeter === undefined) {
      throw new Error('no meter in the page')
    }
    return window.__undockMeter.measure()
  })
const record = async (page: Page) => {
  await page.evaluate(() => {
    window.__undockMeter?.start()
  })
}
const recorded = async (page: Page): Promise<Frame[]> =>
  await page.evaluate(() => window.__undockMeter?.stop() ?? [])

/**
 * A press on drawn text the element itself receives, then a drag by `dy` down the page in STEPS moves, a frame apart.
 * On a page turned by Lock Landscape the page's down is the screen's left. When no drawn point of it takes a press
 * (the stage's input layer over it, on a touch screen), the same drag is dispatched on it as pointer events
 */
const pressPoint = async (page: Page, selector: string) =>
  await page.evaluate((sel) => {
    const handle = document.querySelector(sel)
    if (!handle) {
      return null
    }
    const turned = window.__undockMeter?.turned() ?? false
    for (const part of handle.querySelectorAll('span, ruby')) {
      const r = part.getBoundingClientRect()
      if (r.width >= 4 && r.height >= 4) {
        const x = r.left + r.width / 2
        const y = r.top + r.height / 2
        const hit = document.elementFromPoint(x, y)
        if (hit && handle.contains(hit)) {
          return { dispatch: false, turned, x, y }
        }
      }
    }
    const r = handle.getBoundingClientRect()
    return {
      dispatch: true,
      turned,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    }
  }, selector)

const dragBy = async (page: Page, selector: string, dy: number) => {
  // The pointer arriving shows the stage's controls, which may then cover the handle: looked for again once they show
  const first = await pressPoint(page, selector)
  if (first !== null) {
    await page.mouse.move(first.x, first.y)
    await page.waitForTimeout(400)
  }
  const start = await pressPoint(page, selector)
  if (start === null) {
    throw new Error(`nothing matches ${selector} to drag`)
  }
  // Down the page: down the screen, or, turned clockwise, towards the screen's left
  const at = (by: number) =>
    start.turned
      ? { x: start.x - by, y: start.y }
      : { x: start.x, y: start.y + by }
  if (!start.dispatch) {
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    for (let step = 1; step <= STEPS; step += 1) {
      const point = at((dy * step) / STEPS)
      // oxlint-disable-next-line eslint/no-await-in-loop -- one move a frame, as a hand drags
      await page.mouse.move(point.x, point.y)
      // oxlint-disable-next-line eslint/no-await-in-loop -- the frame between moves
      await page.waitForTimeout(16)
    }
    await page.mouse.up()
    return
  }
  const fire = async (kind: string, point: { x: number; y: number }) => {
    await page.evaluate(
      ({ sel, type, x, y }) => {
        document.querySelector(sel)?.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            buttons: type === 'pointerup' ? 0 : 1,
            cancelable: true,
            clientX: x,
            clientY: y,
            isPrimary: true,
            pointerId: 1,
            pointerType: 'mouse',
          })
        )
      },
      { sel: selector, type: kind, x: point.x, y: point.y }
    )
  }
  await fire('pointerdown', at(0))
  for (let step = 1; step <= STEPS; step += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one move a frame, as a hand drags
    await fire('pointermove', at((dy * step) / STEPS))
    // oxlint-disable-next-line eslint/no-await-in-loop -- the frame between moves
    await page.waitForTimeout(16)
  }
  await fire('pointerup', at(dy))
}

/** A drag recorded on every frame, from the press until its places have come to rest */
const recordedDrag = async (page: Page, selector: string, dy: number) => {
  await record(page)
  await dragBy(page, selector, dy)
  await page.waitForTimeout(SETTLE_MS)
  return await recorded(page)
}

const turnPage = async (page: Page) => {
  for (const name of ['Fullscreen', 'Lock Landscape']) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then the next
    const pressed = await page.evaluate((label) => {
      const button = document.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]`
      )
      button?.click()
      return button !== null
    }, name)
    if (!pressed) {
      throw new Error(`no "${name}" button to turn the page`)
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the stage settles before the next press
    await page.waitForTimeout(1000)
  }
}

/** The player with Karaoke Style's rows on the stage and the translation docked, paused so the lines hold */
const dockedPage = async (
  surface: Surface,
  turned: boolean,
  url: string,
  { pref, sec }: (typeof CASES)[number]
) => {
  const player = LAYOUT_PAGES.find((p) => p.name === 'player')
  if (player === undefined) {
    throw new Error('no player page in LAYOUT_PAGES')
  }
  const opened = await open(surface)
  const prefs: Record<string, string> =
    pref === null ? KARAOKE : { ...KARAOKE, lyricsFontSizeTwoLines: pref }
  await opened.context.addInitScript((stored) => {
    for (const [key, value] of Object.entries(stored)) {
      localStorage.setItem(key, value)
    }
  }, prefs)
  await opened.context.addInitScript(installMeter)
  const { page } = opened
  try {
    await page.goto(`${url}?t=${sec}`, { waitUntil: 'commit' })
    await player.ready(page)
    // The rows are waited for after turning, which mounts the player again (lyric-shift.ts › twoLines)
    if (turned) {
      await turnPage(page)
    }
    await twoRowsHeld(page)
    if ((await page.locator(DOCKED_TEXT).count()) !== 1) {
      throw new Error('the docked translation never showed')
    }
    return opened
  } catch (error) {
    await opened.close()
    throw error
  }
}

const px = (value: number) => Math.round(value)
const overlapOf = (a: Box | null, b: Box | null) =>
  a === null || b === null
    ? 0
    : Math.max(
        0,
        Math.min(
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top),
          Math.min(a.right, b.right) - Math.max(a.left, b.left)
        )
      )

/** How far each of the rows' lines moved from `from`, the most of any edge; down positive, for the note */
const rowsMove = (frame: Frame, from: Frame) => {
  let most = 0
  let down = 0
  for (const [index, was] of from.rows.entries()) {
    const now = frame.rows[index]
    if (was === null || now === null || now === undefined) {
      continue
    }
    for (const edge of ['top', 'bottom', 'left', 'right'] as const) {
      const moved = Math.abs(now[edge] - was[edge])
      if (moved > most) {
        most = moved
        down = now.top - was.top
      }
    }
  }
  return { down, most }
}

interface Tally {
  undockRowsMoved: number
  undockOverlap: number
  undockRefused: number
  undockEndedInside: number
  redockRowsMoved: number
  redockFailed: number
  rowsMovedMaxPx: number
  overlapMaxPx: number
  /** Targets made again because the player moved under a drag: the machine's, reported */
  redos: number
}

const emptyTally = (): Tally => ({
  overlapMaxPx: 0,
  redockFailed: 0,
  redockRowsMoved: 0,
  redos: 0,
  rowsMovedMaxPx: 0,
  undockEndedInside: 0,
  undockOverlap: 0,
  undockRefused: 0,
  undockRowsMoved: 0,
})

/** `more` counted into `tally`: counts add, the largest pixels stay */
const addTally = (tally: Tally, more: Tally) => {
  for (const key of [
    'undockRowsMoved',
    'undockOverlap',
    'undockRefused',
    'undockEndedInside',
    'redockRowsMoved',
    'redockFailed',
    'redos',
  ] as const) {
    tally[key] += more[key]
  }
  tally.rowsMovedMaxPx = Math.max(tally.rowsMovedMaxPx, more.rowsMovedMaxPx)
  tally.overlapMaxPx = Math.max(tally.overlapMaxPx, more.overlapMaxPx)
}

/**
 * One drag's frames judged against the rows' place before it (`from`) and the block's area (`area`: the rows' lines
 * and the docked translation's place, as they were docked). Adds to the tally and the notes; returns its last frame
 */
const judge = (
  frames: Frame[],
  from: Frame,
  area: Box,
  what: string,
  tally: Tally,
  notes: string[],
  moved: 'undockRowsMoved' | 'redockRowsMoved'
) => {
  let worst = { down: 0, frame: -1, most: 0 }
  // Where the rows went, for a failing case's note: each frame at which their move changed by over 1px, or the
  // player's phase or the line changed
  const trace: string[] = []
  let last = { line: from.line, most: 0, phase: from.phase }
  let overlap = { frame: -1, px: 0, with: '' }
  for (const [index, frame] of frames.entries()) {
    const move = rowsMove(frame, from)
    if (
      Math.abs(move.most - last.most) > MOVED_PX ||
      frame.phase !== last.phase ||
      frame.line !== last.line
    ) {
      last = { line: frame.line, most: move.most, phase: frame.phase }
      trace.push(
        `${index + 1}: ${px(move.most)}px (down ${px(move.down)}, ${frame.docked ? 'docked' : 'off'}, ${frame.rows.filter((r) => r !== null).length} lines, ${frame.phase} at ${frame.time}s${frame.line === from.line ? '' : ', another line'})`
      )
    }
    if (move.most > worst.most) {
      worst = { ...move, frame: index }
    }
    const onRows = overlapOf(frame.translation, frame.rowsText)
    // Off the rows, the translation keeps out of the whole block, the place it docked in included
    const onBlock = frame.docked ? 0 : overlapOf(frame.translation, area)
    const most = Math.max(onRows, onBlock)
    if (most > overlap.px) {
      overlap = {
        frame: index,
        px: most,
        with: onRows >= onBlock ? "the rows' lines" : "the block's area",
      }
    }
  }
  tally.rowsMovedMaxPx = Math.max(tally.rowsMovedMaxPx, px(worst.most))
  tally.overlapMaxPx = Math.max(tally.overlapMaxPx, px(overlap.px))
  if (worst.most > MOVED_PX) {
    tally[moved] += 1
    notes.push(
      `${what} (from ${from.phase} at ${from.time}s): the rows' lines moved ${px(worst.most)}px (${worst.down >= 0 ? 'toward the bottom' : 'toward the top'} by ${px(Math.abs(worst.down))}px), frame ${worst.frame + 1} of ${frames.length}; trace (frame: move): ${trace.slice(0, 14).join('; ')}`
    )
  }
  if (overlap.px > OVERLAP_PX) {
    tally.undockOverlap += 1
    notes.push(
      `${what}: the translation overlapped ${overlap.with} by ${px(overlap.px)}px, frame ${overlap.frame + 1} of ${frames.length}`
    )
  }
  return frames.at(-1) ?? null
}

/** One recorded drag, kept in the run's frames.json */
interface Drag {
  what: string
  from: Frame
  frames: Frame[]
}

type Target = 'bottom' | 'top' | 'below' | 'inside'
const TARGETS: Target[] = ['bottom', 'top', 'below', 'inside']

/** How far to pull the docked translation's text for each target, down the page */
const pullFor = (target: Target, at: Frame, area: Box) => {
  const text = at.translation
  const rows = at.rowsText
  if (text === null || rows === null) {
    return 0
  }
  const stage = at.layer.bottom
  // A pull shorter than this springs back (stage-lyrics › pullToTear)
  const tear = Math.max(40, 0.1 * stage) + 8
  switch (target) {
    case 'bottom': {
      return stage - text.top + 200
    }
    case 'top': {
      return -(text.bottom + 200)
    }
    case 'below': {
      return Math.max(area.bottom + 6 - text.top, tear)
    }
    case 'inside': {
      return (rows.top + rows.bottom) / 2 - (text.top + text.bottom) / 2
    }
    default: {
      return 0
    }
  }
}

const TARGET_NAMES: Record<Target, string> = {
  below: 'place just under the block',
  bottom: 'bottom',
  inside: 'rows (inside the block)',
  top: 'top',
}

/** Where the translation was let go, judged: inside the block it must not stay; to an edge with room it must come off */
const judgeEnd = (
  target: Target,
  end: Frame,
  from: Frame,
  area: Box,
  what: string,
  tally: Tally,
  notes: string[]
) => {
  if (target === 'inside') {
    if (!end.docked && overlapOf(end.translation, area) > OVERLAP_PX) {
      tally.undockEndedInside += 1
      notes.push(
        `${what}: let go inside the block, it stayed there on its own (translation ${JSON.stringify(end.translation)}, block area ${JSON.stringify(area)})`
      )
    }
    return
  }
  if (!end.docked || target === 'below' || from.slot === null) {
    return
  }
  // Room on that side for the translation (half again its docked height, for the gap and its own room's height)
  const room =
    target === 'bottom'
      ? from.layer.bottom - area.bottom
      : area.top - from.layer.top
  if (room >= (from.slot.bottom - from.slot.top) * 1.5) {
    tally.undockRefused += 1
    notes.push(
      `${what}: it stayed docked, with ${px(room)}px free on that side`
    )
  }
}

/**
 * How the player moved under a drag: the first frame whose phase, time or sung line is not `from`'s; null when it held.
 * The page starts the video once, whenever it arrives (layout.ts › twoRowsHeld pauses it within 50ms), and on the way
 * its time reads 0, which redraws the rows; under load that lands inside a recorded drag
 */
const playerMoved = (frames: Frame[], from: Frame): string | null => {
  for (const [index, frame] of frames.entries()) {
    if (
      frame.phase !== from.phase ||
      frame.line !== from.line ||
      Math.abs(frame.time - from.time) > PLAYER_TIME_S
    ) {
      return `frame ${index + 1} of ${frames.length}: ${from.phase} at ${from.time}s, then ${frame.phase} at ${frame.time}s${frame.line === from.line ? '' : ', another line'}`
    }
  }
  return null
}

/** Until the player holds still: its phase and time unchanged for HOLD_MS (a video stuck buffering at one time holds) */
const playerStill = async (page: Page) => {
  await page
    .waitForFunction(
      ({ holdMs, seek }) => {
        const phase =
          document.querySelector<HTMLElement>('[data-player-stage]')?.dataset
            .phase ?? 'none'
        const now = `${phase}@${document.querySelector(seek)?.getAttribute('aria-valuenow') ?? ''}`
        const held = document.documentElement.dataset
        if (held.benchPlayer !== now) {
          held.benchPlayer = now
          held.benchPlayerSince = String(performance.now())
          return false
        }
        return performance.now() - Number(held.benchPlayerSince) >= holdMs
      },
      { holdMs: HOLD_MS, seek: SEEK },
      { polling: 50, timeout: 20_000 }
    )
    .catch(async () => {
      const seen = await page.evaluate(
        () => document.documentElement.dataset.benchPlayer ?? 'nothing'
      )
      throw new Error(
        `the player never held still for 20s (last seen: ${seen})`
      )
    })
}

/** The translation docked again after an attempt that came off, unrecorded */
const redock = async (page: Page) => {
  const off = await measure(page)
  if (off.docked || off.translation === null || off.rowsText === null) {
    return
  }
  await dragBy(
    page,
    TRANSLATION,
    (off.rowsText.top + off.rowsText.bottom) / 2 -
      (off.translation.top + off.translation.bottom) / 2
  )
  await page.waitForTimeout(SETTLE_MS)
}

/**
 * One attempt at a target from the docked block: pulled off there, then, if it came off, dragged back onto the block.
 * Judged into `tally` and `notes`, unless the player moved under a drag: then nothing is judged and that is returned
 */
const undockAttempt = async (
  page: Page,
  target: Target,
  what: string,
  tally: Tally,
  notes: string[],
  drags: Drag[]
): Promise<string | null> => {
  const from = await measure(page)
  if (!from.docked || from.slot === null || from.rowsText === null) {
    notes.push(`${what}: not run, the translation wasn't docked to begin with`)
    return null
  }
  const area: Box = {
    bottom: from.slot.bottom,
    left: Math.min(from.rowsText.left, from.slot.left),
    right: Math.max(from.rowsText.right, from.slot.right),
    top: from.rowsText.top,
  }
  const frames = await recordedDrag(
    page,
    DOCKED_TEXT,
    pullFor(target, from, area)
  )
  drags.push({ frames, from, what })
  const moved = playerMoved(frames, from)
  if (moved !== null) {
    return `pulled, ${moved}`
  }
  const end = judge(frames, from, area, what, tally, notes, 'undockRowsMoved')
  if (end === null) {
    return null
  }
  judgeEnd(target, end, from, area, what, tally, notes)
  if (end.docked) {
    return null
  }
  // Back onto the block: its centre onto the rows' lines
  const off = await measure(page)
  if (off.translation === null || off.rowsText === null) {
    return null
  }
  const back = await recordedDrag(
    page,
    TRANSLATION,
    (off.rowsText.top + off.rowsText.bottom) / 2 -
      (off.translation.top + off.translation.bottom) / 2
  )
  const again = `${what}, then dragged back onto the block`
  drags.push({ frames: back, from, what: again })
  const backMoved = playerMoved(back, from)
  if (backMoved !== null) {
    return `dragged back, ${backMoved}`
  }
  const last = judge(back, from, area, again, tally, notes, 'redockRowsMoved')
  if (last?.docked !== true) {
    tally.redockFailed += 1
    notes.push(
      `${again}: it didn't dock (translation ${JSON.stringify(last?.translation)})`
    )
  }
  return null
}

/** One target, made again (REDOS times at most) from the docked block once the player holds still, while it moved under a drag */
const undockOnce = async (
  page: Page,
  target: Target,
  label: string,
  tally: Tally,
  notes: string[],
  drags: Drag[]
) => {
  const what = `${label}, translation pulled to the ${TARGET_NAMES[target]}`
  for (let attempt = 0; attempt <= REDOS; attempt += 1) {
    const counted = emptyTally()
    const said: string[] = []
    // oxlint-disable-next-line eslint/no-await-in-loop -- one attempt at a time, each judged before the next
    const moved = await undockAttempt(
      page,
      target,
      attempt === 0 ? what : `${what} (attempt ${attempt + 1})`,
      counted,
      said,
      drags
    )
    if (moved === null) {
      addTally(tally, counted)
      notes.push(...said)
      return
    }
    tally.redos += 1
    notes.push(
      `${what}, attempt ${attempt + 1}: the player moved under the drag (${moved}); made again`
    )
    // oxlint-disable-next-line eslint/no-await-in-loop -- back to the docked block, held still, before the next attempt
    await redock(page)
    // oxlint-disable-next-line eslint/no-await-in-loop -- the player settles before the next attempt
    await playerStill(page)
  }
  throw new Error(
    `${what}: the player moved under the drag on all ${REDOS + 1} attempts`
  )
}

/** The docked block in the middle of the stage, dragged there while it isn't */
const toMiddle = async (
  page: Page,
  label: string,
  notes: string[],
  drags: Drag[]
) => {
  let off = 0
  for (let attempt = 0; attempt <= REDOS + 1; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one drag after the other
    const from = await measure(page)
    if (from.block === null) {
      throw new Error("the rows' block isn't drawn")
    }
    off = (from.block.top + from.block.bottom - from.layer.bottom) / 2
    if (Math.abs(off) <= MIDDLE_PX) {
      return
    }
    if (attempt > REDOS) {
      break
    }
    if (attempt > 0) {
      notes.push(
        `${label}: the block stood ${px(off)}px off the middle after a drag there; dragged again`
      )
      // oxlint-disable-next-line eslint/no-await-in-loop -- the player settles before the next drag
      await playerStill(page)
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one drag after the other
    const frames = await recordedDrag(page, ROWS, -off)
    drags.push({ frames, from, what: `${label}, the block to the middle` })
  }
  throw new Error(
    `${label}: the block stood ${px(off)}px off the middle after ${REDOS + 1} drags there`
  )
}

/** The owner's case in one view, at one size on one line: the docked block to the middle of the stage, then each target and back */
const undockAtSize = async (
  surface: Surface,
  turned: boolean,
  url: string,
  setup: (typeof CASES)[number],
  tally: Tally,
  notes: string[],
  drags: Drag[],
  shot: string
) => {
  const { page, close } = await dockedPage(surface, turned, url, setup)
  try {
    for (const target of TARGETS) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one drag at a time, each from the middle
      await toMiddle(page, setup.label, notes, drags)
      // oxlint-disable-next-line eslint/no-await-in-loop -- one drag at a time, each from where the last left things
      await undockOnce(page, target, setup.label, tally, notes, drags)
    }
    await page.screenshot({ path: shot })
  } finally {
    await close()
  }
}

const undockAudit = async (
  surface: Surface,
  turned: boolean,
  url: string,
  artifactDir: string
): Promise<{ samples: Sample[]; errors: string[] }> => {
  const tally = emptyTally()
  const notes: string[] = []
  const drags: Drag[] = []
  mkdirSync(artifactDir, { recursive: true })
  try {
    for (const [index, setup] of CASES.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time
      await undockAtSize(
        surface,
        turned,
        url,
        setup,
        tally,
        notes,
        drags,
        path.join(artifactDir, `screen-${index}.png`)
      )
    }
  } finally {
    writeFileSync(path.join(artifactDir, 'frames.json'), JSON.stringify(drags))
  }
  return { errors: [], samples: [{ notes, values: { ...tally } }] }
}

/** The docked translation taken off and put back in one view; `turned`: an upright phone turned by Lock Landscape */
export const lyricUndockAudit =
  (surface: Surface, turned: boolean) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`lyric undock audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        undockAudit(
          surface,
          turned,
          `${ctx.origin}/v/${PLAYER_SONG}`,
          ctx.artifactDir
        ).catch((error: unknown) => ({
          errors: [
            (error instanceof Error ? error.message : String(error)).split(
              '\n'
            )[0],
          ],
          samples: [],
        })),
        stuck,
      ])
    } finally {
      clearTimeout(timer)
    }
  }

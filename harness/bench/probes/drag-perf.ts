// How smoothly a continuous drag runs: a slider's knob, a seek bar, a dragged block. A real pointer presses the handle
// and sweeps it back and forth, one move a frame as a hand drags, while the page records the time of every frame it
// renders. A drag step that makes the page re-lay out the world shows as frames that come late; this audit counts them.
//
// - slow frame: a gap between two rendered frames over SLOW_FRAME_MS while the drag runs, that the page's own work (the
//   move's handlers, React's render, layout) kept open;
// - blocked: per move, the drag's frame time past one 60Hz frame (sum over its frames of gap − 16.7ms, divided by the
//   moves). A drag that runs at 60fps blocks ~0ms a move.
//
// Budgets (per drag, by engine and layout: BUDGETS): at most `slowFrames` slow frames and `blockedMs` blocked a move;
// each drag over budget counts 1 in `slowDrags`, which `check` gates at 0. The raw numbers are reported beside it.
//
// Whose time: each gap counts for the frames the page's main thread worked through in it, by its own processor time
// (engines/thread-clock.ts), and never for more than it lasted. A slow core does a quarter to four fifths of a fast
// one's work in the same time (`workRange`), so a drag has a least and a most:
// - fine: within budget at the most; or slow cores took over SLOWED_SHARE of its time and it did no more work, counted
//   in instructions, than is known to fit the budget (WORK_FITS). On slow cores several frames' work lands in one, and
//   no reading of its time tells that from a slow page;
// - over: over budget at the least. The page's own work, so it isn't run again;
// - undecided: over at the most only. Run again, REDOS times at most; undecided every time is no sample, never a pass.
// Every attempt's frames are in the run's `frames.json`.
//
// Load rule, where the page's main thread could not be named: a slow frame is the page's or the machine's, and the
// machine's load only ever adds frame time. A drag over budget is run again (REDOS times at most) and the best attempt
// is judged: one attempt within budget proves the page's own work fits. Before and after each drag the page is watched
// idle for IDLE_MS: over budget on every attempt, each beside a gap over STALL_MS there, is no sample too.
//
// Measured with the Lyrics Size slider dragged across its whole track, 120 moves, translation shown, every engine at
// full speed. Two regressions stand behind the budgets. fitSong re-fitting the whole song on every step (staging
// 683e1359, 2026-10-27): web Karaoke Style 48.1ms blocked a move and 57 slow frames, against 3.7ms and 0. The song's
// unseen copy restyled on every step (until staging 5837ce3e, 2026-12-26): WebKit Karaoke Style 88 to 93ms and 84 to
// 89, against 19ms and 35. In Chromium that one cost 4ms a move more at most and stays within its budget on a quiet
// machine: only WebKit's fails for it.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { BrowserContext, Page } from 'playwright'

import { open } from '../engines/browser'
import {
  mainThreadByWork,
  mainThreadOf,
  watchThread,
  workBetween,
  workRange,
} from '../engines/thread-clock'
import type { CoreTime, ThreadClock } from '../engines/thread-clock'
import type { BenchContext, Sample, Surface } from '../types'
import { LAYOUT_PAGES, PLAYER_SONG } from './layout'

const LIMIT_MS = 180_000
const VSYNC_MS = 1000 / 60
/** A frame this late is a dropped frame the user sees: three refreshes */
const SLOW_FRAME_MS = 50
/**
 * By engine and layout: today's build, with headroom for machine noise, under what a known regression costs. WebKit,
 * phone on its side (2026-12-26): Karaoke Style blocks 19ms a move with 33 to 35 slow frames, 28 and 36 at most on a
 * loaded machine; with the song's unseen copy restyled on every step, 88 to 93 and 84 to 89. One line: 7 to 8 and 0 to 2,
 * loaded 14 and 20
 */
const BUDGETS: Record<
  Surface['engine'],
  Record<DragLayout, { slowFrames: number; blockedMs: number }>
> = {
  chromium: {
    karaoke: { blockedMs: 10, slowFrames: 8 },
    'karaoke-docked': { blockedMs: 10, slowFrames: 8 },
    'one-line': { blockedMs: 10, slowFrames: 8 },
  },
  webkit: {
    karaoke: { blockedMs: 45, slowFrames: 70 },
    'karaoke-docked': { blockedMs: 45, slowFrames: 70 },
    'one-line': { blockedMs: 25, slowFrames: 30 },
  },
}
/**
 * Million instructions a move that fit the budgets above, measured by planting work in the moves of staging 5837ce3e
 * (2026-12-26). What a drag has to do is the same on any core, how long it takes is not. Each is under what the
 * restyled copy cost, so a busy machine can't excuse its return (Karaoke Style: Chromium 422 to 434, WebKit 1249 to 1396).
 * Chromium, Karaoke Style: staging 216 to 230, 398 blocked at most 2.7ms a move, 436 7.8, 505 went over at 17; one
 * line: staging 155 to 176, 280 blocked at most 1.9, 454 went over at 21. WebKit, Karaoke Style: staging 216 to 218, 394
 * blocked 39, 468 went over at 46; one line: staging 82 to 101, 258 blocked 24, 338 went over at 30
 */
const WORK_FITS: Record<Surface['engine'], Record<DragLayout, number>> = {
  chromium: { karaoke: 400, 'karaoke-docked': 400, 'one-line': 280 },
  webkit: { karaoke: 380, 'karaoke-docked': 380, 'one-line': 250 },
}
/** Over this share of its time on slow cores, a drag was slowed by the machine. The time blocked grows with the share:
 * Chromium, Karaoke Style, the same work each time, at most 7.5 ms a move up to 0.1, 9.3 at 0.12 and over budget from
 * 0.14 (42 drags, 2026-12-26). At 0.2 a drag in between failed for the machine's time */
const SLOWED_SHARE = 0.1
/** An idle gap past this, with nothing driving the page, is the machine (motion.ts › STALL_MS) */
const STALL_MS = 50
const IDLE_MS = 600
const REDOS = 2
/** Moves per sweep across the track, a frame apart; sweeps alternate direction */
const MOVES = 30
const SWEEPS = 4
/** After the drag: the page's deferred work after a drop (a lazy re-fit) runs before the idle watch */
const SETTLE_MS = 1500

interface Point {
  x: number
  y: number
}

/** One continuous drag: where to press, and where to sweep to and back */
export interface DragPath {
  from: Point
  to: Point
}

/** One rendered frame: the gap since the one before, and what the main thread did in it, where that was read */
export interface DragFrame {
  gap: number
  cores?: CoreTime
}

/** What the page recorded during one drag */
export interface DragRecord {
  /** Frames while the drag ran (press to release, plus the frame after) */
  frames: DragFrame[]
  /** Gaps between frames while the page sat idle before and after it */
  idleGaps: number[]
  moves: number
}

export interface DragResult {
  slowFrames: number
  blockedPerMoveMs: number
  worstFrameMs: number
  /** Gaps over SLOW_FRAME_MS on the wall, whoever's time it was */
  lateFrames: number
  /** Million instructions a move, and the share of its time on slow cores */
  work: number
  slowShare: number
  stalled: boolean
  verdict: 'fine' | 'over' | 'undecided'
  /** Judged by the main thread's processor time */
  timed: boolean
}

declare global {
  interface Window {
    __dragFrames?: {
      times: number[]
      marks: Record<string, number>
      on: boolean
    }
    __sizeChanges?: { changes: number }
  }
}

const startFrames = async (page: Page) => {
  await page.evaluate(() => {
    const state = { marks: {}, on: true, times: [] as number[] }
    window.__dragFrames = state
    const loop = (now: number) => {
      if (!state.on) {
        return
      }
      state.times.push(now)
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })
}

const markFrames = async (page: Page, name: string) => {
  await page.evaluate((n) => {
    const state = window.__dragFrames
    if (state) {
      state.marks[n] = performance.now()
    }
  }, name)
}

const stopFrames = async (page: Page) =>
  await page.evaluate(() => {
    const state = window.__dragFrames
    if (!state) {
      return { marks: {}, times: [] }
    }
    state.on = false
    return { marks: state.marks, times: state.times }
  })

const framesBetween = (times: number[], from: number, to: number) => {
  const frames: { from: number; to: number }[] = []
  for (let i = 1; i < times.length; i += 1) {
    const t = times[i]
    const before = times[i - 1]
    if (t !== undefined && before !== undefined && t > from && before < to) {
      frames.push({ from: before, to: t })
    }
  }
  return frames
}

/**
 * Presses at `sweepPath.from`, sweeps to `sweepPath.to` and back SWEEPS times in MOVES moves each, a frame apart, and
 * releases; the page's frames recorded throughout, with an idle watch before and after
 */
export const recordDrag = async (
  page: Page,
  sweepPath: DragPath,
  clock: ThreadClock | null
): Promise<DragRecord> => {
  await startFrames(page)
  await page.waitForTimeout(IDLE_MS)
  await markFrames(page, 'press')
  await page.mouse.move(sweepPath.from.x, sweepPath.from.y)
  await page.mouse.down()
  let moves = 0
  for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
    const [a, b] =
      sweep % 2 === 0
        ? [sweepPath.from, sweepPath.to]
        : [sweepPath.to, sweepPath.from]
    for (let step = 1; step <= MOVES; step += 1) {
      const f = step / MOVES
      // oxlint-disable-next-line eslint/no-await-in-loop -- one move a frame, as a hand drags
      await page.mouse.move(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f)
      moves += 1
      // oxlint-disable-next-line eslint/no-await-in-loop -- the frame between moves
      await page.waitForTimeout(16)
    }
  }
  await page.mouse.up()
  // The frame that draws the last move
  await page.waitForTimeout(100)
  await markFrames(page, 'release')
  await page.waitForTimeout(SETTLE_MS)
  await markFrames(page, 'idle')
  await page.waitForTimeout(IDLE_MS)
  const { marks, times } = await stopFrames(page)
  const press = marks.press ?? 0
  const release = marks.release ?? 0
  const idle = marks.idle ?? 0
  const samples = (await clock?.read()) ?? []
  const origin = await page.evaluate(() => performance.timeOrigin)
  return {
    frames: framesBetween(times, press, release).map((f) => {
      const cores = workBetween(samples, origin + f.from, origin + f.to)
      return { gap: f.to - f.from, ...(cores !== null && { cores }) }
    }),
    idleGaps: [
      ...framesBetween(times, 0, press),
      ...framesBetween(times, idle, Number.POSITIVE_INFINITY),
    ].map((f) => f.to - f.from),
    moves,
  }
}

export interface DragBudget {
  slowFrames: number
  blockedMs: number
  /** Million instructions a move that were measured to fit the two above (see WORK_FITS) */
  workFits: number
}

/** The gap this frame's work would have left on a free fast core: whole frames, and never more than it was */
const ownGap = ({ gap, cores }: DragFrame, end: 'least' | 'most') =>
  cores === undefined
    ? gap
    : Math.min(gap, Math.ceil(workRange(cores, gap)[end] / VSYNC_MS) * VSYNC_MS)

const tally = (gaps: number[], moves: number, budget: DragBudget) => {
  const slowFrames = gaps.filter((g) => g > SLOW_FRAME_MS).length
  const blocked = gaps.reduce((sum, g) => sum + Math.max(0, g - VSYNC_MS), 0)
  const blockedPerMoveMs = moves === 0 ? 0 : blocked / moves
  return {
    blockedPerMoveMs: Math.round(blockedPerMoveMs * 10) / 10,
    over: slowFrames > budget.slowFrames || blockedPerMoveMs > budget.blockedMs,
    slowFrames,
    worstFrameMs: Math.round(Math.max(0, ...gaps)),
  }
}

/** Million instructions a move, and the share of the main thread's time that ran on slow cores */
const workOf = ({ frames, moves }: DragRecord) => {
  const sum = (of: (cores: CoreTime) => number) =>
    frames.reduce(
      (n, { cores }) => n + (cores === undefined ? 0 : of(cores)),
      0
    )
  const time = sum((c) => c.fast + c.slow)
  return {
    slowShare: time === 0 ? 0 : sum((c) => c.slow) / time,
    work:
      moves === 0
        ? 0
        : Math.round(
            sum((c) => c.fastInstructions + c.slowInstructions) / moves / 1e6
          ),
  }
}

/**
 * `least`, `most`: over budget at either end of what the slow cores may have cost. `slowed`: the machine gave the page
 * slow cores for much of the drag, so its time says little; `fits`: it did no more work than is known to fit the budget
 */
const verdictOf = (o: {
  least: boolean
  most: boolean
  fits: boolean
  slowed: boolean
}): DragResult['verdict'] => {
  if (!o.most || (o.slowed && o.fits)) {
    return 'fine'
  }
  return o.least ? 'over' : 'undecided'
}

export const judgeDrag = (r: DragRecord, budget: DragBudget): DragResult => {
  const at = (end: 'least' | 'most') =>
    tally(
      r.frames.map((f) => ownGap(f, end)),
      r.moves,
      budget
    )
  const least = at('least')
  const most = at('most')
  const { work, slowShare } = workOf(r)
  const timed = r.frames.some((f) => f.cores !== undefined)
  const verdict = verdictOf({
    fits: timed && work <= budget.workFits,
    least: least.over,
    most: most.over,
    slowed: slowShare > SLOWED_SHARE,
  })
  // What is reported is what decided it: the least the page surely did when over, else the most it may have done
  const { over: _, ...counts } = verdict === 'over' ? least : most
  return {
    ...counts,
    lateFrames: r.frames.filter((f) => f.gap > SLOW_FRAME_MS).length,
    slowShare,
    stalled: r.idleGaps.some((g) => g > STALL_MS),
    timed,
    verdict,
    work,
  }
}

/**
 * One drag judged. By the page's own work: the first attempt that is surely over or within budget, null when none is in
 * REDOS more. By the wall: run again while over budget, the first attempt within it, else the least blocked one; null
 * when every attempt was over budget beside a machine stall
 */
export const measuredDrag = async (
  run: () => Promise<DragRecord>,
  budget: DragBudget,
  notes: string[],
  what: string
): Promise<(DragResult & { redos: number }) | null> => {
  const attempts: DragResult[] = []
  for (let attempt = 0; attempt <= REDOS; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one attempt at a time, each judged before the next
    const result = judgeDrag(await run(), budget)
    if (
      result.verdict === 'fine' ||
      (result.timed && result.verdict === 'over')
    ) {
      return { ...result, redos: attempt }
    }
    attempts.push(result)
    notes.push(
      `${what}, attempt ${attempt + 1}: ${result.timed ? 'undecided on a slow core, at most' : 'over budget'} (${result.slowFrames} slow frames, ${result.blockedPerMoveMs}ms blocked a move${result.stalled ? ', beside a machine stall' : ''})${attempt < REDOS ? '; run again' : ''}`
    )
  }
  const [first] = attempts
  if (first === undefined || attempts.every((a) => a.timed || a.stalled)) {
    return null
  }
  let best = first
  for (const a of attempts) {
    if (a.blockedPerMoveMs < best.blockedPerMoveMs) {
      best = a
    }
  }
  return { ...best, redos: REDOS }
}

/** The slider's knob (role=slider) inside `scope`, and its track's ends, inset so the sweep stays on the track */
export const sliderPath = async (
  page: Page,
  thumb: string
): Promise<DragPath> => {
  const found = await page.evaluate((sel) => {
    const knob = document.querySelector(sel)
    // The slider's own box: the knob's nearest ancestor that is long one way (a page turned by Lock Landscape stands it
    // up on screen)
    let box: DOMRect | undefined
    for (let n = knob?.parentElement; n; n = n.parentElement) {
      const r = n.getBoundingClientRect()
      if (Math.max(r.width, r.height) > 4 * Math.min(r.width, r.height)) {
        box = r
        break
      }
    }
    const k = knob?.getBoundingClientRect()
    if (!box || !k) {
      return null
    }
    return {
      box: { b: box.bottom, l: box.left, r: box.right, t: box.top },
      knob: { x: k.left + k.width / 2, y: k.top + k.height / 2 },
    }
  }, thumb)
  if (found === null) {
    throw new Error(`no slider knob ${thumb}`)
  }
  const { box, knob } = found
  // Along its long side on screen: a page turned by Lock Landscape runs it down the screen
  const across = box.r - box.l >= box.b - box.t
  const inset = 0.08
  return across
    ? {
        from: knob,
        to: {
          x:
            knob.x > (box.l + box.r) / 2
              ? box.l + (box.r - box.l) * inset
              : box.r - (box.r - box.l) * inset,
          y: knob.y,
        },
      }
    : {
        from: knob,
        to: {
          x: knob.x,
          y:
            knob.y > (box.t + box.b) / 2
              ? box.t + (box.b - box.t) * inset
              : box.b - (box.b - box.t) * inset,
        },
      }
}

/* ---- The player's drags ---- */

/** The lyrics' layout during the drag, each with the translation shown (the default) */
export type DragLayout = 'one-line' | 'karaoke' | 'karaoke-docked'
const LAYOUT_PREFS: Record<DragLayout, Record<string, string>> = {
  karaoke: {
    lyricsShowTranslation: 'true',
    lyricsTranslationDocked: 'false',
    lyricsTwoLines: JSON.stringify({ default: true, theater: true }),
  },
  'karaoke-docked': {
    lyricsShowTranslation: 'true',
    lyricsTranslationDocked: 'true',
    lyricsTwoLines: JSON.stringify({ default: true, theater: true }),
  },
  'one-line': {
    lyricsShowTranslation: 'true',
    lyricsTwoLines: JSON.stringify({ default: false, theater: false }),
  },
}

/** Lyrics Style's size slider; Radix names the knob after the slider */
export const SIZE_KNOB = '[role=dialog] [role=slider][aria-label="Lyrics Size"]'

const showControls = async (page: Page) => {
  await page.mouse.move(60, 60)
  await page.waitForTimeout(400)
}

export const pressNamed = async (page: Page, name: string) => {
  await showControls(page)
  const button = page.getByRole('button', { exact: true, name }).first()
  await button.click({ timeout: 5000 })
  await page.waitForTimeout(600)
}

/**
 * The player, paused on a sung line, ready for the drag: Lyrics Style open for the size slider. Every engine at full
 * speed: WebKit has no CPU slowdown (browser.ts › open), so one budget holds for every view
 */
export const playerReady = async (
  surface: Surface,
  url: string,
  layout: DragLayout,
  fullscreen: boolean
) => {
  const player = LAYOUT_PAGES.find((p) => p.name === 'player')
  if (player === undefined) {
    throw new Error('no player page in LAYOUT_PAGES')
  }
  const opened = await open(surface)
  await opened.context.addInitScript((stored) => {
    for (const [key, value] of Object.entries(stored)) {
      localStorage.setItem(key, value)
    }
  }, LAYOUT_PREFS[layout])
  const { page } = opened
  try {
    await page.goto(url, { waitUntil: 'commit' })
    await player.ready(page)
    if (fullscreen) {
      await pressNamed(page, 'Fullscreen')
    }
    // Onto a sung line: the stage draws the song's lines, not the title card
    for (let skips = 0; skips < 8; skips += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look, then a press
      const lines = await page
        .locator(
          layout === 'one-line'
            ? '[data-lyric-line], [data-lyric-row]'
            : '[data-lyric-row]'
        )
        .count()
      if (lines > 0) {
        break
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the player skips 5 s a press
      await page.keyboard.press('ArrowRight')
      // oxlint-disable-next-line eslint/no-await-in-loop -- the lines settle
      await page.waitForTimeout(1200)
    }
    await page.keyboard.press('k')
    await page.waitForTimeout(600)
    return opened
  } catch (error) {
    await opened.close()
    throw error
  }
}

export interface DragCase {
  /** Shown in notes */
  label: string
  layout: DragLayout
  /** Full Screen first (an upright phone's slider is on the full-screen player only) */
  fullscreen: boolean
}

const clockOf = async (
  surface: Surface,
  context: BrowserContext,
  page: Page
): Promise<ThreadClock | null> => {
  const thread =
    surface.engine === 'chromium'
      ? await mainThreadOf(page, await context.newCDPSession(page))
      : await mainThreadByWork(page)
  return thread === null ? null : watchThread(thread)
}

const sizeDrag = async (
  surface: Surface,
  url: string,
  c: DragCase,
  notes: string[],
  drags: { drag: string; record: DragRecord }[]
) => {
  const { context, page, close } = await playerReady(
    surface,
    url,
    c.layout,
    c.fullscreen
  )
  let clock: ThreadClock | null = null
  try {
    await pressNamed(page, 'Lyrics Style')
    await page.locator(SIZE_KNOB).first().waitFor({ timeout: 5000 })
    clock = await clockOf(surface, context, page)
    return await measuredDrag(
      async () => {
        // Counts the knob's value changes, so a drag that stopped moving the slider can't pass as smooth
        await page.evaluate((sel) => {
          const knob = document.querySelector(sel)
          const seen = { changes: 0 }
          window.__sizeChanges = seen
          if (knob) {
            new MutationObserver((records) => {
              seen.changes += records.length
            }).observe(knob, { attributeFilter: ['aria-valuenow'] })
          }
        }, SIZE_KNOB)
        const record = await recordDrag(
          page,
          await sliderPath(page, SIZE_KNOB),
          clock
        )
        drags.push({ drag: c.label, record })
        const changes = await page.evaluate(
          () => window.__sizeChanges?.changes ?? 0
        )
        // A short track has fewer steps than a sweep has moves, so not every move changes it
        if (changes < record.moves / 4) {
          throw new Error(
            `the size slider changed ${changes} times in ${record.moves} moves: the drag didn't drive it`
          )
        }
        return record
      },
      {
        ...BUDGETS[surface.engine][c.layout],
        workFits: WORK_FITS[surface.engine][c.layout],
      },
      notes,
      `lyrics size, ${c.label}`
    )
  } finally {
    clock?.stop()
    await close()
  }
}

/** The Lyrics Size slider dragged in one view, each case on its own page: each drag over budget counts in `slowDrags` */
export const sizeDragAudit =
  (surface: Surface, cases: DragCase[]) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`drag audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    const url = `${ctx.origin}/v/${PLAYER_SONG}`
    const audit = async (): Promise<{
      samples: Sample[]
      errors: string[]
    }> => {
      const notes: string[] = []
      const drags: { drag: string; record: DragRecord }[] = []
      const values = {
        blockedPerMoveMs: 0,
        redos: 0,
        slowDrags: 0,
        slowFrames: 0,
        worstFrameMs: 0,
      }
      for (const c of cases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time: timing
        const r = await sizeDrag(surface, url, c, notes, drags)
        // Every frame behind the verdict, whatever it is
        mkdirSync(ctx.artifactDir, { recursive: true })
        writeFileSync(
          path.join(ctx.artifactDir, 'frames.json'),
          JSON.stringify(drags)
        )
        if (r === null) {
          return {
            errors: [
              `machine stalled: lyrics size, ${c.label} over budget beside a stall, or undecided on a slow core, on all ${REDOS + 1} attempts (${notes.at(-1) ?? ''})`,
            ],
            samples: [],
          }
        }
        notes.push(
          `lyrics size, ${c.label}: ${r.slowFrames} frames over ${SLOW_FRAME_MS}ms (budget ${BUDGETS[surface.engine][c.layout].slowFrames}), ${r.blockedPerMoveMs}ms blocked a move (budget ${BUDGETS[surface.engine][c.layout].blockedMs}), worst frame ${r.worstFrameMs}ms${r.timed ? ` of the page's own work; ${r.lateFrames} late on the wall, ${r.work}M instructions a move, ${Math.round(100 * r.slowShare)}% of its time on slow cores` : ''}`
        )
        values.slowDrags += r.verdict === 'over' ? 1 : 0
        values.slowFrames = Math.max(values.slowFrames, r.slowFrames)
        values.blockedPerMoveMs = Math.max(
          values.blockedPerMoveMs,
          r.blockedPerMoveMs
        )
        values.worstFrameMs = Math.max(values.worstFrameMs, r.worstFrameMs)
        values.redos += r.redos
      }
      return { errors: [], samples: [{ notes, values }] }
    }
    try {
      return await Promise.race([
        audit().catch((error: unknown) => ({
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

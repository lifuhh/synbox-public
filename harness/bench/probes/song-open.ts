// A song opening, frame by frame: the first one of a session tapped on Home, and one loaded cold by its address. Both
// draw the player's placeholder first (src/components/shared/route-skeletons.tsx › PlayerSkeleton) while the page's
// code is on its way, then the page takes over. Every later song of the session opens without it.
//
// The player page's code is held until the placeholder has been drawn for HOLD_MS, so every run sees the hand-over; a
// run whose placeholder never came measured nothing: an error, not a pass. Recorded until the stage has been up for
// SETTLE_MS.
//
// - stageMovePx: how far the stage's top edge travels, from the placeholder's first frame to the last (the worse
//   of the two openings).
// - barFlips: times what the top bar shows (its logo, search, buttons) changes after the placeholder's first
//   frame, over both openings. Leaving Home may change it once, as the placeholder arrives. Shown means it can be
//   seen: not `display: none`, not faded out, not slid off the screen.
//
// Places only, none on how fast, so the audit shares the machine.

import { writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import type { View } from '../engines/browser'
import type { BenchContext, Sample } from '../types'
import { pageAt } from './layout'

const SONG = 'ZRtdQ81jPUQ'
const HOLD_MS = 300
const SETTLE_MS = 800
const LIMIT_MS = 60_000
const PLACEHOLDER = '[data-route-skeleton="player"]'

export const SONG_OPEN_FINDINGS = ['stageMovePx', 'barFlips'] as const

export interface OpenFrame {
  /** Since the recording began, ms */
  t: number
  /** The top edge of the stage, or of the placeholder's; null before there is one */
  top: number | null
  /** The top bar's controls that can be seen, by name; empty while it is away */
  bar: string
  placeholder: boolean
}

declare global {
  interface Window {
    __songOpen?: OpenFrame[]
  }
}

/** In the page: records every frame that differs from the one before it, from the first that draws the placeholder */
const recordOpening = (placeholder: string) => {
  const frames: OpenFrame[] = []
  window.__songOpen = frames
  const start = performance.now()
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page, which gets this function alone
  const seen = (control: Element) => {
    if (control.getClientRects().length === 0) {
      return false
    }
    let opacity = 1
    for (let el: Element | null = control; el !== null; el = el.parentElement) {
      opacity *= Number(getComputedStyle(el).opacity)
    }
    return opacity > 0.5 && control.getBoundingClientRect().bottom > 0
  }
  const bar = () =>
    [...document.querySelectorAll('[data-topbar] :is(a, button, input)')]
      .filter((control) => seen(control))
      .map(
        (control) =>
          control.getAttribute('aria-label') ??
          (control.textContent.trim() || control.tagName.toLowerCase())
      )
      .join(', ')
  const tick = () => {
    const skeleton = document.querySelector(placeholder)
    // The page's own box for the stage; where the stage is the whole screen, the stage, or the cover standing in for it
    const stage =
      document.querySelector('.watch-stage') ??
      document.querySelector('[data-player-stage]') ??
      document.querySelector('[aria-busy] .aspect-video')
    const now = {
      bar: bar(),
      placeholder: skeleton !== null,
      top: stage === null ? null : stage.getBoundingClientRect().top,
    }
    const last = frames.at(-1)
    if (
      last === undefined
        ? now.placeholder
        : last.top !== now.top ||
          last.bar !== now.bar ||
          last.placeholder !== now.placeholder
    ) {
      frames.push({ t: Math.round(performance.now() - start), ...now })
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

/** One recorded opening against the rules above */
export const judgeOpening = (frames: OpenFrame[]) => {
  const drawn = frames.flatMap(({ bar, top }) =>
    top === null ? [] : [{ bar, top }]
  )
  const tops = drawn.map(({ top }) => top)
  return {
    barFlips: drawn.filter(({ bar }, i) => i > 0 && bar !== drawn[i - 1].bar)
      .length,
    stageMovePx: Math.round(Math.max(...tops) - Math.min(...tops)),
  }
}

/** Opens a song by `begin` and records it, the page's code held back until the placeholder has shown */
const opening = async (
  view: View,
  begin: (page: Page) => Promise<void>
): Promise<OpenFrame[]> => {
  const { close, page } = await open(view.surface, { serviceWorkers: 'block' })
  try {
    await page.route(/\/assets\/player-page-[^/]*\.js/u, async (route) => {
      await page
        .waitForSelector(PLACEHOLDER, { state: 'attached', timeout: 30_000 })
        .catch(() => null)
      await page.waitForTimeout(HOLD_MS)
      await route.continue()
    })
    await begin(page)
    await page.waitForSelector('[data-player-stage]', { timeout: 40_000 })
    await page.waitForTimeout(SETTLE_MS)
    const frames = await page.evaluate(() => window.__songOpen ?? [])
    if (!frames.some(({ placeholder }) => placeholder)) {
      throw new Error('the placeholder never came')
    }
    return frames
  } finally {
    await close()
  }
}

const run = async (
  view: View,
  { artifactDir, origin }: BenchContext
): Promise<Sample> => {
  const [home, cold] = await Promise.all([
    opening(view, async (page) => {
      await page.goto(`${origin}/`, { waitUntil: 'commit' })
      await pageAt(new URL(`${origin}/`)).ready(page)
      await page.evaluate(recordOpening, PLACEHOLDER)
      await page.waitForTimeout(100)
      await page.evaluate(() => {
        document.querySelector<HTMLAnchorElement>('a[href^="/v/"]')?.click()
      })
    }),
    opening(view, async (page) => {
      await page.addInitScript(recordOpening, PLACEHOLDER)
      await page.goto(`${origin}/v/${SONG}`, { waitUntil: 'commit' })
    }),
  ])
  const recorded = { 'cold load': cold, 'first song from Home': home }
  writeFileSync(
    path.join(artifactDir, 'frames.json'),
    JSON.stringify(recorded, null, 1)
  )
  const judged = Object.entries(recorded).map(([name, frames]) => ({
    name,
    ...judgeOpening(frames),
    frames,
  }))
  return {
    notes: judged
      .filter((o) => o.stageMovePx > 0 || o.barFlips > 0)
      .map(
        (o) =>
          `${o.name}: stage moved ${o.stageMovePx}px, ${o.barFlips} bar flips: ${o.frames
            .filter(({ top }) => top !== null)
            .map(
              ({ bar, placeholder, t, top }) =>
                `${t}ms ${placeholder ? 'placeholder' : 'page'} at ${top?.toFixed(1)}px, bar: ${bar === '' ? 'none' : bar}`
            )
            .join('; ')}`
      ),
    values: {
      barFlips: judged.reduce((sum, o) => sum + o.barFlips, 0),
      stageMovePx: Math.max(...judged.map((o) => o.stageMovePx)),
    },
  }
}

/** The first song of a session and a cold load, from the placeholder to the settled page, every frame */
export const songOpenAudit =
  (view: View) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`song opening audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        run(view, ctx)
          .then((sample) => ({ errors: [], samples: [sample] }))
          .catch((error: unknown) => ({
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

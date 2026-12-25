// The installed app's tab bar across page changes, frame by frame (WebKit, 390×844). Scrolling down zooms it small
// (globals.css › [data-tabbar-root]); a page change brings it back. The page change is a view transition, whose
// pictures of the old page lie over the live one, so a bar that grows during it is seen twice and jumps as they go.
//
// Four changes, each recorded from just before the tap for RECORD_MS: Home, scrolled, → You; back to Home, which
// returns to its scroll place; Home, scrolled, → Search; About, scrolled, → Back.
//
// Counted once per change:
// - movesInChange: the live bar's width changes between the tap and the end of the page change.
// - turnsBack: after the change, the width goes the other way at any frame (it only grows, or stays).
// - endsSmall: it isn't full size at the end of the recording.
//
// Then the tabs themselves, Home scrolled, three times You and back:
// - lostTaps: You, then Home QUICK_TAP_MS later, as a finger does it (raw touches: Playwright's own tap waits until
//   the page would take one, which hid that a view transition took none), doesn't end on Home.
// - tabFreezeMs: the longest the screen went without a frame after a tap on a tab, the median of the three.
//
// Rules on widths only, none on how far a frame moves, so a late frame on a loaded machine never fails them. A bar
// that didn't go small on the way in measured nothing: an error, not a pass.

import { writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page } from 'playwright'

import { PWA_PORTRAIT, open } from '../engines/browser'
import type { BenchContext, Sample } from '../types'
import { pageAt } from './layout'

const NOISE_PX = 0.5
const RECORD_MS = 1200
const LIMIT_MS = 60_000
/** Smaller than this share of its full width counts as small (globals.css › --tab-compact is 0.78) */
const SMALL = 0.9
const SCROLL_STEPS = 10
const SCROLL_STEP_PX = 60
/** A quick second tap: a page change was still being drawn */
const QUICK_TAP_MS = 100
const TAB_RUNS = 3

export const DOCK_NAV_FINDINGS = [
  'movesInChange',
  'turnsBack',
  'endsSmall',
  'lostTaps',
] as const
type DockRule = Exclude<(typeof DOCK_NAV_FINDINGS)[number], 'lostTaps'>

export interface DockFrame {
  /** Since the recording began, ms */
  t: number
  /** A page change is under way (html[data-nav]) */
  changing: boolean
  /** The live tab bar's drawn width */
  width: number
}

/** One recorded page change against the rules above; `full` is the bar's width at rest */
export const judgeDock = (
  frames: DockFrame[],
  full: number
): { rule: DockRule; note: string }[] => {
  const broken: { rule: DockRule; note: string }[] = []
  const [first] = frames
  const last = frames.at(-1)
  if (last === undefined) {
    return broken
  }
  const during = frames.filter((f) => f.changing)
  const moved = during.find((f) => Math.abs(f.width - first.width) > NOISE_PX)
  if (moved !== undefined) {
    broken.push({
      note: `${first.width.toFixed(1)} → ${moved.width.toFixed(1)}px at ${Math.round(moved.t)}ms, the page change still drawn`,
      rule: 'movesInChange',
    })
  }
  const back = frames.findIndex(
    (f, i) => i > 0 && f.width < frames[i - 1].width - NOISE_PX
  )
  if (back !== -1) {
    broken.push({
      note: `${frames[back - 1].width.toFixed(1)} → ${frames[back].width.toFixed(1)}px at ${Math.round(frames[back].t)}ms`,
      rule: 'turnsBack',
    })
  }
  if (last.width < full - NOISE_PX) {
    broken.push({
      note: `${last.width.toFixed(1)} of ${full.toFixed(1)}px`,
      rule: 'endsSmall',
    })
  }
  return broken
}

const barWidth = async (page: Page): Promise<number> =>
  await page
    .locator('[data-tab-nav]')
    .evaluate((el) => el.getBoundingClientRect().width)

const record = async (
  page: Page,
  act: () => Promise<void>
): Promise<DockFrame[]> => {
  const recording = page.evaluate(
    async (ms) =>
      // oxlint-disable-next-line promise/avoid-new -- settles when the recording ends
      await new Promise<DockFrame[]>((resolve) => {
        const frames: DockFrame[] = []
        const start = performance.now()
        const tick = () => {
          const t = performance.now() - start
          const bar = document.querySelector('[data-tab-nav]')
          if (bar !== null) {
            frames.push({
              changing: document.documentElement.dataset.nav !== undefined,
              t,
              width: bar.getBoundingClientRect().width,
            })
          }
          if (t < ms) {
            requestAnimationFrame(tick)
          } else {
            resolve(frames)
          }
        }
        requestAnimationFrame(tick)
      }),
    RECORD_MS
  )
  await page.waitForTimeout(60)
  await act()
  return await recording
}

/** Scrolls the page down in steps a finger could make, until the bar has gone small */
const scrollDown = async (page: Page, full: number) => {
  // The finger landing, which a page still held at its scroll place gives way to (src/lib/nav/scroll-memory.ts)
  await page.evaluate(() => window.dispatchEvent(new Event('touchstart')))
  for (let i = 0; i < SCROLL_STEPS; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- step after step
    await page.evaluate((top) => {
      document
        .querySelector('[data-scroll-top]')
        ?.scrollBy({ behavior: 'instant', top })
    }, SCROLL_STEP_PX)
    // oxlint-disable-next-line eslint/no-await-in-loop -- step after step
    await page.waitForTimeout(16)
  }
  await page.waitForTimeout(450)
  const width = await barWidth(page)
  if (width > full * SMALL) {
    throw new Error(
      `the tab bar didn't go small on ${page.url()}: ${width.toFixed(1)} of ${full.toFixed(1)}px`
    )
  }
}

const tapTab = async (page: Page, to: string) => {
  await page.locator(`[data-tab-nav] a[href="${to}"]`).tap()
}

const arrive = async (page: Page, pathname: string) => {
  await page.waitForFunction(
    (to) =>
      location.pathname === to &&
      document.documentElement.dataset.nav === undefined,
    pathname,
    { polling: 50, timeout: 15_000 }
  )
  await page.waitForTimeout(400)
}

/** A finger on the tab, whatever the page does with it */
const touchTab = async (page: Page, to: string) => {
  const box = await page.locator(`[data-tab-nav] a[href="${to}"]`).boundingBox()
  if (box === null) {
    throw new Error(`no tab for ${to} on ${page.url()}`)
  }
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
}

/** The longest gap between two frames in the 700ms after a tap on a tab */
const freezeOf = async (page: Page, to: string): Promise<number> => {
  const longest = page.evaluate(
    async () =>
      // oxlint-disable-next-line promise/avoid-new -- settles when the watch ends
      await new Promise<number>((resolve) => {
        const start = performance.now()
        let last = start
        let max = 0
        const tick = () => {
          const now = performance.now()
          max = Math.max(max, now - last)
          last = now
          if (now - start < 700) {
            requestAnimationFrame(tick)
          } else {
            resolve(max)
          }
        }
        requestAnimationFrame(tick)
      })
  )
  await touchTab(page, to)
  return await longest
}

/** The tabs under a finger: whether a quick second tap counts, and how long each change holds the screen */
const tabRuns = async (page: Page, full: number) => {
  let lostTaps = 0
  const freezes: { you: number; home: number }[] = []
  /* oxlint-disable eslint/no-await-in-loop -- one tap after the other */
  for (let i = 0; i < TAB_RUNS; i += 1) {
    await scrollDown(page, full)
    await touchTab(page, '/you')
    await page.waitForTimeout(QUICK_TAP_MS)
    await touchTab(page, '/')
    await page.waitForTimeout(1000)
    if (new URL(page.url()).pathname !== '/') {
      lostTaps += 1
      await tapTab(page, '/')
      await arrive(page, '/')
    }
    const you = await freezeOf(page, '/you')
    await arrive(page, '/you')
    const home = await freezeOf(page, '/')
    await arrive(page, '/')
    freezes.push({ home, you })
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const longest = freezes
    .map(({ home, you }) => Math.max(home, you))
    .toSorted((a, b) => a - b)
  return {
    freezes,
    lostTaps,
    tabFreezeMs: Math.round(longest[Math.floor(TAB_RUNS / 2)]),
  }
}

const run = async (origin: string, artifactDir: string): Promise<Sample> => {
  const { page, close } = await open(PWA_PORTRAIT.surface)
  try {
    await page.goto(`${origin}/`, { waitUntil: 'commit' })
    await pageAt(new URL(`${origin}/`)).ready(page)
    // Each page once first, so none of their code loads inside a recording
    for (const to of ['/you', '/search', '/']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      await tapTab(page, to)
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      await arrive(page, to)
    }
    const full = await barWidth(page)
    const recorded: Record<string, DockFrame[]> = {}

    await scrollDown(page, full)
    recorded['Home → You'] = await record(page, async () => {
      await tapTab(page, '/you')
    })
    recorded['You → Home, put back at its place'] = await record(
      page,
      async () => {
        await tapTab(page, '/')
      }
    )
    await scrollDown(page, full)
    recorded['Home → Search'] = await record(page, async () => {
      await tapTab(page, '/search')
    })
    await tapTab(page, '/you')
    await arrive(page, '/you')
    await page
      .locator('[data-page-content] a[href="/about"]:not([data-kept-hidden] *)')
      .tap()
    await arrive(page, '/about')
    await scrollDown(page, full)
    recorded['About → Back'] = await record(page, async () => {
      await page.evaluate(() => {
        history.back()
      })
    })

    await tapTab(page, '/')
    await arrive(page, '/')
    const { freezes, lostTaps, tabFreezeMs } = await tabRuns(page, full)

    writeFileSync(
      path.join(artifactDir, 'frames.json'),
      JSON.stringify({ freezes, full, recorded }, null, 1)
    )
    const values: Record<string, number> = Object.fromEntries(
      DOCK_NAV_FINDINGS.map((rule) => [rule, 0])
    )
    const notes: string[] = []
    for (const [name, frames] of Object.entries(recorded)) {
      for (const { rule, note } of judgeDock(frames, full)) {
        values[rule] += 1
        notes.push(`${name}: ${rule}: ${note}`)
      }
    }
    if (lostTaps > 0) {
      values.lostTaps = lostTaps
      notes.push(
        `lostTaps: Home tapped ${QUICK_TAP_MS}ms after You did nothing, ${lostTaps} of ${TAB_RUNS} times`
      )
    }
    notes.push(
      `freezes: ${freezes.map((f) => `You ${Math.round(f.you)}ms, Home ${Math.round(f.home)}ms`).join('; ')}`
    )
    return { notes, values: { ...values, tabFreezeMs } }
  } finally {
    await close()
  }
}

/** The tab bar across page changes in the installed app, every frame */
export const dockNavAudit = async (
  ctx: BenchContext
): Promise<{ samples: Sample[]; errors: string[] }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
  const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
    (resolve) => {
      timer = setTimeout(() => {
        resolve({
          errors: [`tab bar audit stuck for ${LIMIT_MS / 1000}s`],
          samples: [],
        })
      }, LIMIT_MS)
    }
  )
  try {
    return await Promise.race([
      run(ctx.origin, ctx.artifactDir)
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

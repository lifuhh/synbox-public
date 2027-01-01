// A first visit on a slow line, in desktop Chromium: whether anything on the page moves once it has been drawn.
//
// The other audits answer everything at once from this machine, so what comes late on a visitor's line is there in time
// here: until January 2027 the interface's font was asked for only when text was laid out, everything under Home's
// headline jumped up 28px when it came, and Home's gated score read 0.009 against a floor of 0.01.
//
// So the line is slow 4G, and two answers are late on top of it, whoever serves them: the web fonts and the similar
// songs, which bring the chips over the song page's list.
//
// A page counts once however much of it moves. The browser scores a shift by the area that moved times the distance, so
// a 20px jump of What's New scores 0.002 and Home's 28px 0.13: SEEN sits under both. Under it is a word making room on
// its own line. What is taken off the page (a row another song replaces) is scored as a move to nowhere, and left out.

import type { BrowserContext, Page, Request } from 'playwright'

import { open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'

const LIMIT_MS = 120_000
// A font the page asks for first is still in ahead of its first text (about 2 s in); one that text asks for is not
const FONT_LATE_MS = 600
// After the library's songs, which fill the list until these come
const SIMILAR_LATE_MS = 2500
const SEEN = 0.001
const PAGES = ['/', '/privacy', '/whats-new', '/v/6rG_irmOQsM']
const SLOW_4G = { down: 1.6e6 / 8, rtt: 150, up: 750e3 / 8 }
// Every late answer has been asked for within this of the page being drawn, and is itself drawn within DRAWN_MS
const ASKED_MS = 2000
const DRAWN_MS = 1000
const ANSWERED_MS = 20_000

const LATE = [
  { by: FONT_LATE_MS, url: /\.woff2(?:\?|$)/u },
  { by: SIMILAR_LATE_MS, url: /\/library\/similar\//u },
]

interface Shift {
  at: number
  moved: string[]
  value: number
}

declare global {
  interface Window {
    __shifts?: Shift[]
  }
}

// In the page, before its scripts
const watchShifts = () => {
  const shifts: Shift[] = []
  window.__shifts = shifts
  interface Source {
    node: Node | null
    previousRect: DOMRectReadOnly
    currentRect: DOMRectReadOnly
  }
  // LayoutShift is not in TypeScript's DOM types
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page, where nothing outside this function exists
  const isShift = (
    entry: PerformanceEntry
  ): entry is PerformanceEntry & { sources: Source[]; value: number } =>
    'value' in entry && 'sources' in entry
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries().filter(isShift)) {
      shifts.push({
        at: Math.round(entry.startTime),
        moved: entry.sources
          .filter(({ currentRect }) => currentRect.width > 0)
          .map(({ currentRect, node, previousRect }) => {
            const el = node instanceof Element ? node : node?.parentElement
            const from = `${Math.round(previousRect.x)},${Math.round(previousRect.y)}`
            const to = `${Math.round(currentRect.x)},${Math.round(currentRect.y)}`
            return `${el?.tagName.toLowerCase() ?? 'gone'} ${from} → ${to}`
          }),
        value: entry.value,
      })
    }
  }).observe({ buffered: true, type: 'layout-shift' })
}

/** Answers what LATE names late; `allIn` waits until each one asked for has come */
const holdBack = async (context: BrowserContext, page: Page) => {
  const count = { answered: 0, asked: 0 }
  const settled = (request: Request) => {
    count.answered += LATE.some(({ url }) => url.test(request.url())) ? 1 : 0
  }
  page.on('requestfinished', settled)
  page.on('requestfailed', settled)
  await Promise.all(
    LATE.map(async ({ by, url }) => {
      await context.route(url, async (route) => {
        count.asked += 1
        // oxlint-disable-next-line promise/avoid-new -- turns setTimeout into a promise
        await new Promise((resolve) => {
          setTimeout(resolve, by)
        })
        await route.fallback()
      })
    })
  )
  const allIn = async (where: string) => {
    const limit = Date.now() + ANSWERED_MS
    while (count.answered < count.asked) {
      if (Date.now() > limit) {
        throw new Error(
          `no sample: ${count.asked - count.answered} late answers never came on ${where}`
        )
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- waits for the last of them
      await page.waitForTimeout(100)
    }
    if (count.asked === 0) {
      throw new Error(`no sample: nothing was held back on ${where}`)
    }
  }
  return { allIn }
}

const visit = async (origin: string, surface: Surface, page_: string) => {
  // A route never sees what a service worker fetches
  const { context, page, close } = await open(surface, {
    serviceWorkers: 'block',
  })
  try {
    const held = await holdBack(context, page)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', {
      downloadThroughput: SLOW_4G.down,
      latency: SLOW_4G.rtt,
      offline: false,
      uploadThroughput: SLOW_4G.up,
    })
    await page.addInitScript(watchShifts)
    await page.goto(`${origin}${page_}`, { waitUntil: 'load' })
    // The app's own page, not index.html's words for a reader without scripts
    await page.waitForSelector('#root:not(:has(#static-home)) main', {
      timeout: 30_000,
    })
    await page.waitForTimeout(ASKED_MS)
    await held.allIn(page_)
    await page.waitForTimeout(DRAWN_MS)
    const shifts = await page.evaluate(() => window.__shifts ?? [])
    return {
      page: page_,
      seen: shifts.filter(
        ({ moved, value }) => value > SEEN && moved.length > 0
      ),
    }
  } finally {
    await close()
  }
}

const run = async (origin: string, surface: Surface): Promise<Sample> => {
  const visits = await Promise.all(
    PAGES.map(async (page) => await visit(origin, surface, page))
  )
  return {
    notes: visits.flatMap(({ page, seen }) =>
      seen.map(
        ({ at, moved, value }) =>
          `pagesMoved: ${page} at ${at}ms, ${value.toFixed(4)}: ${moved.join('; ')}`
      )
    ),
    values: {
      pagesMoved: visits.filter(({ seen }) => seen.length > 0).length,
    },
  }
}

/** How many pages move under a first visitor once they have been drawn */
export const firstLoadAudit =
  (surface: Surface) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`first load audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        run(ctx.origin, surface)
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

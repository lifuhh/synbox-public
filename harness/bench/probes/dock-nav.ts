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
// - pillJumps: the selected tab's pill doesn't slide to the tab tapped. It isn't there, isn't seen on the way
//   (PILL_FRAMES at least), turns back, or doesn't end on its tab. Its place is read against the bar, as at full size,
//   so the bar's own zoom isn't taken for it.
//
// Before them, each tab opened for the first time, its code already here, and Home again:
// - blankTabs: on some frame after the tab's page took over, its content isn't there whole: a placeholder in its place,
//   or less than WHOLE of what it shows at rest (its text's and pictures' opacity, summed), whatever lies over it
//   counted. Once per tab.
//
// Then the tabs themselves, Home scrolled, three times You and back:
// - lostTaps: You, then Home QUICK_TAP_MS later, as a finger does it (raw touches: Playwright's own tap waits until
//   the page would take one, which hid that a view transition took none), doesn't end on Home.
//   And You tapped as Home appears on Back from a song, twice: the page change still being drawn took that one too.
//   And You tapped with the Gallery's title behind the tab bar.
// - tabFreezeMs: the longest the screen went without a frame after a tap on a tab, the median of three rounds of You and Home.
//   A busy machine draws late too, so a tap over FREEZE_MS says something only when the page's main thread itself worked
//   for that long (engines/thread-clock.ts); any other round is made again, up to FREEZE_TRIES in all. A page that holds the
//   screen without working (a browser taking its pictures for a view transition) does it on every tap, so it never
//   gets its three: no sample, which fails as well.
//
// Each time Home must come back as it was left (lostPlaces, once per time): its own scroll, the charts' and the song in
// the middle of the Recommendations row.
//
// Last, what the app around the page does once another page has taken its place (wrongPage, once per case). It must
// answer to the page on screen, never to the one that was left, which an app that keeps a page behind another gets wrong:
// - You tapped while Home still glides down: the bars are back, and stay.
// - "/" pressed on You, which has no field: focus goes nowhere off screen.
// - Home tapped at its top, which refreshes it, then You: Home's spinner goes with Home.
// - A song opened from Home scrolled past its field, Back, Home scrolled to its top: the field shows.
// - Words typed in Home's field, then Enter: focus is on the Search page.
//
// Rules on widths only, none on how far a frame moves. A bar that didn't go small on the way in measured nothing: an
// error, not a pass.
//
// On a machine that draws late:
// - a recording lasts RECORD_MS of drawn time, a gap between two frames counting LATE_GAP_MS at most: 15 frames in 1.2 s
//   ended before the bar had begun to move (2026-12-26);
// - a pill that crossed over inside a stall (probes/motion.ts › `stallLimit`) was not seen, not a jump: the changes are
//   recorded again, REDOS times at most, and each judged on its first recording where no stall explains a fault;
// - what a tap should lead to is looked for until it is there, CATCH_UP_MS at most: a lost tap never gets there.

import { writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page } from 'playwright'

import { PWA_PORTRAIT, open } from '../engines/browser'
import {
  mainThreadByWork,
  watchThread,
  workBetween,
  workRange,
} from '../engines/thread-clock'
import type { ThreadClock } from '../engines/thread-clock'
import type { BenchContext, Sample } from '../types'
import { pageAt } from './layout'
import { REDOS, stallLimit } from './motion'

const NOISE_PX = 0.5
/** WebKit rounds a tab's box to half a pixel and the pill's to a third */
const PILL_LANDING_PX = 1
const RECORD_MS = 1200
const LATE_GAP_MS = 50
/** However few frames come, a recording ends */
const RECORD_MOST_MS = 8000
const CATCH_UP_MS = 6000
/** Places the pill is seen at between two tabs: a cross-fade has none, and a slide under load keeps a few of its 14 */
const PILL_FRAMES = 2
const LIMIT_MS = 150_000
/** A page's content counts as there from this opacity on */
const WHOLE = 0.95
/** Smaller than this share of its full width counts as small (globals.css › --tab-compact is 0.78) */
const SMALL = 0.9
const SCROLL_STEPS = 10
const SCROLL_STEP_PX = 60
/** A quick second tap: a page change was still being drawn */
const QUICK_TAP_MS = 100
const TAB_RUNS = 3
/** The budget of tabFreezeMs (budgets.json): a longer gap is looked into */
const FREEZE_MS = 100
const FREEZE_TRIES = 9
const SONG_RUNS = 2

export const DOCK_NAV_FINDINGS = [
  'movesInChange',
  'turnsBack',
  'endsSmall',
  'pillJumps',
  'blankTabs',
  'lostTaps',
  'lostPlaces',
  'wrongPage',
] as const
type DockRule = Exclude<
  (typeof DOCK_NAV_FINDINGS)[number],
  'blankTabs' | 'lostTaps' | 'lostPlaces' | 'wrongPage'
>

export interface DockFrame {
  /** Since the recording began, ms */
  t: number
  /** A page change is under way (html[data-nav]) */
  changing: boolean
  /** The live tab bar's drawn width */
  width: number
  /** The left edges of the selected tab's pill and of the tab itself, as shares of the bar; null when not there */
  pill: number | null
  tab: number | null
}

/** What is wrong with the pill's way in one recorded page change, or null; `full` is the bar's width at rest */
const judgePill = (frames: DockFrame[], full: number): string | null => {
  const end = frames.at(-1)?.tab
  const places = frames.flatMap((f) => (f.pill === null ? [] : [f.pill * full]))
  if (places.length === 0 || end === undefined || end === null) {
    return 'no pill, or no selected tab'
  }
  const [from] = places
  const to = end * full
  const way = Math.sign(to - from)
  const last = places.at(-1) ?? from
  if (Math.abs(last - to) > PILL_LANDING_PX) {
    return `ends at ${last.toFixed(1)}px, its tab at ${to.toFixed(1)}px`
  }
  const back = places.findIndex(
    (x, i) => i > 0 && (x - places[i - 1]) * way < -NOISE_PX
  )
  if (back !== -1) {
    return `turns back, ${places[back - 1].toFixed(1)} → ${places[back].toFixed(1)}px`
  }
  const between = new Set(
    places.filter(
      (x) => Math.abs(x - from) > NOISE_PX && Math.abs(x - last) > NOISE_PX
    )
  ).size
  return Math.abs(to - from) > PILL_LANDING_PX && between < PILL_FRAMES
    ? `seen at ${between} places between ${from.toFixed(1)} and ${to.toFixed(1)}px`
    : null
}

/**
 * The longest gap between two frames, over the stall limit, that a pill found at fault moved across; null when there is
 * none, or nothing is wrong with what was seen
 */
export const pillStall = (frames: DockFrame[], full: number): number | null => {
  if (judgePill(frames, full) === null) {
    return null
  }
  const limit = stallLimit(frames.map((f) => f.t))
  const gaps = frames.flatMap((f, i) => {
    const prev = frames[i - 1]
    return prev !== undefined &&
      prev.pill !== null &&
      f.pill !== null &&
      f.t - prev.t > limit &&
      Math.abs(f.pill - prev.pill) * full > NOISE_PX
      ? [f.t - prev.t]
      : []
  })
  return gaps.length === 0 ? null : Math.max(...gaps)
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
  const pill = judgePill(frames, full)
  if (pill !== null) {
    broken.push({ note: pill, rule: 'pillJumps' })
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
    async ({ lateGap, most, ms }) =>
      // oxlint-disable-next-line promise/avoid-new -- settles when the recording ends
      await new Promise<DockFrame[]>((resolve) => {
        const frames: DockFrame[] = []
        const start = performance.now()
        let last = 0
        let drawn = 0
        const tick = () => {
          const t = performance.now() - start
          drawn += Math.min(t - last, lateGap)
          last = t
          const bar = document.querySelector('[data-tab-nav]')
          if (bar !== null) {
            const box = bar.getBoundingClientRect()
            const [pill, tab] = ['[data-tab-pill]', '[aria-current]'].map(
              (part) => {
                const el = bar.querySelector(part)
                return el === null
                  ? null
                  : (el.getBoundingClientRect().left - box.left) / box.width
              }
            )
            frames.push({
              changing: document.documentElement.dataset.nav !== undefined,
              pill,
              t,
              tab,
              width: box.width,
            })
          }
          if (drawn < ms && t < most) {
            requestAnimationFrame(tick)
          } else {
            resolve(frames)
          }
        }
        requestAnimationFrame(tick)
      }),
    { lateGap: LATE_GAP_MS, most: RECORD_MOST_MS, ms: RECORD_MS }
  )
  await page.waitForTimeout(60)
  await act()
  return await recording
}

/** Whether `look` answers yes by CATCH_UP_MS */
const comesTrue = async (page: Page, look: () => Promise<boolean>) => {
  const deadline = performance.now() + CATCH_UP_MS
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one look after the other
    if (await look()) {
      return true
    }
    if (performance.now() > deadline) {
      return false
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one look after the other
    await page.waitForTimeout(100)
  }
}

const endsOn = async (page: Page, pathname: string) =>
  await page
    .waitForURL((url) => url.pathname === pathname, {
      timeout: CATCH_UP_MS,
      waitUntil: 'commit',
    })
    .then(() => true)
    .catch(() => false)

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

/** The tabs' pages are downloaded, as they are a few seconds into any visit */
const pagesHere = async (page: Page) => {
  await page.waitForFunction(
    (names) => {
      const urls = performance.getEntriesByType('resource').map((e) => e.name)
      return names.every((name) => urls.some((url) => url.includes(name)))
    },
    ['search-page', 'library-page', 'you-page'],
    { polling: 100, timeout: 30_000 }
  )
  await page.waitForTimeout(500)
}

/** What was missing of a tab's page on the worst frame of its first 400ms, or null: see blankTabs */
const blankOf = async (page: Page, to: string): Promise<string | null> => {
  const worst = page.evaluate(
    async ({ path: target, whole }) =>
      // oxlint-disable-next-line promise/avoid-new -- settles when the watch ends
      await new Promise<string | null>((resolve) => {
        // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside it is there
        const opacityOf = (el: Element | null) => {
          let o = 1
          for (let at = el; at !== null; at = at.parentElement) {
            o *= Number(getComputedStyle(at).opacity)
          }
          return o
        }
        let since = 0
        const frames: { at: number; seen: number; placeholder: boolean }[] = []
        const tick = () => {
          const now = performance.now()
          if (location.pathname === target) {
            since ||= now
            const veil = document.querySelector('[data-page-veil]')
            const through = veil === null ? 1 : 1 - opacityOf(veil)
            const drawn = [
              ...document.querySelectorAll(
                '[data-page-content] :is(h2, h3, p, span, a, button, input, img)'
              ),
            ].filter((el) => {
              const box = el.getBoundingClientRect()
              return (
                box.width >= 8 &&
                box.height >= 8 &&
                box.bottom > 0 &&
                box.top < innerHeight &&
                el.childElementCount === 0
              )
            })
            const placeholder =
              document.querySelector('[data-route-skeleton]') !== null
            frames.push({
              at: now - since,
              placeholder,
              seen: placeholder
                ? 0
                : through * drawn.reduce((sum, el) => sum + opacityOf(el), 0),
            })
          }
          if (since === 0 || now - since < 400) {
            requestAnimationFrame(tick)
          } else {
            // Against the page at rest, where some of it is dim too (the carousel's side slides)
            const rest = frames.at(-1)?.seen ?? 0
            const [least] = frames.toSorted((a, b) => a.seen - b.seen)
            const why = least.placeholder ? ' (a placeholder)' : ''
            const share = rest === 0 ? 0 : least.seen / rest
            resolve(
              share < whole
                ? `${Math.round(share * 100)}% there ${Math.round(least.at)}ms after it took over${why}`
                : null
            )
          }
        }
        requestAnimationFrame(tick)
      }),
    { path: to, whole: WHOLE }
  )
  await tapTab(page, to)
  return await worst
}

interface Freeze {
  /** The longest gap between two frames in the 700ms after the tap */
  ms: number
  /** What the page's main thread worked in it, at the least a slow core's time is worth; null where not known */
  worked: number | null
}

const freezeOf = async (
  page: Page,
  to: string,
  clock: ThreadClock | null
): Promise<Freeze> => {
  await clock?.read()
  const watching = page.evaluate(
    async () =>
      // oxlint-disable-next-line promise/avoid-new -- settles when the watch ends
      await new Promise<{ from: number; ms: number }>((resolve) => {
        const start = performance.now()
        let last = start
        let longest = { from: start, ms: 0 }
        const tick = () => {
          const now = performance.now()
          if (now - last > longest.ms) {
            longest = { from: last, ms: now - last }
          }
          last = now
          if (now - start < 700) {
            requestAnimationFrame(tick)
          } else {
            resolve({
              from: performance.timeOrigin + longest.from,
              ms: longest.ms,
            })
          }
        }
        requestAnimationFrame(tick)
      })
  )
  await touchTab(page, to)
  const { from, ms } = await watching
  const cores = workBetween((await clock?.read()) ?? [], from, from + ms)
  return { ms, worked: cores === null ? null : workRange(cores, ms).least }
}

/** Whether a tap says how long the page holds the screen: it was quick, or slow by the page's own work */
export const tells = ({ ms, worked }: Freeze): boolean =>
  ms <= FREEZE_MS || (worked !== null && worked > FREEZE_MS)

/** The page's main thread's clock; null where it can't be told from another page's */
const clockOf = async (page: Page): Promise<ThreadClock | null> => {
  const thread = await mainThreadByWork(page).catch(() => null)
  return thread === null ? null : watchThread(thread)
}

/** Where Home stands: its scroll, the charts', and the song in the middle of the Recommendations row. `move` first
 * takes the two lists off where a new Home starts */
const homePlaces = async (page: Page, move = false): Promise<string> => {
  const places = page.evaluate(async (moved) => {
    const [row, charts] = (
      [
        ['[data-bench=carousel-slide]', 'overflowX'],
        ['[data-bench=charts-row]', 'overflowY'],
      ] as const
    ).map(([item, side]) => {
      let box = document.querySelector(item)?.parentElement ?? null
      while (
        box !== null &&
        !['auto', 'scroll'].includes(getComputedStyle(box)[side])
      ) {
        box = box.parentElement
      }
      return box
    })
    const slides = [...document.querySelectorAll('[data-bench=carousel-slide]')]
    if (moved) {
      const step = slides[0].getBoundingClientRect().width
      row?.scrollBy({ behavior: 'instant', left: step * 3 })
      charts?.scrollBy({ behavior: 'instant', top: 700 })
      // The row settles on a song
      // oxlint-disable-next-line promise/avoid-new -- a pause
      await new Promise((resolve) => {
        setTimeout(resolve, 600)
      })
    }
    const view = row?.getBoundingClientRect()
    const middle = view === undefined ? 0 : view.left + view.width / 2
    const song = slides.find((slide) => {
      const box = slide.getBoundingClientRect()
      return box.left <= middle && box.right >= middle
    })
    return {
      charts: charts?.scrollTop,
      home: document.querySelector('[data-scroll-top]')?.scrollTop,
      song: song?.textContent.trim().slice(0, 20),
    }
  }, move)
  return JSON.stringify(await places)
}

/** What holds focus, when it is nothing on screen; null when it is */
const lostFocus = async (page: Page): Promise<string | null> =>
  await page.evaluate(() => {
    const active = document.activeElement
    if (active === null || active === document.body) {
      return 'nothing'
    }
    const box = active.getBoundingClientRect()
    const seen =
      active.checkVisibility() &&
      box.right > 0 &&
      box.left < innerWidth &&
      box.bottom > 0 &&
      box.top < innerHeight
    return seen ? null : `a hidden ${active.tagName.toLowerCase()}`
  })

/** Home at its top, its bars back at full size */
const homeTop = async (page: Page) => {
  await page.evaluate(() => {
    window.dispatchEvent(new Event('touchstart'))
    document
      .querySelector('[data-scroll-top]')
      ?.scrollTo({ behavior: 'instant', top: 0 })
  })
  await page.waitForTimeout(500)
}

/** How much of an element shows, with every box around it: 0 when it is not there */
const opacityOf = async (page: Page, selector: string): Promise<number> =>
  await page.evaluate((at) => {
    let el = document.querySelector(at)
    let shown = el?.checkVisibility() === true ? 1 : 0
    while (el !== null) {
      shown *= Number(getComputedStyle(el).opacity)
      el = el.parentElement
    }
    return shown
  }, selector)

/** From Home at its top: Home tapped, which refreshes it, and You while the spinner shows. Ends on Home */
const spinnerLeft = async (page: Page): Promise<boolean> => {
  await touchTab(page, '/')
  await page.waitForTimeout(QUICK_TAP_MS)
  await touchTab(page, '/you')
  await page.waitForFunction(
    () =>
      location.pathname === '/you' &&
      document.documentElement.dataset.nav === undefined,
    undefined,
    { polling: 50 }
  )
  await page.waitForTimeout(100)
  const left = (await opacityOf(page, '.page-refresh-spinner')) > 0
  await tapTab(page, '/')
  await arrive(page, '/')
  return left
}

/** From Home: how much of its field shows at its top, after a song opened from further down and Back */
const fieldAfterSong = async (page: Page): Promise<number> => {
  await page.evaluate(() => {
    document
      .querySelector('[data-scroll-top]')
      ?.scrollTo({ behavior: 'instant', top: 900 })
  })
  await page.waitForTimeout(300)
  await page
    .locator('[data-bench=charts-row]')
    .first()
    .evaluate((row: HTMLElement) => {
      row.click()
    })
  await page.waitForURL('**/v/*')
  await page.waitForTimeout(1000)
  await page.evaluate(() => {
    history.back()
  })
  await arrive(page, '/')
  await homeTop(page)
  const field = '[data-page-content] input[data-search-key]'
  await comesTrue(page, async () => (await opacityOf(page, field)) >= 1)
  return await opacityOf(page, field)
}

/** From Home: each case of the app answering to a page that was left */
const wrongPages = async (page: Page, full: number): Promise<string[]> => {
  const wrong: string[] = []
  await homeTop(page)
  await tapTab(page, '/you')
  await arrive(page, '/you')
  await page.keyboard.press('/')
  await page.waitForTimeout(200)
  const slash = await lostFocus(page)
  // You has no field, so focus on nothing is right
  if (slash !== null && slash !== 'nothing') {
    wrong.push(`"/" pressed on You: focus on ${slash}`)
  }
  await tapTab(page, '/')
  await arrive(page, '/')
  // The glide by script, a step a frame for as long as Home takes them: a browser's own could be over before the tap on
  // a busy machine
  await page.evaluate(() => {
    const box = document.querySelector('[data-scroll-top]')
    let steps = 60
    const step = () => {
      box?.scrollBy({ behavior: 'instant', top: 30 })
      steps -= 1
      if (steps > 0) {
        requestAnimationFrame(step)
      }
    }
    requestAnimationFrame(step)
  })
  await touchTab(page, '/you')
  await page.waitForTimeout(1800)
  if (
    !(await comesTrue(
      page,
      async () => (await barWidth(page)) >= full - NOISE_PX
    ))
  ) {
    const width = await barWidth(page)
    wrong.push(
      `You tapped while Home glided: the tab bar stays ${width.toFixed(1)} of ${full.toFixed(1)}px`
    )
  }
  await tapTab(page, '/')
  await arrive(page, '/')
  await homeTop(page)
  if (await spinnerLeft(page)) {
    wrong.push("You tapped while Home refreshed: Home's spinner stays over it")
  }
  const seen = await fieldAfterSong(page)
  if (seen < 1) {
    wrong.push(
      `Home at its top, Back from a song: its field shows at opacity ${seen}`
    )
  }
  const field = page
    .locator('[data-page-content] input[data-search-key]')
    .first()
  await field.tap()
  await field.pressSequentially('yoasobi')
  await page.keyboard.press('Enter')
  await arrive(page, '/search')
  const search = await lostFocus(page)
  if (search !== null) {
    wrong.push(`a search from Home: focus on ${search}`)
  }
  return wrong
}

/** You tapped with the Gallery's title scrolled behind the tab bar: whether the title took it */
const lostToTitle = async (page: Page): Promise<boolean> => {
  await page.evaluate(() => {
    window.dispatchEvent(new Event('touchstart'))
    const box = document.querySelector('[data-scroll-top]')
    const title = document.querySelector('#gallery-title')
    const bar = document.querySelector('[data-tab-nav]')
    if (box === null || title === null || bar === null) {
      throw new Error('no Gallery title over a tab bar')
    }
    // From the top, where the title isn't stuck under the top bar
    box.scrollTo({ behavior: 'instant', top: 0 })
    const [from, to] = [title, bar].map((el) => {
      const { height, top } = el.getBoundingClientRect()
      return top + height / 2
    })
    box.scrollBy({ behavior: 'instant', top: from - to })
  })
  await page.waitForTimeout(500)
  await touchTab(page, '/you')
  const lost = !(await endsOn(page, '/you'))
  if (!lost) {
    await arrive(page, '/you')
    await tapTab(page, '/')
    await arrive(page, '/')
  }
  return lost
}

/** Back from a song, You tapped as Home appears: how many of the taps did nothing */
const lostAfterSong = async (page: Page): Promise<number> => {
  let lost = 0
  // Where You is, asked before: a tap that first looks for it can come after the page change on a busy machine
  const you = await page.locator(`[data-tab-nav] a[href="/you"]`).boundingBox()
  if (you === null) {
    throw new Error('no You tab on Home')
  }
  /* oxlint-disable eslint/no-await-in-loop -- one song after the other */
  for (let i = 0; i < SONG_RUNS; i += 1) {
    await page
      .locator('[data-bench=charts-row]')
      .first()
      .evaluate((row: HTMLElement) => {
        row.click()
      })
    await page.waitForURL('**/v/*')
    await page.waitForTimeout(1500)
    await page.evaluate(() => {
      history.back()
    })
    await page.waitForFunction(
      () =>
        location.pathname === '/' &&
        document.querySelector('[data-bench=carousel]')?.checkVisibility() ===
          true &&
        document.querySelector('[data-tab-nav] a[href="/you"]') !== null
    )
    await page.touchscreen.tap(you.x + you.width / 2, you.y + you.height / 2)
    if (!(await endsOn(page, '/you'))) {
      lost += 1
      await tapTab(page, '/you')
    }
    await arrive(page, '/you')
    await tapTab(page, '/')
    await arrive(page, '/')
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return lost
}

/** From Home: You, then Home again, and how long each held the screen */
const thereAndBack = async (page: Page, clock: ThreadClock | null) => {
  const you = await freezeOf(page, '/you', clock)
  await arrive(page, '/you')
  const home = await freezeOf(page, '/', clock)
  await arrive(page, '/')
  return { home, you }
}

const freezeText = (freezes: { you: Freeze; home: Freeze }[]) => {
  const of = ({ ms, worked }: Freeze) =>
    `${Math.round(ms)}ms${ms <= FREEZE_MS || worked === null ? '' : ` (${Math.round(worked)} of work)`}`
  return freezes
    .map(({ home, you }) => `You ${of(you)}, Home ${of(home)}`)
    .join('; ')
}

/** The tabs under a finger: whether a quick second tap counts, and how long each change holds the screen */
const tabRuns = async (page: Page, full: number, clock: ThreadClock | null) => {
  let lostTaps = 0
  const lostPlaces: string[] = []
  const freezes: { you: Freeze; home: Freeze }[] = []
  /* oxlint-disable eslint/no-await-in-loop -- one tap after the other */
  for (let i = 0; i < TAB_RUNS; i += 1) {
    await scrollDown(page, full)
    await touchTab(page, '/you')
    await page.waitForTimeout(QUICK_TAP_MS)
    await touchTab(page, '/')
    await page.waitForTimeout(1000)
    if (!(await endsOn(page, '/'))) {
      lostTaps += 1
      await tapTab(page, '/')
      await arrive(page, '/')
    }
    const left = await homePlaces(page, true)
    freezes.push(await thereAndBack(page, clock))
    const back = await homePlaces(page)
    if (back !== left) {
      lostPlaces.push(`left at ${left}, came back at ${back}`)
    }
  }
  // Both taps of a round must tell
  const telling = () =>
    freezes.filter(({ home, you }) => tells(home) && tells(you))
  while (telling().length < TAB_RUNS && freezes.length < FREEZE_TRIES) {
    freezes.push(await thereAndBack(page, clock))
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const told = telling()
  if (told.length < TAB_RUNS) {
    throw new Error(
      `machine stalled, or a tab holds the screen without working: over ${FREEZE_MS}ms without a frame in ${freezes.length - told.length} of ${freezes.length} rounds (${freezeText(freezes)})`
    )
  }
  const longest = told
    .slice(0, TAB_RUNS)
    .map(({ home, you }) => Math.max(home.ms, you.ms))
    .toSorted((a, b) => a - b)
  return {
    freezes,
    lostPlaces,
    lostTaps,
    tabFreezeMs: Math.round(longest[Math.floor(TAB_RUNS / 2)]),
  }
}

/** The four page changes, each recorded; from Home at its top to You */
const recordChanges = async (page: Page, full: number) => {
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
  return recorded
}

/** Each change's first recording where no stall hid the pill's way */
const changesSeen = async (page: Page, full: number) => {
  const seen: Record<string, DockFrame[]> = {}
  const stalls: string[] = []
  /* oxlint-disable eslint/no-await-in-loop -- one attempt after the other */
  for (let attempt = 0; attempt <= REDOS; attempt += 1) {
    const recorded = await recordChanges(page, full)
    await arrive(page, '/you')
    await tapTab(page, '/')
    await arrive(page, '/')
    const hidden = Object.entries(recorded).flatMap(([name, frames]) => {
      const gap = pillStall(frames, full)
      // A fault on frames that came on time counts, whichever recording it is in
      if (
        gap === null &&
        (!(name in seen) || judgeDock(frames, full).length > 0)
      ) {
        seen[name] = frames
      }
      return gap === null || name in seen
        ? []
        : [`${name}: a ${Math.round(gap)}ms frame gap hid the pill's way`]
    })
    if (hidden.length === 0) {
      return { recorded: seen, stalls }
    }
    stalls.push(...hidden.map((h) => `${h}, attempt ${attempt + 1}`))
    await homeTop(page)
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new Error(`machine stalled: ${stalls.at(-1) ?? 'unknown'}`)
}

const run = async (origin: string, artifactDir: string): Promise<Sample> => {
  const { page, close } = await open(PWA_PORTRAIT.surface)
  let clock: ThreadClock | null = null
  try {
    await page.goto(`${origin}/`, { waitUntil: 'commit' })
    await pageAt(new URL(`${origin}/`)).ready(page)
    await pagesHere(page)
    const blank: string[] = []
    // Each page once first, so none of their code loads inside a recording
    for (const to of ['/you', '/library', '/search', '/']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      const missing = await blankOf(page, to)
      if (missing !== null) {
        blank.push(`${to}: ${missing}`)
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      await arrive(page, to)
    }
    const full = await barWidth(page)
    clock = await clockOf(page)
    const { recorded, stalls } = await changesSeen(page, full)
    const { freezes, lostPlaces, lostTaps, tabFreezeMs } = await tabRuns(
      page,
      full,
      clock
    )
    const toTitle = await lostToTitle(page)
    await homeTop(page)
    const afterSong = await lostAfterSong(page)
    const wrong = await wrongPages(page, full)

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
    values.lostTaps = lostTaps + afterSong + Number(toTitle)
    if (toTitle) {
      notes.push("lostTaps: You tapped over the Gallery's title did nothing")
    }
    if (afterSong > 0) {
      notes.push(
        `lostTaps: You tapped as Home appeared, Back from a song, did nothing ${afterSong} of ${SONG_RUNS} times`
      )
    }
    if (lostTaps > 0) {
      notes.push(
        `lostTaps: Home tapped ${QUICK_TAP_MS}ms after You did nothing, ${lostTaps} of ${TAB_RUNS} times`
      )
    }
    values.blankTabs = blank.length
    values.lostPlaces = lostPlaces.length
    values.wrongPage = wrong.length
    notes.push(
      ...blank.map((note) => `blankTabs: ${note}`),
      ...lostPlaces.map((note) => `lostPlaces: ${note}`),
      ...wrong.map((note) => `wrongPage: ${note}`),
      ...stalls.map((note) => `recorded again: ${note}`),
      `freezes: ${freezeText(freezes)}`
    )
    return { notes, values: { ...values, tabFreezeMs } }
  } finally {
    clock?.stop()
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

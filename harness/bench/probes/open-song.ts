// Opening a song in the installed app (WebKit): from Home's cards and from the mini bar, then the phone turned on its
// side and back, Full Screen and its end, the song's page reloaded, and a song opened by its link.
//
// The rows under the song (Up Next, the shelves) are about a third of the player page and mostly below the screen.
// Built with the rest of it, they doubled the time to the page's first frame, so they come once the opening is over,
// and only then: a page already open never loses them again.
//
// Counted:
// - rowsEarly: openings (three cards, the mini bar) on which the rows were built while the page change was still
//   drawing: its view transition, the veil that fades off it, or the grow out of the bar.
// - rowsMissing: an opening, a reload or a link whose rows never came.
// - rowsBlink: the phone turned back upright, or Full Screen ended, and the page showed a frame without its rows.
// - growsAgain: the same two on a song opened from the mini bar, and its video flew up from the bar once more.
//
// Reported, never judged, as a busy machine's times are the machine's: the first frame that shows the player and the
// longest wait between two frames (middle of the openings from a card), and the first paint of a second launch.

import type { Page } from 'playwright'

import { open, PWA_PORTRAIT, VIEWPORTS } from '../engines/browser'
import type { BenchContext, Sample } from '../types'

const LIMIT_MS = 90_000
const CARDS = 3
const ROWS_WAIT_MS = 8000
/** After the rows: nothing of the opening is still under way */
const REST_MS = 800
/** The player waits this long upright before it swaps the page back (use-landscape-lock.ts › UPRIGHT_SETTLE_MS), twice */
const TURN_MS = 1500
/** Bare stage, upright and in Full Screen: a pointer there shows the controls (layout.ts › FULL_SCREEN_POINT) */
const STAGE_POINT = { x: 200, y: 160 }

export const OPEN_SONG_FINDINGS = [
  'rowsEarly',
  'rowsMissing',
  'rowsBlink',
  'growsAgain',
] as const

/** One frame: when, whether the player and the page under it are there, its rows' links, and whether the opening still
 * draws: its view transition, the veil fading off it, or the grow, which shows the mini bar's stand-in until it is
 * over */
interface Frame {
  at: number
  below: boolean
  stage: boolean
  rows: number
  opening: boolean
  growing: boolean
}

declare global {
  interface Window {
    __openSong?: { frames: Frame[]; from: number }
  }
}

const watchFrames = () => {
  const seen: NonNullable<Window['__openSong']> = { frames: [], from: 0 }
  window.__openSong = seen
  const tick = () => {
    if (seen.from > 0) {
      const below = document.querySelector('.watch-below')
      const growing =
        document.querySelector<HTMLElement>('[data-minimise-ghost]')?.style
          .visibility === 'visible'
      seen.frames.push({
        at: performance.now() - seen.from,
        below: below !== null,
        growing,
        opening:
          growing ||
          document.documentElement.dataset.nav !== undefined ||
          (document.querySelector('[data-page-veil]')?.getAnimations().length ??
            0) > 0,
        rows: below?.querySelectorAll('a[href^="/v/"]').length ?? 0,
        stage: document.querySelector('.watch-stage') !== null,
      })
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

/** `selector` pressed by script: the opening is judged here, not the tap (row-tap.ts) */
const press = async (page: Page, selector: string) => {
  await page.evaluate((target) => {
    const link = document.querySelector(target)
    if (!(link instanceof HTMLElement)) {
      throw new TypeError(`nothing to press: ${target}`)
    }
    window.__openSong = Object.assign(window.__openSong ?? { frames: [] }, {
      frames: [],
      from: performance.now(),
    })
    link.click()
  }, selector)
}

const rowsCame = async (page: Page) => {
  try {
    await page.waitForFunction(
      () => document.querySelector('.watch-below a[href^="/v/"]') !== null,
      undefined,
      { timeout: ROWS_WAIT_MS }
    )
    return true
  } catch {
    return false
  }
}

const framesSeen = async (page: Page) =>
  await page.evaluate(() => window.__openSong?.frames ?? [])

const middle = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0

const run = async (origin: string): Promise<Sample> => {
  const { page, close } = await open(PWA_PORTRAIT.surface)
  const notes: string[] = []
  const values = { growsAgain: 0, rowsBlink: 0, rowsEarly: 0, rowsMissing: 0 }
  const firstFrames: number[] = []
  const holds: number[] = []

  const opened = async (what: string) => {
    if (!(await rowsCame(page))) {
      values.rowsMissing += 1
      notes.push(
        `rowsMissing: ${what}, no rows under the song in ${ROWS_WAIT_MS / 1000}s`
      )
    }
    await page.waitForTimeout(REST_MS)
    const frames = await framesSeen(page)
    const shown = frames.find((frame) => frame.stage)
    if (shown === undefined) {
      throw new Error(`no sample: ${what} never showed the player page`)
    }
    const early = frames.find((frame) => frame.opening && frame.rows > 0)
    if (early !== undefined) {
      values.rowsEarly += 1
      notes.push(
        `rowsEarly: ${what}, ${early.rows} links under the song at ${Math.round(early.at)}ms, the opening still drawing`
      )
    }
    return { frames, shown }
  }
  /** The page under the video built again while the song stays open, by `back` */
  const returned = async (what: string, back: () => Promise<void>) => {
    await page.waitForFunction(
      () => document.querySelector('.watch-below') === null
    )
    await page.waitForTimeout(REST_MS)
    await page.evaluate(() => {
      if (window.__openSong !== undefined) {
        window.__openSong.frames = []
      }
    })
    await back()
    await page.waitForSelector('.watch-below')
    await page.waitForTimeout(TURN_MS)
    const frames = await framesSeen(page)
    const bare = frames.filter(
      (frame) => frame.below && frame.rows === 0
    ).length
    if (bare > 0) {
      values.rowsBlink += 1
      notes.push(
        `rowsBlink: ${what}, ${bare} frames without the rows under the song`
      )
    }
    const grown = frames.filter((frame) => frame.growing).length
    if (grown > 0) {
      values.growsAgain += 1
      notes.push(
        `growsAgain: ${what}, the video flew up from the mini bar again for ${grown} frames`
      )
    }
  }
  const pressControl = async (name: string) => {
    await page
      .locator('[data-player-stage]')
      .hover({ force: true, position: STAGE_POINT })
    await page.getByRole('button', { exact: true, name }).click()
  }
  const home = async () => {
    await page.goBack()
    await page.waitForSelector('[data-bench=carousel-slide]')
    await page.waitForTimeout(REST_MS)
  }

  try {
    await page.addInitScript(watchFrames)
    await page.goto(`${origin}/`, { waitUntil: 'load' })
    await page.waitForSelector('[data-bench=carousel-slide]')
    await page.waitForTimeout(REST_MS)
    const songs = await page.evaluate(() => [
      ...new Set(
        [...document.querySelectorAll('[data-bench=carousel-slide]')].map(
          (slide) => slide.getAttribute('href')
        )
      ),
    ])
    for (const song of songs.slice(0, CARDS)) {
      // oxlint-disable-next-line no-await-in-loop -- one song after another
      await press(page, `[data-bench=carousel-slide][href="${song}"]`)
      // oxlint-disable-next-line no-await-in-loop -- as above
      const { frames, shown } = await opened(`${song} from its card`)
      firstFrames.push(shown.at)
      holds.push(
        Math.max(
          ...frames.map((frame, index) =>
            index === 0 ? frame.at : frame.at - frames[index - 1].at
          )
        )
      )
      // oxlint-disable-next-line no-await-in-loop -- as above
      await home()
    }

    await press(page, '[data-resume-box] a[href^="/v/"]')
    await opened('the song in the mini bar')

    await page.setViewportSize(VIEWPORTS.landscape)
    await returned('turned back upright', async () => {
      await page.setViewportSize(VIEWPORTS.portrait)
    })
    await pressControl('Fullscreen')
    await returned('Full Screen ended', async () => {
      await pressControl('Exit Fullscreen')
    })

    const loaded = async (what: string) => {
      if (!(await rowsCame(page))) {
        values.rowsMissing += 1
        notes.push(`rowsMissing: ${what}, no rows under the song`)
      }
    }
    await page.reload({ waitUntil: 'load' })
    await loaded('the song’s page reloaded')

    const launches: number[] = []
    for (let launch = 0; launch < 3; launch += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one launch after another
      await page.goto(`${origin}/`, { waitUntil: 'load' })
      // oxlint-disable-next-line no-await-in-loop -- as above
      await page.waitForTimeout(REST_MS)
      launches.push(
        // oxlint-disable-next-line no-await-in-loop -- as above
        await page.evaluate(
          () =>
            performance.getEntriesByName('first-contentful-paint')[0]
              ?.startTime ?? 0
        )
      )
    }
    // From Home, so the link loads its page rather than reloading the one there
    await page.goto(`${origin}${songs[0]}`, { waitUntil: 'load' })
    await loaded(`${songs[0]} opened by its link`)
    return {
      notes,
      values: {
        ...values,
        firstFrameMs: Math.round(middle(firstFrames)),
        launchPaintMs: Math.round(middle(launches)),
        longestHoldMs: Math.round(middle(holds)),
      },
    }
  } finally {
    await close()
  }
}

/** A song opened from a card and from the mini bar: its rows come once the opening is over, and stay */
export const openSongAudit = async (
  ctx: BenchContext
): Promise<{ samples: Sample[]; errors: string[] }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
  const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
    (resolve) => {
      timer = setTimeout(() => {
        resolve({
          errors: [`open song audit stuck for ${LIMIT_MS / 1000}s`],
          samples: [],
        })
      }, LIMIT_MS)
    }
  )
  try {
    return await Promise.race([
      run(ctx.origin)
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

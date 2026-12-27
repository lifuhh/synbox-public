// A new version of the app arriving while a song is under way, in the installed app (WebKit, 390×844) with its real
// service worker. A waiting version is swapped in by loading the page (src/lib/pwa.ts), and a load takes the player
// with it.
//
// A deploy is the same build with one more line in sw.js: to the browser that is a new worker, which installs and
// waits, as after a release. YouTube is the stand-in (engines/fake-youtube.ts), so songs start, end and hand over on
// cue.
//
// - songsCut: the page loaded anew with a song playing, or with the next one on its way. Four cases: a song in the
//   mini bar and a tab tapped; the top bar tapped at the top of a page; a song ending in the mini bar and a tab tapped
//   before the next one plays; a song ending on the player page, which opens the next by itself.
// - updatesMissed: the song paused and a tab tapped, but the waiting version did not load. A version held back while
//   songs play has to go in at the first chance after.
// - songsLost: after that load, the mini bar without its song, or the song played from there starting somewhere else.

import type { Page } from 'playwright'

import { PWA_PORTRAIT, open } from '../engines/browser'
import { fakeYouTube } from '../engines/fake-youtube'
import { benchOrigins } from '../replay'
import type { BenchContext, Sample } from '../types'
import { pageAt } from './layout'

const LIMIT_MS = 90_000
const WAIT_MS = 15_000
/** Longer than a swap takes: a waiting version activates in well under a second */
const SWAP_MS = 1500
/** How far from its end the song is paused, and how far off it may come back */
const LEFT_SEC = 120
const SLACK_SEC = 3

export const UPDATE_SONG_FINDINGS = [
  'songsCut',
  'updatesMissed',
  'songsLost',
] as const

/** The bench server's site with a deploy at will: each one changes sw.js by a line */
const deployable = (origin: string) => {
  let version = 0
  const front = Bun.serve({
    fetch: async (req) => {
      const { pathname, search } = new URL(req.url)
      const answer = await fetch(`${origin}${pathname}${search}`, {
        headers: { accept: req.headers.get('accept') ?? '*/*' },
        method: req.method,
      })
      const headers = new Headers(answer.headers)
      headers.delete('content-encoding')
      headers.delete('content-length')
      const body =
        pathname === '/sw.js'
          ? `${await answer.text()}\n// deploy ${version}`
          : await answer.arrayBuffer()
      return new Response(answer.status === 204 ? null : body, {
        headers,
        status: answer.status,
      })
    },
    port: 0,
  })
  const at = `http://localhost:${front.port}`
  benchOrigins.add(at)
  return {
    deploy: () => {
      version += 1
    },
    origin: at,
    stop: () => {
      benchOrigins.delete(at)
      void front.stop(true)
    },
  }
}

declare global {
  interface Window {
    /** The app registered its service worker on this load */
    __swWatched?: boolean
  }
}

const touch = async (page: Page, selector: string) => {
  const box = await page.locator(selector).first().boundingBox()
  if (box === null) {
    throw new Error(`nothing to tap at ${selector} on ${page.url()}`)
  }
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
}
const tab = (to: string) => `[data-tab-nav] a[href="${to}"]`

const song = async (page: Page) =>
  await page.evaluate(() => window.__yt.state())
const playing = async (page: Page, want = true) => {
  await page
    .waitForFunction((on) => window.__yt.state()?.playing === on, want, {
      polling: 50,
      timeout: WAIT_MS,
    })
    .catch(() => {
      throw new Error(
        `the song never ${want ? 'played' : 'paused'} on ${page.url()}`
      )
    })
}
const nearEnd = async (page: Page, sec: number) => {
  await page.evaluate((left) => {
    window.__yt.nearEnd(left)
  }, sec)
}

/** The state of the worker in that place: `active` (serving) or `waiting` (a new version, downloaded) */
const worker = async (page: Page, place: 'active' | 'waiting') =>
  await page.evaluate(async (where) => {
    const registration = await navigator.serviceWorker.getRegistration()
    return registration?.[where]?.state
  }, place)
const workerIn = async (page: Page, place: 'active' | 'waiting') => {
  for (const until = Date.now() + 2 * WAIT_MS; ;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one look after the other
    const state = await worker(page, place)
    if (state === 'activated' || state === 'installed') {
      return
    }
    if (Date.now() > until) {
      throw new Error(`no ${place} service worker on ${page.url()}`)
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one look after the other
    await page.waitForTimeout(100)
  }
}

/** A deploy, downloaded and waiting (one that waits from the case before still does), and this load marked */
const updateWaits = async (page: Page, deploy: () => void) => {
  if ((await worker(page, 'waiting')) === undefined) {
    deploy()
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      await registration?.update()
    })
    await workerIn(page, 'waiting')
  }
  // The app watches its worker only once its first screen is in (src/lib/pwa.ts), and then hears of one that waits
  // a moment later
  await page.waitForFunction(() => window.__swWatched === true, null, {
    polling: 100,
    timeout: WAIT_MS,
  })
  await page.waitForTimeout(500)
  await page.evaluate(() => {
    document.documentElement.dataset.benchLoad = ''
  })
}
const sameLoad = async (page: Page): Promise<boolean> => {
  await page.waitForTimeout(SWAP_MS)
  await page.waitForLoadState('load')
  return await page.evaluate(
    () => document.documentElement.dataset.benchLoad !== undefined
  )
}

const run = async (origin: string): Promise<Sample> => {
  const site = deployable(origin)
  const { page, close } = await open(PWA_PORTRAIT.surface)
  const notes: string[] = []
  const values = { songsCut: 0, songsLost: 0, updatesMissed: 0 }

  const home = async () => {
    await page.goto(`${site.origin}/`)
    await pageAt(new URL(`${site.origin}/`)).ready(page)
  }
  /** A gallery song playing on its page, or in the mini bar on Home or You */
  const songOn = async (where: 'player' | '/' | '/you') => {
    await home()
    await page
      .locator('[data-bench=gallery] ul > li a[href^="/v/"]')
      .first()
      .tap()
    await playing(page)
    if (where !== 'player') {
      await page.evaluate(() => {
        history.back()
      })
      await page.waitForSelector('[data-resume-box]', { timeout: WAIT_MS })
      if (where !== '/') {
        await touch(page, tab(where))
        await page.waitForTimeout(500)
      }
      await playing(page)
    }
    await updateWaits(page, site.deploy)
  }
  const uncut = async (what: string) => {
    if (!(await sameLoad(page))) {
      values.songsCut += 1
      notes.push(`songsCut: ${what}`)
    }
  }

  try {
    await fakeYouTube(page)
    await page.addInitScript(() => {
      const { serviceWorker } = navigator
      const register = serviceWorker.register.bind(serviceWorker)
      serviceWorker.register = async (...args) => {
        const registration = await register(...args)
        window.__swWatched = true
        return registration
      }
    })
    await home()
    // The first visit installs the worker; only on a page it serves is a later one an update
    await workerIn(page, 'active')

    await songOn('/')
    await touch(page, tab('/you'))
    await uncut('a song in the mini bar, a tab tapped')

    // On You, which is at its top; Home comes back where it was left
    await songOn('/you')
    await page.touchscreen.tap(195, 70)
    await uncut('a song in the mini bar, the top bar tapped at the top')

    await songOn('/')
    const ending = await song(page)
    await nearEnd(page, 1.5)
    await page.waitForFunction(
      (videoId) => window.__yt.state()?.videoId !== videoId,
      ending?.videoId,
      { polling: 10, timeout: WAIT_MS }
    )
    await touch(page, tab('/you'))
    await uncut('the next song on its way in the mini bar, a tab tapped')

    await songOn('player')
    await nearEnd(page, 1.5)
    await page.waitForTimeout(1000)
    await uncut('a song ending on the player page, which opens the next')

    await songOn('/')
    await nearEnd(page, LEFT_SEC)
    await page.locator('[data-resume-box] button[aria-label="Pause"]').tap()
    await playing(page, false)
    const left = await song(page)
    await page.waitForTimeout(500)
    await touch(page, tab('/you'))
    if (await sameLoad(page)) {
      values.updatesMissed += 1
      notes.push('updatesMissed: the song paused, a tab tapped')
    }
    const play = page.locator('[data-resume-box] button[aria-label="Play"]')
    // How soon Play answers is not what this counts: on a busy machine a press has waited 4s for the page (2026-12-27)
    let lost: string | null = 'no song to play in the mini bar after the update'
    try {
      await play.tap({ timeout: WAIT_MS })
      lost = 'Play pressed in the mini bar, and the song never played'
      await playing(page)
      const back = await song(page)
      const same = back?.videoId === left?.videoId
      // Where it began, not where it is: a page that stalls right after has played on by the time it is read
      const off = Math.abs((back?.began ?? 0) - (left?.time ?? 0))
      lost =
        same && off <= SLACK_SEC
          ? null
          : `${same ? 'the same song' : 'another song'}, ${Math.round(off)}s from where it was paused`
    } catch {
      // What it had come to by then stands
    }
    if (lost !== null) {
      values.songsLost += 1
      notes.push(`songsLost: ${lost}`)
    }
    return { notes, values }
  } finally {
    await close()
    site.stop()
  }
}

/** An app update and the song under way: never cut off, never lost, and the update still gets in */
export const updateSongAudit = async (
  ctx: BenchContext
): Promise<{ samples: Sample[]; errors: string[] }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
  const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
    (resolve) => {
      timer = setTimeout(() => {
        resolve({
          errors: [`update audit stuck for ${LIMIT_MS / 1000}s`],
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

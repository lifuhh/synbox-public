// The main user flows against a real deployed copy of the app (a deploy preview of staging, or https://synbox.io),
// with the real backends behind it: the check that "everything still works as normal", which `check` can't make on
// recorded data. Read-only by construction: every write the app would send to Synbox's own services (the auth
// Worker behind /api, api.synbox.io, Appwrite, the lookup and generation services, Sentry) is answered here at the
// network layer, and one that isn't on the list below is blocked and fails the run.
//
//   bun harness/smoke.ts <url> [--song <id>]   e.g. https://deploy-preview-335--synbox.netlify.app or https://synbox.io
//   bun harness/smoke.ts --local [--song <id>] a production build of this checkout, served by Netlify's own local
//                                              runtime (harness/local-site.ts): the same flows, no build minutes,
//                                              with the lookup service's reads replayed (bench/replay.ts)
//
// One line per flow, `smoke PASS|FAIL`, exit 0 or 1, and a report in the main checkout's
// .reports/YYYY-MM-DD-smoke-<host>/ (index.html, result.json, a screenshot of each failed flow). About 40 seconds
// (2026-10-24): the three views run side by side. The songs are picked from the live data at run time; `--song`
// names the library song instead. What each flow checks: harness/README.md › "On a deployed copy".

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import type { BrowserContext, Page, Route } from 'playwright'

import { SECURITY_HEADERS } from '../netlify/security-headers'
import { playlistSchema } from '../src/lib/youtube/api'
import { formatYoutubeChartsResponse } from '../src/utils'
import {
  ALL_VIEWS,
  closeBrowsers,
  mark,
  open,
  replayFonts,
} from './bench/engines/browser'
import type { Opened, View } from './bench/engines/browser'
import { isRecord } from './bench/json'
import { liveLookup } from './bench/replay'
import { repoAt, storeDir } from './bench/store'
import { serveLocalSite } from './local-site'

// The YouTube Top 100 Songs Japan chart, the one the home page and chart songs read (src/lib/youtube/api.ts)
const CHART = 'PL4fGSI1pDJn4-UIb6RKHdxam-oAUULIGB'
// Public videos that are not songs, for "Not on Synbox": the first that is in neither the chart nor the library
const NOT_SONGS = ['jNQXAC9IVRw', 'aqz-KE-bpKQ']
const FLOW_LIMIT_MS = 90_000
// Words in titles that name no song: a search for them proves nothing about the song picked
const NOISE = new Set(
  [
    'the',
    'first',
    'take',
    'feat',
    'ft',
    'official',
    'music',
    'video',
    'mv',
    'covered',
    'cover',
    'by',
    'ver',
    'version',
    'lyrics',
    'live',
    'audio',
    'produced',
    'prod',
    'channel',
  ].map((w) => w.toLowerCase())
)

// ---- What one run holds ----

type FlowName =
  | 'home'
  | 'library-song'
  | 'search'
  | 'chart-song'
  | 'not-a-song'
  | 'reader-versions'
  | 'sign-in'

interface Picks {
  library: { id: string; title: string; count: number } | string
  query: string | null
  chart: { id: string; title: string } | string
  notSong: string | null
  libraryIds: Set<string>
  /** The library songs with word-by-word timing (`karaoke: true`), the only ones Search lists */
  karaokeIds: Set<string>
}

/** A write the app sent to one of Synbox's own services, and what this script did with it */
interface Write {
  view: string
  flow: string
  method: string
  url: string
  rule: string
  /** false: not on the list, blocked, and the run fails */
  expected: boolean
  body: string
}

interface CspViolation {
  view: string
  flow: string
  what: string
}

interface FlowResult {
  flow: FlowName | 'served-pages'
  view: string
  pass: boolean
  evidence: string
  ms: number
  screenshot?: string
  /** Failed because this machine lost its connection, not because of the app: run once more */
  network?: boolean
  /** Why it was run a second time */
  retried?: string
}

// This machine's connection dropping (Chromium, then WebKit wording), seen mid-run on 2026-10-24: says nothing about
// the site
const NETWORK_DOWN =
  /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NAME_NOT_RESOLVED|Internet connection appears to be offline|network connection was lost/u

/** Thrown by a flow with the measurement that failed it */
class FailedError extends Error {
  override name = 'FailedError'
}
const fail = (message: string): never => {
  throw new FailedError(message)
}

// ---- The live data the flows run on ----

const getJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) {
    throw new Error(`GET ${url} answered ${response.status}`)
  }
  return await response.json()
}

const strings = (v: unknown, key: string): string | null =>
  isRecord(v) && typeof v[key] === 'string' ? v[key] : null

/** The chart songs, both pages, by the app's own rule (src/lib/youtube/api.ts › getChartsPlaylist): Korean songs
 * and unplayable videos are left out, as the app leaves them out of what it plays as a chart song */
const chartIds = async (
  origin: string
): Promise<{ id: string; title: string }[]> => {
  const songs: { id: string; title: string }[] = []
  let token: string | null = null
  for (let page = 0; page < 2; page += 1) {
    const query = token === null ? '' : `?pageToken=${token}`
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page needs the previous page's token
    const body = await getJson(
      `${origin}/api/youtube/playlist/${CHART}${query}`
    )
    songs.push(
      ...formatYoutubeChartsResponse(playlistSchema.parse(body), page * 50).map(
        ({ id, title }) => ({ id, title })
      )
    )
    token = strings(body, 'nextPageToken')
    if (token === null) {
      break
    }
  }
  return songs
}

/** api.synbox.io's song-info answers 400 past this many ids (measured 2026-12-07) */
const SONG_INFO_IDS = 50

/**
 * The first of these chart songs api.synbox.io's song-info leaves out: the source the watch page reads
 * (src/lib/song-info.ts). A local build's library list is the bench's recording (local-site.ts), so a chart song
 * added to the library since is missing from it and has lyrics (KsHKaP50FBE, 2026-12-05)
 */
const firstUnknown = async (
  candidates: { id: string; title: string }[],
  chartLength: number
): Promise<{ id: string; title: string } | string> => {
  for (let i = 0; i < candidates.length; i += SONG_INFO_IDS) {
    const batch = candidates.slice(i, i + SONG_INFO_IDS)
    const ids = batch.map((s) => encodeURIComponent(s.id)).join(',')
    let body: unknown
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the first batch with an unknown song is enough
      body = await getJson(`https://api.synbox.io/api/song-info?ids=${ids}`)
    } catch (error) {
      return `song-info could not be read: ${error instanceof Error ? error.message : String(error)}`
    }
    const songs = isRecord(body) && Array.isArray(body.songs) ? body.songs : []
    const known = new Set(
      songs.flatMap((s) => {
        const id = strings(s, 'videoId')
        return id === null ? [] : [id]
      })
    )
    const unknown = batch.find((s) => !known.has(s.id))
    if (unknown !== undefined) {
      return unknown
    }
  }
  return `all ${chartLength} chart songs are in the library`
}

const japanese = (w: string) =>
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w) ? 1 : 0

/** The longest word of a title that names the song rather than the channel or the format; a Japanese one first */
export const searchWord = (title: string): string | null =>
  title
    // 【...】 holds a tag (a cover's singer, "MV"), not the song
    .replaceAll(/【[^】]*】/gu, ' ')
    .split(/[\s/\-|【】「」『』()（）[\]~～・,:：!！?？"'&＆×]+/u)
    .filter((w) => w.length >= 2 && !NOISE.has(w.toLowerCase()))
    .toSorted((a, b) => japanese(b) - japanese(a) || b.length - a.length)[0] ??
  null

const pick = async (origin: string, song?: string): Promise<Picks> => {
  const body = await getJson(`${origin}/api/library/songs`)
  const songs: unknown[] =
    isRecord(body) && Array.isArray(body.songs) ? body.songs : []
  const libraryIds = new Set(
    songs.flatMap((s) => {
      const id = strings(s, 'video_id')
      return id === null ? [] : [id]
    })
  )
  const karaokeIds = new Set(
    songs.flatMap((s) => {
      const id = strings(s, 'video_id')
      return id !== null && isRecord(s) && s.karaoke === true ? [id] : []
    })
  )
  const karaoke = songs.find((s) =>
    song === undefined
      ? isRecord(s) && s.karaoke === true
      : strings(s, 'video_id') === song
  )
  const missing =
    song === undefined
      ? `no song with karaoke: true among the ${songs.length} in /api/library/songs`
      : `${song} is not in /api/library/songs`
  const library =
    karaoke === undefined
      ? missing
      : {
          count: songs.length,
          id: strings(karaoke, 'video_id') ?? '',
          title: strings(karaoke, 'title') ?? '',
        }
  const chart = await chartIds(origin).catch((error: unknown) =>
    error instanceof Error ? error.message : String(error)
  )
  const outside =
    typeof chart === 'string'
      ? `the chart could not be read: ${chart}`
      : await firstUnknown(
          chart.filter((s) => !libraryIds.has(s.id)),
          chart.length
        )
  const charted = new Set(
    typeof chart === 'string' ? [] : chart.map((s) => s.id)
  )
  let notSong: string | null = null
  for (const id of NOT_SONGS) {
    if (!libraryIds.has(id) && !charted.has(id)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the first public one is enough
      const video = await getJson(`${origin}/api/youtube/video/${id}`).catch(
        () => null
      )
      if (
        isRecord(video) &&
        Array.isArray(video.items) &&
        video.items.length > 0
      ) {
        notSong = id
        break
      }
    }
  }
  return {
    chart: outside,
    karaokeIds,
    library,
    libraryIds,
    notSong,
    query: typeof library === 'string' ? null : searchWord(library.title),
  }
}

// ---- The network guard ----

/** The auth Worker's own host (Cloudflare), which the app reads lyrics and karaoke timing from */
const API_ORIGIN = /^https:\/\/api\.synbox\.io\//u

/** Synbox's own services; a write anywhere else (YouTube's player logging its own playback) is not ours */
const isOurs = (url: URL, origin: string) =>
  url.origin === origin ||
  /(?:^|\.)synbox\.io$/u.test(url.hostname) ||
  /(?:^|\.)appwrite\.io$/u.test(url.hostname) ||
  /(?:^|\.)sentry\.io$/u.test(url.hostname) ||
  /^synbox-[\w-]+\.(?:[\w-]+\.)?run\.app$/u.test(url.hostname)

/** One of the generation calls, through the auth Worker (worker/src/generation.ts; netlify.toml ›
 * VITE_SYNBOX_BE_URL). A build that still calls a Cloud Run service directly is unstubbed, so its write fails the run */
const isGeneration = (url: URL, endpoint: string) =>
  url.hostname === 'api.synbox.io' &&
  url.pathname === `/api/generation/${endpoint}`

const cors = (origin: string) => ({
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'authorization, content-type, accept',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-origin': origin,
})

const STOPPED = 'Smoke test: stopped before the paid pipeline'
const GOOGLE_STUB =
  'https://accounts.google.com/o/oauth2/v2/auth?client_id=smoke-test&state=smoke-test'

interface WriteRule {
  name: string
  matches: (url: URL, origin: string) => boolean
  answer: (route: Route, origin: string) => Promise<void>
}

/**
 * The writes a guest's visit sends, each answered here so none reaches a service. Anything else that writes to
 * Synbox's services is blocked and fails the run: add it here only with what it would have changed.
 */
const WRITE_RULES: WriteRule[] = [
  {
    // A visit to a library song's page counts one listen (src/lib/song-stats.ts › countListen)
    answer: async (route) => {
      await route.fulfill({ json: { ok: true } })
    },
    matches: (url, origin) =>
      url.origin === origin &&
      /^\/api\/songs\/[\w-]{11}\/listen$/u.test(url.pathname),
    name: 'listen',
  },
  {
    // The app's first-party usage events, batched (src/lib/usage.ts): counts only, answered so a smoke run adds none
    answer: async (route) => {
      await route.fulfill({ status: 204 })
    },
    matches: (url, origin) =>
      url.origin === origin && url.pathname === '/api/events',
    name: 'usage-events',
  },
  {
    // Sentry's error and replay ingest: an event from a smoke run is noise in the real project. Answered rather than
    // aborted: WebKit reports an aborted ingest fetch as an uncaught error
    answer: async (route) => {
      await route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: {},
      })
    },
    matches: (url) => /(?:^|\.)sentry\.io$/u.test(url.hostname),
    name: 'sentry',
  },
  {
    // Whether the backend takes the song: answered "yes", so the app goes on to the next step
    answer: async (route, origin) => {
      await route.fulfill({ headers: cors(origin), json: { ok: true } })
    },
    matches: (url) => isGeneration(url, 'generation-check'),
    name: 'generation-check',
  },
  {
    // The paid step: /validate downloads the song and runs the whole pipeline. Answered with an error line, the
    // shape the backend uses to refuse, so the app shows a failed generation and spends nothing
    answer: async (route, origin) => {
      await route.fulfill({
        body: `${JSON.stringify({ code: 'smoke_test', data: STOPPED, type: 'error' })}\n`,
        headers: { ...cors(origin), 'content-type': 'application/x-ndjson' },
      })
    },
    matches: (url) => isGeneration(url, 'validate'),
    name: 'generation-validate',
  },
  {
    // Sign-in with Google: the auth Worker would store a state row and answer Google's address; answered here
    // with an address of the same shape, which the app then opens
    answer: async (route) => {
      await route.fulfill({ json: { redirect: true, url: GOOGLE_STUB } })
    },
    matches: (url, origin) =>
      url.origin === origin && url.pathname === '/api/auth/sign-in/social',
    name: 'sign-in',
  },
]

interface Guard {
  writes: Write[]
  csp: CspViolation[]
  flow: string
}

/** Answers every write and records it; reads go out untouched. Registered after `open`'s routes, so it runs first */
const guard = async (
  context: BrowserContext,
  origin: string,
  view: string,
  log: Guard
): Promise<void> => {
  await context.route('**/*', async (route) => {
    const request = route.request()
    const method = request.method()
    const url = new URL(request.url())
    if (method === 'GET' || method === 'HEAD') {
      // A deploy preview's Netlify Drawer is Netlify's, not the app's; the site's CSP blocks its frame anyway
      if (
        url.origin === origin &&
        url.pathname.startsWith('/.netlify/scripts/')
      ) {
        await route.abort('blockedbyclient')
        return
      }
      // Google's sign-in page itself is never loaded: reaching its address is the pass
      if (url.hostname === 'accounts.google.com') {
        await route.fulfill({
          body: '<title>Google (smoke stub)</title>',
          contentType: 'text/html',
        })
        return
      }
      await route.fallback()
      return
    }
    if (!isOurs(url, origin)) {
      await route.fallback()
      return
    }
    const rule = WRITE_RULES.find((r) => r.matches(url, origin))
    if (method === 'OPTIONS') {
      // A preflight for a stubbed route is answered too, so the backend never sees the attempt
      if (rule !== undefined && url.origin !== origin) {
        await route.fulfill({ headers: cors(origin), status: 204 })
        return
      }
      await route.fallback()
      return
    }
    log.writes.push({
      // Sentry's envelopes carry nothing a check reads
      body:
        rule?.name === 'sentry' ? '' : (request.postData() ?? '').slice(0, 300),
      expected: rule !== undefined,
      flow: log.flow,
      method,
      rule: rule?.name ?? 'BLOCKED',
      url: `${url.origin}${url.pathname}`,
      view,
    })
    await (rule === undefined
      ? route.abort('blockedbyclient')
      : rule.answer(route, origin))
  })
}

// ---- The flows ----

interface FlowContext {
  page: Page
  origin: string
  view: View
  picks: Picks
  log: Guard
  /** console.error lines and uncaught errors from the app's own scripts, this flow */
  appErrors: string[]
}

const writesOf = (ctx: FlowContext, rule?: string) =>
  ctx.log.writes.filter(
    (w) =>
      w.view === ctx.view.name &&
      w.flow === ctx.log.flow &&
      (rule === undefined || w.rule === rule)
  )

const need = <T>(value: T | string, what: string): T =>
  typeof value === 'string' ? fail(`precondition: ${what}: ${value}`) : value

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

const home = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const library = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === '/api/library/songs' &&
      r.request().method() === 'GET',
    { timeout: 30_000 }
  )
  await page.goto(`${origin}/`, { waitUntil: 'commit' })
  const listed = await library.catch(() =>
    fail('no /api/library/songs request')
  )
  const body: unknown = await listed.json().catch(() => null)
  const songs =
    isRecord(body) && Array.isArray(body.songs) ? body.songs.length : 0
  if (!listed.ok() || songs === 0) {
    fail(`/api/library/songs answered ${listed.status()} with ${songs} songs`)
  }
  await mark(page, 'hero-input')
  await mark(page, 'carousel-slide')
  await mark(page, 'charts-done')
  const recs = await page.locator('[data-bench=carousel-slide]').count()
  // A karaoke song's row runs on without a space: "145M viewsKaraoke, 8 listens". A row far from the list's view may
  // hold only its title: the ones with a picture are judged
  const charts = await page
    .locator('[data-bench=charts-row]')
    .evaluateAll((rows) => {
      const drawn = rows.filter((r) => r.querySelector('img') !== null)
      return {
        drawn: drawn.length,
        rows: rows.length,
        withViews: drawn.filter((r) =>
          /\d\s*(?:[KMB])?\s+views(?![a-z])/u.test(r.textContent ?? '')
        ).length,
      }
    })
  if (charts.drawn === 0 || charts.withViews < charts.drawn * 0.9) {
    fail(`only ${charts.withViews} of ${charts.drawn} chart rows show views`)
  }
  await page.evaluate(() =>
    document.querySelector('#gallery-title')?.scrollIntoView({ block: 'start' })
  )
  await mark(page, 'gallery-tile')
  const tiles = await page
    .locator('[data-bench=gallery-tile]')
    .evaluateAll((links) =>
      links.map(
        (a) =>
          /\/v\/(?<id>[\w-]{11})/u.exec(a.getAttribute('href') ?? '')?.groups
            ?.id ?? ''
      )
    )
  const strangers = tiles.filter((id) => !ctx.picks.libraryIds.has(id))
  if (tiles.length === 0 || strangers.length > 0) {
    fail(
      `${tiles.length} gallery cards, ${strangers.length} not in /api/library/songs (${strangers.slice(0, 3).join(', ')})`
    )
  }
  if (ctx.appErrors.length > 0) {
    fail(`${ctx.appErrors.length} app errors: ${ctx.appErrors[0]}`)
  }
  return `hero, ${recs} recommendations, ${charts.rows} chart rows (${charts.withViews} of ${charts.drawn} drawn with views), ${tiles.length} gallery cards of ${songs} library songs, 0 app errors`
}

/** Sung parts whose fill moved forward since the last call (each part's --p, written by the player's clock) */
const fillAdvance = async (page: Page) =>
  await page.evaluate(() => {
    window.__smokeFill ??= new WeakMap()
    const seen = window.__smokeFill
    let advanced = 0
    let parts = 0
    for (const el of document.querySelectorAll<HTMLElement>(
      '[style*="--p:"]'
    )) {
      const value = el.style.getPropertyValue('--p')
      const p = value === '' ? Number.NaN : Number(value)
      if (!Number.isNaN(p)) {
        parts += 1
        const before = seen.get(el)
        if (before !== undefined && p > before) {
          advanced += 1
        }
        seen.set(el, p)
      }
    }
    return { advanced, parts }
  })

const phase = async (page: Page) =>
  await page.evaluate(
    () =>
      document.querySelector<HTMLElement>('[data-player-stage]')?.dataset
        .phase ?? 'none'
  )

// When YouTube had the song cued (ms after navigation start). The player is `ready` then, but autoplay can move it on
// to `starting` before a frame shows it, so the first phase seen past `loading` counts
const cuedAt = async (page: Page): Promise<number> => {
  const handle = await page
    .waitForFunction(
      () => {
        const { marks } = window.__bench
        return (
          marks['phase-ready'] ??
          marks['phase-starting'] ??
          marks['phase-playing']
        )
      },
      null,
      { polling: 100, timeout: 30_000 }
    )
    .catch(async () =>
      fail(`the song was never cued (player phase: ${await phase(page)})`)
    )
  return (await handle.jsonValue()) ?? Number.NaN
}

const librarySong = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const song = need(ctx.picks.library, 'a library song with karaoke')
  const karaoke = page.waitForResponse(
    (r) => new RegExp(`/karaoke/${song.id}(?:\\?|$)`, 'u').test(r.url()),
    { timeout: 30_000 }
  )
  await page.goto(`${origin}/v/${song.id}`, { waitUntil: 'commit' })
  await mark(page, 'player-iframe', 30_000)
  const readyMs = await cuedAt(page)
  const timing = await karaoke.catch(() =>
    fail('no karaoke timing request to the lookup service')
  )
  if (timing.status() !== 200) {
    fail(
      `karaoke timing answered ${timing.status()} (${new URL(timing.url()).host})`
    )
  }
  await mark(page, 'phase-playing', 30_000).catch(async () =>
    fail(`playback never started (player phase: ${await phase(page)})`)
  )
  // A line is sung once the clock has written a fill (--p) on one of its parts. Through an intro, the player's own
  // shortcut skips 5 s a press: up to a minute in
  const sung = async () =>
    await page.evaluate(
      () =>
        [...document.querySelectorAll<HTMLElement>('[style*="--p:"]')].filter(
          (el) => el.style.getPropertyValue('--p') !== ''
        ).length
    )
  let skips = 0
  // oxlint-disable-next-line eslint/no-await-in-loop -- one look, then one press
  while (skips < 12 && (await sung()) === 0) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then a look
    await page.keyboard.press('ArrowRight')
    skips += 1
    // oxlint-disable-next-line eslint/no-await-in-loop -- one press, then a look
    await page.waitForTimeout(800)
  }
  const lines = await page
    .locator('[data-bench=lyrics-line], [data-bench=lyrics-text]')
    .count()
  if (lines === 0) {
    fail(`no lyrics lines rendered (${skips} skips of 5 s)`)
  }
  // The fill must move between two looks a second apart; an instrumental gap gets up to 20 s to end
  await fillAdvance(page)
  let fill = { advanced: 0, parts: 0 }
  const deadline = Date.now() + 20_000
  while (fill.advanced === 0 && Date.now() < deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- two looks a second apart
    await page.waitForTimeout(1000)
    // oxlint-disable-next-line eslint/no-await-in-loop -- two looks a second apart
    fill = await fillAdvance(page)
  }
  if (fill.advanced === 0) {
    fail(
      `the karaoke fill never advanced (${fill.parts} timed parts, player phase ${await phase(page)})`
    )
  }
  // The listen is sent as the page opens; another second for a duplicate to show
  await page.waitForTimeout(1000)
  const listens = writesOf(ctx, 'listen').length
  if (listens !== 1) {
    fail(`${listens} listen POSTs, expected exactly 1`)
  }
  return `${song.id}: iframe ready at ${seconds(readyMs)}, ${lines} lyrics lines${skips > 0 ? ` (intro skipped ${skips * 5} s)` : ''}, karaoke timing 200 from ${new URL(timing.url()).host}, fill advanced on ${fill.advanced} parts between looks 1 s apart, 1 listen POST (stubbed)`
}

const search = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const song = need(ctx.picks.library, 'a library song with karaoke')
  const query =
    ctx.picks.query ??
    fail(`precondition: no search word in the title of ${song.id}`)
  await page.goto(`${origin}/search?q=${encodeURIComponent(query)}`, {
    waitUntil: 'commit',
  })
  await mark(page, 'search-result', 30_000)
  // Results arrive from two searches, filtered by the library list's karaoke flag: read once the set holds for
  // 1.5 s. Each must be a karaoke song by /api/library/songs itself, not by a mark the page draws
  const read = async () =>
    await page.locator('[data-bench=search-result]').evaluateAll((cards) =>
      cards.map((card) => ({
        id:
          /\/v\/(?<id>[\w-]{11})/u.exec(card.getAttribute('href') ?? '')?.groups
            ?.id ??
          /\/vi\/(?<id>[\w-]{11})\//u.exec(
            card.querySelector('img')?.getAttribute('src') ?? ''
          )?.groups?.id ??
          '',
      }))
    )
  let results = await read()
  for (let i = 0; i < 20; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- compare two reads 1.5 s apart
    await page.waitForTimeout(1500)
    // oxlint-disable-next-line eslint/no-await-in-loop -- compare two reads 1.5 s apart
    const again = await read()
    if (JSON.stringify(again) === JSON.stringify(results)) {
      break
    }
    results = again
  }
  const plain = results.filter((r) => !ctx.picks.karaokeIds.has(r.id))
  if (!results.some((r) => r.id === song.id)) {
    fail(`"${query}": ${results.length} results, ${song.id} not among them`)
  }
  if (plain.length > 0) {
    fail(
      `"${query}": ${plain.length} of ${results.length} results not karaoke songs in /api/library/songs (${plain[0].id})`
    )
  }
  return `"${query}": ${results.length} results, all karaoke songs, ${song.id} at #${results.findIndex((r) => r.id === song.id) + 1}`
}

const chartSong = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const song = need(ctx.picks.chart, 'a chart song outside the library')
  await page.goto(`${origin}/v/${song.id}`, { waitUntil: 'commit' })
  await mark(page, 'player-iframe', 30_000)
  const readyMs = await cuedAt(page)
  const watch = await page.evaluate(
    () => document.documentElement.dataset.watch !== undefined
  )
  const button = page.getByRole('button', { name: 'Generate Lyrics' })
  // The watch page offers it under "No Lyrics Yet"; the stage's rail shows with the controls, which a pointer brings
  await (watch
    ? page
        .getByText('No Lyrics Yet', { exact: true })
        .waitFor({ timeout: 15_000 })
        .catch(() => fail('"No Lyrics Yet" not shown'))
    : page
        .locator('[data-player-stage]')
        .hover({ force: true, position: { x: 40, y: 40 } })
        .catch(() => null))
  await button
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 })
    .catch(() => fail('no visible Generate Lyrics button'))
  await button.first().click()
  const deadline = Date.now() + 25_000
  while (
    writesOf(ctx, 'generation-validate').length === 0 &&
    Date.now() < deadline
  ) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polls the recorded writes
    await page.waitForTimeout(250)
  }
  const [check] = writesOf(ctx, 'generation-check')
  const [validate] = writesOf(ctx, 'generation-validate')
  if (check === undefined) {
    fail('pressing Generate Lyrics sent no /generation-check')
  }
  if (
    !check.body.includes(`"id":"${song.id}"`) ||
    !check.body.includes('"kind":"new"')
  ) {
    fail(`/generation-check body: ${check.body}`)
  }
  if (validate === undefined) {
    fail('the generation never reached /validate after the check said yes')
  }
  if (!validate.body.includes(`"id":"${song.id}"`)) {
    fail(`/validate body: ${validate.body}`)
  }
  await page
    .getByText(STOPPED)
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => fail('the stubbed stop never showed in the app'))
  const listens = writesOf(ctx, 'listen').length
  if (listens > 0) {
    fail(`${listens} listen POSTs for a song outside the library`)
  }
  return `${song.id}: plays (ready at ${seconds(readyMs)}), ${watch ? '"No Lyrics Yet" + ' : ''}Generate Lyrics → /generation-check {kind: new} (stubbed yes) → /validate (stubbed stop, shown), 0 listens`
}

const notASong = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const id =
    ctx.picks.notSong ??
    fail(
      `precondition: none of ${NOT_SONGS.join(', ')} is public and outside the chart and library`
    )
  await page.goto(`${origin}/v/${id}`, { waitUntil: 'commit' })
  const heading = page.getByRole('heading', { level: 1 })
  await heading
    .first()
    .waitFor({ timeout: 20_000 })
    .catch(() => fail('no heading'))
  // Long enough for a player that would load anyway to put its iframe in
  await page.waitForTimeout(3000)
  const shown = await heading.first().textContent()
  const text = shown?.trim() ?? ''
  const iframes = await page.locator('iframe[src*="youtube"]').count()
  // Sentry's session pings are telemetry, answered here like the rest; anything else is a write this page must not make
  const writes = writesOf(ctx).filter((w) => w.rule !== 'sentry').length
  if (text !== 'Not on Synbox') {
    fail(`heading "${text}"`)
  }
  if (iframes > 0 || writes > 0) {
    fail(`${iframes} YouTube iframes, ${writes} writes`)
  }
  return `${id}: "Not on Synbox", 0 iframes, 0 writes`
}

/** A local build (--local) reads the lookup service from the bench's fixtures; a deployed copy reads it live */
const replaysLookup = (origin: string) =>
  origin.startsWith('http://') && !liveLookup()

// The lookup service, asked directly for a song's versions list below (netlify.toml sets it for the build)
const LOOKUP_ORIGIN = new URL(
  /VITE_SYNBOX_LOOKUP_URL\s*=\s*"(?<url>[^"]+)"/u.exec(
    readFileSync(new URL('../netlify.toml', import.meta.url), 'utf-8')
  )?.groups?.url ?? 'https://invalid.example'
).origin

const readerVersions = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const song = need(ctx.picks.library, 'a library song with karaoke')
  // The reader times the song's karaoke through the Worker (api.synbox.io/api/karaoke), or from the lookup service
  // itself on a build that doesn't read through the Worker
  const timing = page.waitForResponse(
    (r) =>
      new RegExp(
        `(?:/api/karaoke/|\\.run\\.app/karaoke/)${song.id}(?:\\?|$)`,
        'u'
      ).test(r.url()),
    { timeout: 30_000 }
  )
  await page.goto(`${origin}/lyrics/${song.id}`, { waitUntil: 'commit' })
  await mark(page, 'lyrics-line', 30_000)
  const lines = await page.locator('[data-bench=lyrics-text]').count()
  if (lines < 5) {
    fail(`the reader shows ${lines} lines`)
  }
  await timing.catch(() => fail('the reader never asked for karaoke timing'))
  // Versions are an admin tool: a guest gets the 403 page, and the lookup service refuses the list
  await page.goto(`${origin}/v/${song.id}/versions`, { waitUntil: 'commit' })
  await page
    .getByRole('heading', { name: 'Access Forbidden' })
    .waitFor({ timeout: 20_000 })
    .catch(() => fail('versions: no "Access Forbidden" for a guest'))
  // A local build reads the lookup service from fixtures; asking it here would wake it for a backend check the
  // deployed copy's smoke test makes
  if (replaysLookup(origin)) {
    return `${song.id}: reader ${lines} lines; versions as a guest: 403 page (lookup service's list: deployed copies only)`
  }
  const host = LOOKUP_ORIGIN
  const answer = await fetch(`${host}/lyrics/${song.id}/versions`).catch(
    () => null
  )
  const refused = String(answer?.status ?? 'unreachable')
  if (refused !== '401' && refused !== '403') {
    fail(`the lookup service answered a guest's versions list with ${refused}`)
  }
  return `${song.id}: reader ${lines} lines; versions as a guest: 403 page, lookup service's list ${refused}`
}

// The scripts a page's own HTML names (its entry and what that imports at once): the page can't start without them.
// Every other script is a part it asks for later
const eagerScripts = async (url: string): Promise<Set<string>> => {
  const response = await fetch(url)
  const html = await response.text()
  return new Set(
    [...html.matchAll(/(?:src|href)="(?<path>\/assets\/[^"]+\.js)"/gu)].map(
      (match) => match.groups?.path ?? ''
    )
  )
}

// WebKit puts off a page's first frame until it has enough to show (text, a picture) or has loaded. Holding the
// later parts keeps this one at a bare top bar and never loaded, so on a phone on its side it was often never drawn,
// and a press waits for a drawn page. Text below the fold is enough for WebKit to draw it
const drawHeldPage = async (page: Page) => {
  await page.evaluate(() => {
    const text = document.createElement('p')
    text.textContent = 'smoke test '.repeat(60)
    document.body.append(text)
    requestAnimationFrame(() => {
      text.dataset.drawn = ''
    })
  })
  await page
    .waitForFunction(
      () => document.querySelector('[data-drawn]') !== null,
      null,
      {
        polling: 50,
        timeout: 5000,
      }
    )
    .catch(() =>
      fail('the page drew no frame in 5s with its later script parts held')
    )
}

// A page with Sign In in its top bar in every view: on the installed app's other pages the tab bar takes its place
const SIGN_IN_PAGE = '/admin'

const signInMidLoad = async (
  ctx: FlowContext,
  holding: () => number
): Promise<string> => {
  const { page, origin } = ctx
  const me = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/me',
    { timeout: 30_000 }
  )
  await page.goto(`${origin}${SIGN_IN_PAGE}`, { waitUntil: 'commit' })
  const meResponse = await me.catch(() => fail('no /api/me request'))
  const meBody: unknown = await meResponse.json().catch(() => null)
  if (!meResponse.ok() || !isRecord(meBody) || meBody.user !== null) {
    fail(
      `/api/me answered ${meResponse.status()} ${JSON.stringify(meBody).slice(0, 80)}`
    )
  }
  const button = page.getByRole('button', { name: 'Sign In' }).first()
  await button
    .waitFor({ state: 'visible', timeout: 15_000 })
    .catch(() => fail('no visible Sign In button'))
  await drawHeldPage(page)
  const parts = holding()
  if (parts === 0) {
    fail(
      'no script part was still loading when Sign In was pressed: the press was not mid-load'
    )
  }
  await button.click()
  await page
    .waitForURL(/^https:\/\/accounts\.google\.com\//u, { timeout: 15_000 })
    .catch(() => fail(`Sign In did not go to Google (at ${page.url()})`))
  const [sent] = writesOf(ctx, 'sign-in')
  if (sent === undefined || !sent.body.includes('"provider":"google"')) {
    fail(`sign-in request body: ${sent?.body ?? 'none'}`)
  }
  return `/api/me 200 (guest), Sign In pressed with ${parts} script part(s) still loading → POST /api/auth/sign-in/social {provider: google} (stubbed) → accounts.google.com`
}

// Sign In is pressed while the page's later script parts are still coming in: they are held here until the flow
// ends. On WebKit a page that leaves then has those imports cancelled, and the app once took that for a build a
// later deploy had deleted and reloaded, which cancelled the trip to Google (docs/log
// 2026-12-02-fix-sign-in-early-tap). Unheld, the press met that window about 1 run in 3; held, it does every run
const signIn = async (ctx: FlowContext): Promise<string> => {
  const { page, origin } = ctx
  const eager = await eagerScripts(`${origin}${SIGN_IN_PAGE}`).catch(() =>
    fail(
      `could not read ${SIGN_IN_PAGE} to tell its first scripts from its later parts`
    )
  )
  if (eager.size === 0) {
    fail(
      `${SIGN_IN_PAGE} names no /assets script: nothing to tell its later parts by`
    )
  }
  const gate = Promise.withResolvers<null>()
  let holding = 0
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/assets\/.+\.js$/u.test(url.pathname) &&
      !eager.has(url.pathname),
    async (route) => {
      if (route.request().method() === 'GET') {
        holding += 1
        await gate.promise
      }
      // Null when the page that asked has left: its request is gone by now
      await route.fallback().catch(() => null)
    }
  )
  try {
    return await signInMidLoad(ctx, () => holding)
  } finally {
    gate.resolve(null)
  }
}

const FLOWS: { name: FlowName; run: (ctx: FlowContext) => Promise<string> }[] =
  [
    { name: 'home', run: home },
    { name: 'library-song', run: librarySong },
    { name: 'search', run: search },
    { name: 'chart-song', run: chartSong },
    { name: 'not-a-song', run: notASong },
    { name: 'reader-versions', run: readerVersions },
    { name: 'sign-in', run: signIn },
  ]

// ---- Running them ----

const withLimit = async <T>(
  work: Promise<T>,
  ms: number,
  what: string
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      // oxlint-disable-next-line promise/avoid-new -- a time limit as a promise
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new FailedError(`${what} still running after ${seconds(ms)}`))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const runFlow = async (
  flow: (typeof FLOWS)[number],
  view: View,
  origin: string,
  picks: Picks,
  log: Guard,
  shots: string,
  retry = false
): Promise<FlowResult> => {
  const started = Date.now()
  // A retry's writes and violations are its own: the first attempt's must not count toward its listen total
  const label = retry ? `${flow.name} (retry)` : flow.name
  const lookup = replaysLookup(origin) ? 'replay' : 'live'
  const { context, page, close } = await open(view.surface, {
    lookup,
    serviceWorkers: 'block',
  })
  const flowLog: Guard = { csp: log.csp, flow: label, writes: log.writes }
  await guard(context, origin, view.name, flowLog)
  // On WebKit, reads from the API go through Playwright's own network stack, on every origin. api.synbox.io's DNS
  // HTTPS record offers h3, so macOS WebKit speaks QUIC to it from the first request (one UDP socket, no TCP). Through
  // this machine's VPN tunnel the first exchange answers and every later one on that connection gets nothing, with no
  // fallback; the app's reads are a preflight and then the GET, so every flow that waits on lyrics or karaoke timed out
  // on code that passed (2026-10-26 local, 2026-10-27 live). That tests this machine's network, not the app. The
  // transport itself is timed apart (webkitTransport). Registered after the guard, so it runs first and hands writes
  // back to it
  if (view.surface.engine === 'webkit') {
    await context.route(API_ORIGIN, async (route) => {
      const replayed =
        lookup === 'replay' &&
        new URL(route.request().url()).pathname.startsWith('/api/karaoke/')
      if (route.request().method() !== 'GET' || replayed) {
        await route.fallback()
        return
      }
      const response = await route.fetch().catch(() => null)
      await (response === null
        ? route.abort('failed')
        : route.fulfill({ response }))
    })
  }
  // Every frame reports its policy violations; only the app's own documents count
  await context.exposeBinding('__smokeCsp', (source, what: string) => {
    if (source.frame.url().startsWith(origin)) {
      log.csp.push({ flow: label, view: view.name, what })
    }
  })
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void window.__smokeCsp(
        `${e.effectiveDirective} blocked ${e.blockedURI || 'inline'} (${e.sourceFile}:${e.lineNumber})`
      )
    })
  })
  const appErrors: string[] = []
  // A reload in the middle of a flow (the app recovering from a crash, a new version swapped in) runs every page
  // effect again. Counted per document: `framenavigated` also fires on history updates, which the app makes on every
  // page (2026-10-27: reported as "2 page loads" with one document request)
  const loads: string[] = []
  page.on('domcontentloaded', () => {
    if (page.url().startsWith(origin)) {
      loads.push(new URL(page.url()).pathname)
    }
  })
  page.on('pageerror', (error) => {
    // Not the app's: WebKit reports Sentry's ingest fetch, which the guard answers, as failing its access checks, and
    // the YouTube player's own script trying to reach into its frame
    if (
      !error.message.startsWith('ResizeObserver loop') &&
      !/sentry\.io|youtube(?:-nocookie)?\.com/u.test(error.message)
    ) {
      appErrors.push(`uncaught: ${error.message.split('\n')[0]}`)
    }
  })
  page.on('console', (message) => {
    const [text] = message.text().split('\n')
    const from = message.location().url
    if (
      /Content Security Policy/u.test(text) &&
      (from === '' || from.startsWith(origin))
    ) {
      log.csp.push({ flow: label, view: view.name, what: `console: ${text}` })
    }
    if (
      message.type() === 'error' &&
      from.startsWith(origin) &&
      !text.startsWith('Failed to load resource:')
    ) {
      appErrors.push(`${text} (${from})`)
    }
  })
  try {
    const evidence = await withLimit(
      flow.run({ appErrors, log: flowLog, origin, page, picks, view }),
      FLOW_LIMIT_MS,
      flow.name
    )
    const thrown = appErrors.filter((e) => e.startsWith('uncaught'))
    if (thrown.length > 0) {
      fail(`${thrown.length} uncaught errors: ${thrown[0]}`)
    }
    return {
      evidence,
      flow: flow.name,
      ms: Date.now() - started,
      pass: true,
      view: view.name,
    }
  } catch (error) {
    const screenshot = path.join(shots, `${flow.name}-${view.name}.jpg`)
    const shot = await page
      .screenshot({
        path: screenshot,
        quality: 50,
        scale: 'css',
        timeout: 5000,
        type: 'jpeg',
      })
      .then(() => path.basename(screenshot))
      .catch(() => null)
    const message =
      error instanceof FailedError
        ? error.message
        : `error: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
    const seen = [
      ...(loads.length > 1
        ? [`${loads.length} document loads (${loads.join(', ')})`]
        : []),
      ...appErrors.slice(0, 2).map((e) => `app error: ${e}`),
    ]
    return {
      evidence: [message, ...seen].join('; '),
      flow: flow.name,
      ms: Date.now() - started,
      network: NETWORK_DOWN.test(message),
      pass: false,
      screenshot: shot ?? undefined,
      view: view.name,
    }
  } finally {
    await close()
  }
}

const NETLIFY_SENDS_TOO = new Set(['Strict-Transport-Security', 'X-Robots-Tag'])

/**
 * Exact, except the two Netlify also sends itself on *.netlify.app (a deploy preview), whose directives must all be
 * there: it adds `preload` to HSTS, and marks every preview noindex
 */
const headerHolds = (name: string, want: string, got: string | null) => {
  if (got === null || !NETLIFY_SENDS_TOO.has(name)) {
    return got === want
  }
  const directives = new Set(got.split(/[;,]/u).map((d) => d.trim()))
  return want.split(';').every((d) => directives.has(d.trim()))
}

// Who asks for a page. A browser says how it asks (Sec-Fetch-Mode), and so does Google, which drives one; WhatsApp's
// preview doesn't (netlify.toml › edge_functions)
const ASKERS = {
  Google: {
    'Sec-Fetch-Mode': 'navigate',
    'User-Agent':
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/140.0.0.0 Safari/537.36',
  },
  WhatsApp: { 'User-Agent': 'WhatsApp/2.22.19.78 I' },
  'a browser': {
    'Sec-Fetch-Mode': 'navigate',
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  },
}
type Asker = keyof typeof ASKERS

const headOf = (html: string) => ({
  address: /<link\s+rel="canonical"\s+href="(?<it>[^"]*)"/u.exec(html)?.groups
    ?.it,
  hidden: /<meta\s+name="robots"\s+content="noindex"/u.test(html),
  picture: /<meta\s+property="og:image"\s+content="(?<it>[^"]*)"/u.exec(html)
    ?.groups?.it,
  title: /<title>(?<it>[^<]*)</u.exec(html)?.groups?.it ?? '',
})

const askAs = async (url: string, asker: Asker) => {
  const response = await fetch(url, {
    headers: ASKERS[asker],
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  })
  return { head: headOf(await response.text()), headers: response.headers }
}

/** What a crawler's copy of a page lacks; [] when it says what the page is */
const crawlerLacks = (
  address: string,
  head: ReturnType<typeof headOf>
): string[] => {
  if (address === '/library') {
    return head.hidden ? [] : ['noindex']
  }
  return [
    head.address === `https://synbox.io${address}` ? null : 'its address',
    head.title.endsWith(' · Synbox Karaoke') ? null : "the song's title",
    head.picture === undefined ? 'a picture' : null,
    head.hidden ? 'a place in search results (it is noindex)' : null,
  ].filter((lack) => lack !== null)
}

/**
 * The pages as they are served, before any script runs. Every answer carries the security headers, from netlify.toml or from
 * the page-head Edge Function. A browser gets index.html as built; a crawler gets the song's title, picture and address
 */
const servedPages = async (
  origin: string,
  picks: Picks
): Promise<FlowResult> => {
  const started = Date.now()
  const wrong: string[] = []
  const again: string[] = []
  // Told, not judged: only the live site can show whether Netlify passes netlify.toml's noindex on. It sets this header itself
  // on a preview, and its local runtime matches header rules against the file served, not the address asked for
  let header = 'none'
  const ask = async (address: string, asker: Asker) => {
    const answer = await askAs(`${origin}${address}`, asker)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      const got = answer.headers.get(name)
      if (!headerHolds(name, value, got)) {
        wrong.push(
          `${address} for ${asker}, ${name}: ${got === null ? 'missing' : 'differs'}`
        )
      }
    }
    return answer
  }
  const song =
    typeof picks.library === 'string' ? null : `/v/${picks.library.id}`
  const { head: built } = await ask('/', 'a browser')
  const people = ['/?x=1', song, '/library'].filter((p) => p !== null)
  const crawled = [song, '/library'].filter((p) => p !== null)
  await Promise.all([
    ...people.map(async (address) => {
      const { head, headers } = await ask(address, 'a browser')
      if (
        head.title !== built.title ||
        head.address !== undefined ||
        head.hidden
      ) {
        wrong.push(`${address} for a browser is not the page as built`)
      }
      if (address === '/library') {
        header = headers.get('x-robots-tag') ?? 'none'
      }
    }),
    ...crawled.flatMap((address) =>
      (['Google', 'WhatsApp'] as const).map(async (asker) => {
        const lacking = async () => {
          const { head } = await ask(address, asker)
          return crawlerLacks(address, head)
        }
        let lacks = await lacking()
        if (lacks.length > 0) {
          // The song's details come from a function that may still be starting: once more, as a crawler comes back
          again.push(`${address} for ${asker}`)
          lacks = await lacking()
        }
        if (lacks.length > 0) {
          wrong.push(`${address} for ${asker} lacks ${lacks.join(', ')}`)
        }
      })
    ),
  ])
  let evidence = `${Object.keys(SECURITY_HEADERS).length} headers as netlify/security-headers.ts sets them on every answer; a browser gets /, ${people.join(', ')} as built; Google and WhatsApp get ${song}'s title, picture and address, and /library as noindex${again.length > 0 ? ` (asked twice: ${again.join(', ')})` : ''}; /library's X-Robots-Tag for a browser: ${header}`
  if (built.hidden) {
    wrong.push('/ is noindex')
  }
  if (wrong.length > 0) {
    evidence = wrong.join('; ')
  } else if (song === null) {
    evidence = 'precondition: no library song for /v/<id>'
  }
  return {
    evidence,
    flow: 'served-pages',
    ms: Date.now() - started,
    pass: wrong.length === 0 && song !== null,
    view: 'http',
  }
}

const TRANSPORT_LIMIT_MS = 15_000

/**
 * Two reads in a row from api.synbox.io over WebKit's own transport, which the flows relay around (runFlow). The
 * second is the one that stalled (2026-10-27: the first answered in ~1 s over QUIC, every later one on that connection
 * got none), and the app's reads are always a preflight and then the GET. Reported, never failing the run: a stall
 * here has been this machine's network (a VPN tunnel), which no iPhone shares. Opaque (no-cors): it times the
 * connection, not CORS
 */
const webkitTransport = async (
  origin: string
): Promise<{ ms: (number | null)[]; line: string }> => {
  const view = ALL_VIEWS.find((v) => v.surface.engine === 'webkit')
  if (view === undefined) {
    return { line: 'no WebKit view', ms: [] }
  }
  let opened: Opened | undefined
  try {
    opened = await open(view.surface, { serviceWorkers: 'block' })
    const { page } = opened
    await page.goto(`${origin}/manifest.webmanifest`, {
      waitUntil: 'domcontentloaded',
    })
    const ms = await page.evaluate(
      async ({ url, limit }) => {
        const read = async () => {
          const started = performance.now()
          try {
            await fetch(url, {
              mode: 'no-cors',
              signal: AbortSignal.timeout(limit),
            })
            return Math.round(performance.now() - started)
          } catch {
            return null
          }
        }
        const first = await read()
        return [first, first === null ? null : await read()]
      },
      {
        limit: TRANSPORT_LIMIT_MS,
        url: `https://api.synbox.io/api/karaoke/${NOT_SONGS[0]}`,
      }
    )
    const said = ms.map((m) =>
      m === null ? `no answer in ${seconds(TRANSPORT_LIMIT_MS)}` : seconds(m)
    )
    return {
      line: `WebKit's own transport to api.synbox.io: first read ${said[0]}, second ${said[1]}${ms.includes(null) ? " (the flows relay these reads; a stall here has been this machine's VPN, not the site)" : ''}`,
      ms,
    }
  } catch (error) {
    return {
      line: `WebKit transport not measured: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
      ms: [],
    }
  } finally {
    await opened?.close()
  }
}

const describe = (v: { id: string } | string) =>
  typeof v === 'string' ? `none (${v})` : v.id

const esc = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')

const html = (
  title: string,
  rows: FlowResult[],
  writes: Write[],
  csp: CspViolation[],
  transport: string
) => {
  const row = (r: FlowResult) =>
    `<tr class="${r.pass ? 'ok' : 'bad'}"><td>${r.pass ? 'PASS' : 'FAIL'}</td><td>${r.flow}</td><td>${r.view}</td><td>${seconds(r.ms)}</td><td>${esc(r.evidence)}${r.screenshot === undefined ? '' : `<br><img src="${r.screenshot}" alt="">`}</td></tr>`
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{background:#111;color:#ddd;font:14px/1.4 system-ui;margin:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #333;padding:6px;text-align:left;vertical-align:top}.ok td:first-child{color:#6c6}.bad td:first-child{color:#f66}img{max-width:420px;margin-top:6px}</style>
<h1>${esc(title)}</h1><p>${esc(transport)}</p><table><tr><th></th><th>Flow</th><th>View</th><th>Time</th><th>Evidence</th></tr>${rows.map(row).join('')}</table>
<h2>Writes answered here (${writes.length})</h2><table>${writes.map((w) => `<tr class="${w.expected ? 'ok' : 'bad'}"><td>${w.rule}</td><td>${w.view}</td><td>${w.flow}</td><td>${w.method} ${esc(w.url)}</td></tr>`).join('')}</table>
<h2>CSP violations (${csp.length})</h2><table>${csp.map((c) => `<tr class="bad"><td>${c.view}</td><td>${c.flow}</td><td>${esc(c.what)}</td></tr>`).join('')}</table>`
}

export interface SmokeOutcome {
  pass: boolean
  report: string
}

/** Runs every flow against `url`; prints one line per flow and returns the verdict */
export const smoke = async (
  url: string,
  song?: string
): Promise<SmokeOutcome> => {
  const { origin } = new URL(url)
  const started = Date.now()
  const repo = repoAt(process.cwd())
  const dir = path.join(
    repo.main,
    '.reports',
    `${new Date().toISOString().slice(0, 10)}-smoke-${new URL(origin).hostname.split('.')[0]}`
  )
  mkdirSync(dir, { recursive: true })
  // Google Fonts from the bench's local copy: WebKit stalls on the live subsets (engines/browser.ts › replayFonts)
  replayFonts(storeDir(repo, 'bench', 'fixtures', 'fonts'))
  const picks = await pick(origin, song)
  console.log(
    `smoke ${origin}: library song ${describe(picks.library)}, search "${picks.query ?? ''}", chart song ${describe(picks.chart)}, not a song ${picks.notSong ?? 'none'}`
  )
  const log: Guard = { csp: [], flow: '', writes: [] }
  try {
    const transport = webkitTransport(origin)
    const perView = await Promise.all(
      ALL_VIEWS.map(async (view) => {
        const results: FlowResult[] = []
        for (const flow of FLOWS) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one flow at a time per view; the views run side by side
          let result = await runFlow(flow, view, origin, picks, log, dir)
          if (result.network === true) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- the same flow once more
            const again = await runFlow(
              flow,
              view,
              origin,
              picks,
              log,
              dir,
              true
            )
            result = { ...again, retried: result.evidence }
          }
          results.push(result)
        }
        return results
      })
    )
    const results = [...perView.flat(), await servedPages(origin, picks)]
    const unexpected = log.writes.filter((w) => !w.expected)
    const lines = [...FLOWS.map((f) => f.name), 'served-pages' as const].map(
      (name) => {
        const runs = results.filter((r) => r.flow === name)
        const pass = runs.every((r) => r.pass)
        const detail = runs
          .map((r) =>
            r.view === 'http'
              ? r.evidence
              : `${r.view}: ${r.pass ? '' : 'FAIL '}${r.evidence}${r.retried === undefined ? '' : ' (retried after this machine lost its connection)'}`
          )
          .join(' | ')
        return {
          line: `${pass ? 'PASS' : 'FAIL'}  ${name.padEnd(16)} ${detail}`,
          pass,
        }
      }
    )
    const csp = {
      line: `${log.csp.length === 0 ? 'PASS' : 'FAIL'}  ${'csp'.padEnd(16)} ${log.csp.length} violations across ${results.length - 1} flow runs in ${ALL_VIEWS.length} views${log.csp.length > 0 ? `: ${log.csp[0].view} ${log.csp[0].flow} ${log.csp[0].what}` : ''}`,
      pass: log.csp.length === 0,
    }
    const writes = {
      line: `${unexpected.length === 0 ? 'PASS' : 'FAIL'}  ${'no-writes'.padEnd(16)} ${log.writes.length} writes answered here (${[...new Set(log.writes.filter((w) => w.expected).map((w) => w.rule))].join(', ')}), ${unexpected.length} blocked${
        unexpected.length > 0
          ? `: ${unexpected
              .map((w) => `${w.method} ${w.url} (${w.view} ${w.flow})`)
              .slice(0, 3)
              .join('; ')}`
          : ''
      }`,
      pass: unexpected.length === 0,
    }
    // Local builds were four in five of the page loads Sentry held (2026-12-26): src/instrument.ts goes by the address
    const reports = log.writes.filter((w) => w.rule === 'sentry').length
    const reporting = reports > 0
    const local = new URL(origin).protocol === 'http:'
    const sentry = {
      line: `${reporting === local ? 'FAIL' : 'PASS'}  ${'sentry'.padEnd(16)} ${reports} reports, answered here; ${local ? 'a local build sends none' : 'a deployed copy sends some'}`,
      pass: reporting !== local,
    }
    for (const l of [...lines, csp, writes, sentry]) {
      console.log(l.line)
    }
    const webkit = await transport
    console.log(`INFO  ${'webkit-api'.padEnd(16)} ${webkit.line}`)
    const pass = [...lines, csp, writes, sentry].every((l) => l.pass)
    const title = `smoke ${pass ? 'PASS' : 'FAIL'} · ${origin} · ${new Date().toISOString().slice(0, 16)}`
    writeFileSync(
      path.join(dir, 'index.html'),
      html(title, results, log.writes, log.csp, webkit.line)
    )
    writeFileSync(
      path.join(dir, 'result.json'),
      JSON.stringify(
        {
          at: new Date().toISOString(),
          csp: log.csp,
          origin,
          pass,
          picks: {
            ...picks,
            karaokeIds: picks.karaokeIds.size,
            libraryIds: picks.libraryIds.size,
          },
          results,
          wallMs: Date.now() - started,
          webkitApiMs: webkit.ms,
          writes: log.writes,
        },
        null,
        2
      )
    )
    console.log(
      `smoke ${pass ? 'PASS' : 'FAIL'} in ${Math.round((Date.now() - started) / 1000)}s → ${path.join(dir, 'index.html')}`
    )
    return { pass, report: path.join(dir, 'index.html') }
  } finally {
    await closeBrowsers()
  }
}

declare global {
  interface Window {
    __smokeFill?: WeakMap<Element, number>
    __smokeCsp: (what: string) => Promise<void>
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { local: { type: 'boolean' }, song: { type: 'string' } },
  })
  const [url] = positionals
  if (values.local === true) {
    console.log(
      'local: building this checkout and serving it with netlify-cli (no Netlify build)'
    )
    const site = await serveLocalSite(process.cwd())
    let pass = false
    try {
      const outcome = await smoke(site.url, values.song)
      ;({ pass } = outcome)
    } finally {
      site.stop()
    }
    // What only a deployed copy shows (harness/local-site.ts)
    console.log(
      "local: not covered here, preview-only: variables set in Netlify's UI (the build read the main checkout's env file), the CDN cache, HTTPS"
    )
    process.exit(pass ? 0 : 1)
  }
  if (url === undefined || !url.startsWith('https://')) {
    console.error(
      'usage: bun harness/smoke.ts <https://deployed-copy> | --local [--song <library video id>], e.g. https://synbox.io'
    )
    process.exit(2)
  }
  const outcome = await smoke(url, values.song)
  process.exit(outcome.pass ? 0 : 1)
}

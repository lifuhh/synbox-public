// Playwright contexts for probes. Every run gets a fresh context (cold cache, no storage), the app's randomness
// seeded (the gallery shuffles), Sentry blocked, Google Fonts replayed, and an in-page recorder for marks,
// frames and layout.

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { chromium, webkit } from 'playwright'
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Page,
  Request,
  Route,
} from 'playwright'

import { isRecord, parseJson } from '../json'
import {
  backendOrigins,
  benchOrigins,
  libraryList,
  liveLookup,
  replayedGet,
  SITE_LIBRARY,
} from '../replay'
import { repoAt, storeDir } from '../store'
import type { Surface } from '../types'
import { RECORDER } from './recorder'
import { silenceAllMedia } from './silence'

const GOOGLE_FONTS = /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//u
// The writes a plain visit makes to the site's counters, on any origin (a local build proxies /api to the live
// Worker): a song's listen (src/lib/song-stats.ts › countListen) and the usage events (src/lib/usage.ts)
const SITE_COUNTERS = /\/api\/(?:songs\/[\w-]{11}\/listen|events)(?:\?|$)/u
const GENERATION_CHECK = /\/generation-check(?:\?|$)/u
export const YOUTUBE_IFRAME_API =
  /^https:\/\/www\.youtube\.com\/(?:iframe_api(?:\?|$)|s\/player\/[\w-]+\/www-widgetapi\.vflset\/)/u
/** On a relayed YouTube script the bench could not fetch: why, for the player's wait to report (probes/layout.ts) */
export const RELAY_ERROR = 'x-bench-relay-error'
let fontDir: string | null = null

/**
 * A YouTube iframe API script fetched with Bun's fetch and handed to the page. Not `route.fetch()`: Playwright's
 * fetch runs on node:http, whose parser refuses response headers over 16 KB, and youtube.com adds a 6 KB
 * `content-security-policy-report-only` header to about half its answers (17.4 KB of headers in all, 2026-10-30).
 * Each such answer failed the relay, WebKit reported "Blocked by Web Inspector", the app's loadYouTubeIframeApi
 * rejected and the player stayed loading: 9 of 20 player pages in pwa-landscape. A fetch that fails answers 502 with
 * its reason in RELAY_ERROR, so the wait names it instead of reading as a script that arrived
 */
const forwardedHeaders = async (request: Request): Promise<Headers> => {
  const headers = new Headers()
  for (const name of ['accept', 'accept-language', 'referer', 'user-agent']) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- four header reads of one request
    const value = await request.headerValue(name)
    if (value !== null) {
      headers.set(name, value)
    }
  }
  return headers
}

const fetchYouTubeScript = async (
  url: string,
  headers: Headers
): Promise<{
  body: Buffer
  headers: Record<string, string>
  status: number
}> =>
  await fetch(url, { headers })
    .then(async (response) => ({
      body: Buffer.from(await response.arrayBuffer()),
      headers: {
        'content-type':
          response.headers.get('content-type') ?? 'text/javascript',
      },
      status: response.status,
    }))
    .catch((error: unknown) => {
      const [reason = ''] = String(error).split('\n')
      return {
        body: Buffer.alloc(0),
        headers: { [RELAY_ERROR]: reason.replaceAll(/[^ -~]/gu, '?') },
        status: 502,
      }
    })

const relayYouTubeScript = async (route: Route): Promise<void> => {
  const request = route.request()
  await route.fulfill(
    await fetchYouTubeScript(request.url(), await forwardedHeaders(request))
  )
}

let youtubeDir: string | null = null
/** How long a recorded `iframe_api` is answered as it is; past this it is still answered, and fetched again behind it */
const IFRAME_API_FRESH_MS = 24 * 60 * 60 * 1000
/** Copies being fetched again, so pages asking at once start one fetch */
const refreshing = new Set<string>()

/**
 * The YouTube iframe API's two scripts answered from a local copy, recorded on first use, in both engines (set by
 * `check`; the smoke test, `views.ts` and `trend` keep the live scripts). On 2026-11-11 this machine's connection to
 * www.youtube.com stalled at times: Chromium waited 9 to 15 s for the 9 KB www-widgetapi.js in 3 of 46 player pages
 * (its headers in 0.2 s, then the body), a check's player audits waited 28 s for it (`player-iframe never fired`), and
 * curl took 0.5 s and then 4.1 s for iframe_api. The iframe is all these scripts make, so its wait was measuring the
 * network, not the app. www-widgetapi.js is named by its player version and served immutable (max-age one year), so
 * a copy is kept for good. iframe_api names the current version (YouTube rotates a few) and is served max-age=0: a
 * copy older than IFRAME_API_FRESH_MS is still answered, and fetched again behind it. Once recorded, no page waits on
 * the network for them. A first fetch that fails answers 502 with its reason in RELAY_ERROR
 */
export const replayYouTubeApi = (dir: string): void => {
  mkdirSync(dir, { recursive: true })
  youtubeDir = dir
}

/** The script fetched into `file`; null once it is there, else the failed answer */
const recordYouTubeScript = async (
  url: string,
  headers: Headers,
  file: string
): Promise<{ status: number; headers: Record<string, string> } | null> => {
  const answer = await fetchYouTubeScript(url, headers)
  if (answer.status !== 200) {
    return { headers: answer.headers, status: answer.status }
  }
  writeFileSync(`${file}.tmp`, answer.body)
  renameSync(`${file}.tmp`, file)
  return null
}

/** A copy fetched again behind the page; one that fails stays as it is, for a later page to try again */
const refreshYouTubeScript = async (
  url: string,
  headers: Headers,
  file: string
): Promise<void> => {
  refreshing.add(file)
  try {
    await recordYouTubeScript(url, headers, file)
  } catch {
    // The copy stays
  } finally {
    refreshing.delete(file)
  }
}

const fromYouTubeCache = async (route: Route, dir: string): Promise<void> => {
  const request = route.request()
  const url = request.url()
  const headers = await forwardedHeaders(request)
  const file = path.join(
    dir,
    createHash('sha256').update(url).digest('hex').slice(0, 24)
  )
  if (!existsSync(file)) {
    const failed = await recordYouTubeScript(url, headers, file)
    if (failed !== null) {
      await route.fulfill({ ...failed, body: '' })
      return
    }
  } else if (
    new URL(url).pathname.endsWith('/iframe_api') &&
    Date.now() - statSync(file).mtimeMs > IFRAME_API_FRESH_MS &&
    !refreshing.has(file)
  ) {
    void refreshYouTubeScript(url, headers, file)
  }
  await route.fulfill({
    body: readFileSync(file),
    headers: { 'content-type': 'text/javascript; charset=utf-8' },
  })
}

/**
 * Google Fonts answered from a local copy, recorded on first use. Live, Playwright's WebKit stalled on the ~60
 * parallel Noto Sans JP subset requests, so fonts never finished loading and every screenshot timed out
 * (2026-10-22), and font downloads were timing noise on every engine. The stylesheet differs by browser, so it is
 * keyed by user agent too; the font files are not.
 */
export const replayFonts = (dir: string): void => {
  mkdirSync(dir, { recursive: true })
  fontDir = dir
}

const fromFontCache = async (route: Route, dir: string): Promise<void> => {
  const request = route.request()
  const url = request.url()
  const agent = url.includes('fonts.googleapis.com')
    ? ((await request.headerValue('user-agent')) ?? '')
    : ''
  const file = path.join(
    dir,
    createHash('sha256').update(`${url}\n${agent}`).digest('hex').slice(0, 24)
  )
  if (!existsSync(file)) {
    const response = await fetch(url, { headers: { 'user-agent': agent } })
    if (!response.ok) {
      await route.abort()
      return
    }
    const body = Buffer.from(await response.arrayBuffer())
    const type = response.headers.get('content-type') ?? ''
    writeFileSync(`${file}.json`, JSON.stringify({ type, url }))
    writeFileSync(`${file}.tmp`, body)
    renameSync(`${file}.tmp`, file)
  }
  const { type } = parseJson(
    readFileSync(`${file}.json`, 'utf-8'),
    (v): v is { type: string } => isRecord(v) && typeof v.type === 'string',
    `font fixture ${file}.json`
  )
  await route.fulfill({
    body: readFileSync(file),
    headers: {
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=31536000',
      'content-type': type,
    },
  })
}

interface LookupReads {
  dir: string
  /** The recorded address a read is replayed from, or null for a request that is not a lookup read */
  key: (url: URL) => string | null
}
let lookupReads: LookupReads | null = null

/**
 * The reads that reach the lookup service, wherever the page asks for them: the service itself (a build with the live
 * address: the dev server, the local site), the gallery's song list (`/api/library/songs`: the dev server's proxy, the
 * local site's Netlify function; production's copy, replay.ts › libraryList) and karaoke timing from the Worker (`<api>/api/karaoke/<id>`), each keyed as the
 * bench server records it (server.ts › proxiesFrom), so all share one set of fixtures. The dev server's own karaoke
 * stand-in is left alone: it reads the local backend when one runs
 */
const readsOfLookup = (): LookupReads => {
  if (lookupReads === null) {
    const repo = repoAt(import.meta.dir)
    const { lookup, api } = backendOrigins(repo.top)
    const lookupOrigin = new URL(lookup).origin
    const apiOrigin = new URL(api).origin
    lookupReads = {
      dir: storeDir(repo, 'bench', 'fixtures'),
      key: (url) => {
        if (url.origin === lookupOrigin) {
          return url.href
        }
        // A bench server answers its own /api from the same fixtures, and is timed doing it
        if (benchOrigins.has(url.origin)) {
          return null
        }
        if (url.pathname === '/api/library/songs') {
          return SITE_LIBRARY
        }
        if (
          url.origin === apiOrigin &&
          url.pathname.startsWith('/api/karaoke/')
        ) {
          return url.href
        }
        return null
      },
    }
  }
  return lookupReads
}

const fromLookupFixtures = async (
  route: Route,
  reads: LookupReads
): Promise<void> => {
  const request = route.request()
  const key = reads.key(new URL(request.url()))
  const origin = await request.headerValue('origin')
  // The page may be on another origin (localhost) and send credentials, so CORS names it rather than *
  const cors: Record<string, string> =
    origin === null
      ? {}
      : {
          'access-control-allow-credentials': 'true',
          'access-control-allow-origin': origin,
          vary: 'Origin',
        }
  if (key === null) {
    await route.fallback()
  } else if (request.method() === 'OPTIONS') {
    await route.fulfill({
      headers: {
        ...cors,
        'access-control-allow-headers':
          (await request.headerValue('access-control-request-headers')) ?? '*',
        'access-control-allow-methods': 'GET',
      },
      status: 204,
    })
  } else if (request.method() === 'GET') {
    const { answer } =
      key === SITE_LIBRARY
        ? { answer: await libraryList(reads.dir) }
        : await replayedGet(
            reads.dir,
            key,
            await request.headerValue('accept'),
            true
          )
    await route.fulfill({
      body: answer.body,
      headers: {
        ...cors,
        'cache-control': 'no-store',
        'content-type': answer.contentType,
      },
      status: answer.status,
    })
  } else {
    await route.fallback()
  }
}

const SAFE = {
  landscape: { bottom: 21, left: 47, right: 47, top: 0 },
  narrow: { bottom: 0, left: 0, right: 0, top: 0 },
  portrait: { bottom: 34, left: 0, right: 0, top: 47 },
}

/** A phone's screen: its orientation's, or the 320px one */
const phoneKey = (surface: Extract<Surface, { kind: 'phone' }>) =>
  surface.narrow === true ? 'narrow' : surface.orientation

export const VIEWPORTS = {
  desktop: { height: 900, width: 1440 },
  landscape: { height: 390, width: 844 },
  narrow: { height: 568, width: 320 },
  portrait: { height: 844, width: 390 },
}

/** A named screen pages are opened on: by the layout audits in `check`, and by `harness/views.ts` */
export interface View {
  name: string
  label: string
  surface: Surface
}

const view = (name: string, surface: Surface): View => {
  const { width, height } =
    surface.kind === 'phone' ? VIEWPORTS[phoneKey(surface)] : VIEWPORTS.desktop
  const where =
    surface.kind === 'desktop'
      ? 'Chromium'
      : `WebKit, ${surface.installed === true ? 'installed app' : 'Safari'}`
  return { label: `${where}, ${width}×${height}`, name, surface }
}

const PORTRAIT = {
  engine: 'webkit',
  kind: 'phone',
  orientation: 'portrait',
} as const
const LANDSCAPE = { ...PORTRAIT, orientation: 'landscape' } as const

export const WEB = view('web', { engine: 'chromium', kind: 'desktop' })
export const PWA_PORTRAIT = view('pwa-portrait', {
  ...PORTRAIT,
  installed: true,
})
export const PWA_LANDSCAPE = view('pwa-landscape', {
  ...LANDSCAPE,
  installed: true,
})
export const SAFARI_PORTRAIT = view('safari-portrait', PORTRAIT)
export const SAFARI_LANDSCAPE = view('safari-landscape', LANDSCAPE)
/** iPhone Safari at 320px wide, where every page must still fit (WCAG 1.4.10 reflow): at rest and its states */
export const SAFARI_NARROW = view('safari-narrow', {
  ...PORTRAIT,
  narrow: true,
})

/**
 * "All views" (AGENTS.md): every UI change is checked in these three. The website on a monitor, and the app installed
 * on an iPhone (navigator.standalone) upright and on its side, each phone with the iPhone's safe areas
 */
export const ALL_VIEWS: View[] = [WEB, PWA_PORTRAIT, PWA_LANDSCAPE]

const browsers = new Map<string, Promise<Browser>>()

const CHROME = {
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  channel: 'chrome',
}

const launch = async (engine: Surface['engine']): Promise<Browser> => {
  let b = browsers.get(engine)
  if (!b) {
    b = engine === 'chromium' ? chromium.launch(CHROME) : webkit.launch()
    browsers.set(engine, b)
  }
  return await b
}

export const browserVersions = async (): Promise<{ chrome: string }> => {
  const chrome = await launch('chromium')
  return { chrome: chrome.version() }
}

export const closeBrowsers = async (): Promise<void> => {
  await Promise.all(
    [...browsers.values()].map(async (b) => {
      const browser = await b
      await browser.close()
    })
  )
  browsers.clear()
}

/**
 * A page in Playwright's own Chromium, not the bench's Google Chrome, silenced like every other context: on macOS
 * Chrome follows the system's Keyboard Navigation setting, which by default makes Tab skip buttons and links, so a
 * keyboard journey (probes/keyboard.ts) runs here. Its own browser, closed with the page
 */
export const openPlainChromium = async (viewport: {
  width: number
  height: number
}): Promise<{ page: Page; close: () => Promise<void> }> => {
  const browser = await chromium.launch({ args: ['--mute-audio'] })
  const context = await browser.newContext({ viewport })
  await context.addInitScript(silenceAllMedia)
  const page = await context.newPage()
  return {
    close: async () => {
      await browser.close()
    },
    page,
  }
}

export interface Opened {
  context: BrowserContext
  page: Page
  /** Phone safe areas injected into the page, so layout checks can test against them */
  safe: { top: number; bottom: number; left: number; right: number }
  close: () => Promise<void>
}

/**
 * `cpu`: slowdown for Chromium surfaces; WebKit has no equivalent and runs at full speed. `serviceWorkers: 'block'`
 * for a caller that must see every request: a route never sees what a service worker fetches (Playwright docs,
 * BrowserContext.route). `lookup`: the lookup service's reads come from the bench's fixtures (`replay`, unless
 * SYNBOX_LIVE_LOOKUP=1) or from the service (`live`: the smoke test of a deployed copy). `scale` overrides the device scale (README captures want 2× desktop); `video` records the
 * page into that folder as WebM, at the viewport size times `video.scale`
 */
// A View passed by mistake (an untyped script) has no engine: it opened WebKit at desktop size, and its numbers
// were reported as the installed app's (2026-11-28)
const assertSurface = (surface: Surface) => {
  if (surface.engine !== 'chromium' && surface.engine !== 'webkit') {
    throw new Error('open takes a surface (PWA_PORTRAIT.surface), not a view')
  }
}

const contextOf = async (
  engine: Surface['engine'],
  settings: BrowserContextOptions,
  profile = false
) => {
  if (!profile) {
    const browser = await launch(engine)
    const context = await browser.newContext(settings)
    return {
      close: async () => {
        await context.close()
      },
      context,
    }
  }
  const folder = mkdtempSync(path.join(tmpdir(), 'synbox-profile-'))
  const context =
    engine === 'chromium'
      ? await chromium.launchPersistentContext(folder, {
          ...CHROME,
          ...settings,
        })
      : await webkit.launchPersistentContext(folder, settings)
  return {
    close: async () => {
      await context.close()
      rmSync(folder, { force: true, recursive: true })
    },
    context,
  }
}

export const open = async (
  surface: Surface,
  opts: {
    cpu?: number
    lookup?: 'replay' | 'live'
    scale?: number
    /** A browser of its own with an empty profile on disk, as a visitor's. Every other context is a private window, where
     *  Chrome ignores a preconnect and WebKit keeps nothing in its cache */
    profile?: boolean
    /** A proxy the page goes through (engines/line.ts) */
    proxy?: { server: string }
    serviceWorkers?: 'allow' | 'block'
    video?: { dir: string; scale: number }
  } = {}
): Promise<Opened> => {
  assertSurface(surface)
  const phone = surface.kind === 'phone'
  const viewport = phone ? VIEWPORTS[phoneKey(surface)] : VIEWPORTS.desktop
  const settings: BrowserContextOptions = {
    deviceScaleFactor: opts.scale ?? (phone ? 3 : 1),
    hasTouch: phone,
    isMobile: phone,
    ...(opts.video === undefined
      ? {}
      : {
          recordVideo: {
            dir: opts.video.dir,
            size: {
              height: viewport.height * opts.video.scale,
              width: viewport.width * opts.video.scale,
            },
          },
        }),
    proxy: opts.proxy,
    serviceWorkers: opts.serviceWorkers ?? 'allow',
    viewport,
  }
  const { close, context } = await contextOf(
    surface.engine,
    settings,
    opts.profile
  )
  await context.route(/sentry\.io/u, async (route) => {
    await route.abort()
  })
  // A page visit counts a listen and sends usage events to the live auth Worker. Every run is a fresh browser, so a
  // new guest device: before this, the bench's player song (6rG_irmOQsM) gained ~2,200 listens (2026-10-27). Answered
  // here, as harness/smoke.ts › WRITE_RULES does, so no run adds to the numbers
  await context.route(SITE_COUNTERS, async (route) => {
    await (route.request().method() === 'POST'
      ? route.fulfill({ json: { ok: true } })
      : route.fallback())
  })
  // A field holding a new song's link asks the generation service whether it takes the song, to start it early
  // (src/lib/generation/stream.ts › warmGeneration). Answered "yes" here, as smoke.ts › WRITE_RULES does: a run
  // never starts the billed service, and a local build's backend address has nothing behind it, which WebKit
  // reports as a page error
  await context.route(GENERATION_CHECK, async (route) => {
    const request = route.request()
    const cors = {
      'access-control-allow-headers':
        (await request.headerValue('access-control-request-headers')) ?? '',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-origin':
        (await request.headerValue('origin')) ?? '*',
    }
    await (request.method() === 'OPTIONS'
      ? route.fulfill({ headers: cors, status: 204 })
      : route.fulfill({ headers: cors, json: { ok: true } }))
  })
  // The lookup service scales to zero and is billed while it is up; test runs kept it awake most of the day
  // (2026-10-27), so a run reads what an earlier one recorded and wakes it only for a read nobody has recorded
  if ((opts.lookup ?? (liveLookup() ? 'live' : 'replay')) === 'replay') {
    const reads = readsOfLookup()
    await context.route(
      (url) => reads.key(url) !== null,
      async (route) => {
        await fromLookupFixtures(route, reads)
      }
    )
  }
  if (fontDir !== null) {
    const dir = fontDir
    await context.route(GOOGLE_FONTS, async (route) => {
      await fromFontCache(route, dir)
    })
  }
  // The YouTube iframe API's two scripts (iframe_api, then the www-widgetapi.js it names) are all the player needs to
  // put its iframe in the page (`player-iframe`). In WebKit the bench fetches them: in one full check (2026-10-27)
  // every WebKit player page for ~3 minutes, retries included, never got the iframe within 30 s while the same views
  // had it in ~5 s before, and the page under a load of 32 had it in 1.5 s, so the wait was on WebKit's own
  // connection to youtube.com, not the machine's load. In `check` both engines get them from a local copy instead
  // (replayYouTubeApi)
  if (youtubeDir !== null) {
    const dir = youtubeDir
    await context.route(YOUTUBE_IFRAME_API, async (route) => {
      await fromYouTubeCache(route, dir)
    })
  } else if (surface.engine === 'webkit') {
    await context.route(YOUTUBE_IFRAME_API, relayYouTubeScript)
  }
  // Before anything else, so no frame plays a sound: WebKit has no --mute-audio
  await context.addInitScript(silenceAllMedia)
  await context.addInitScript(RECORDER)
  const safe = phone
    ? SAFE[phoneKey(surface)]
    : { bottom: 0, left: 0, right: 0, top: 0 }
  if (phone) {
    // Playwright reports no safe areas, and the app reads env(safe-area-inset-*) both through its own variables
    // and directly (Tailwind inlines `pt-safe-top`). Rewriting every env() in the page's stylesheets to the
    // iPhone's insets reproduces what Safari computes, wherever the app reads it.
    await context.addInitScript((inset) => {
      const env =
        /env\(\s*safe-area-inset-(?<side>top|bottom|left|right)\s*(?:,[^()]*(?:\([^()]*\))?[^()]*)?\)/gu
      const done = new WeakSet<CSSStyleSheet>()
      const rewrite = (rules: CSSRuleList) => {
        for (const rule of rules) {
          if (rule instanceof CSSStyleRule || rule instanceof CSSFontFaceRule) {
            const { style } = rule
            for (let i = 0; i < style.length; i += 1) {
              const name = style.item(i)
              const value = style.getPropertyValue(name)
              if (value.includes('safe-area-inset')) {
                style.setProperty(
                  name,
                  value.replaceAll(
                    env,
                    (_, side: keyof typeof inset) => `${inset[side]}px`
                  ),
                  style.getPropertyPriority(name)
                )
              }
            }
          }
          if ('cssRules' in rule && rule.cssRules instanceof CSSRuleList) {
            rewrite(rule.cssRules)
          }
        }
      }
      const apply = () => {
        for (const sheet of document.styleSheets) {
          if (!done.has(sheet)) {
            try {
              rewrite(sheet.cssRules)
              done.add(sheet)
            } catch {
              // A cross-origin sheet (Google Fonts) can't be read and has no insets
            }
          }
        }
      }
      document.addEventListener('DOMContentLoaded', apply)
      document.addEventListener('load', apply, true)
      new MutationObserver(apply).observe(document, {
        childList: true,
        subtree: true,
      })
    }, safe)
  }
  if (phone && surface.installed === true) {
    // iOS reports an app opened from the Home Screen through navigator.standalone, which the app reads for its
    // installed layout (src/lib/pwa.ts › isStandalone). CSS `display-mode: standalone` can't be emulated; the app
    // uses it only to work around an iOS bug the lab doesn't have
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'standalone', {
        configurable: true,
        get: () => true,
      })
    })
  }
  const page = await context.newPage()
  if (surface.engine === 'chromium' && opts.cpu !== undefined && opts.cpu > 1) {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.cpu })
  }
  return {
    close,
    context,
    page,
    safe,
  }
}

/** Waits for a recorder mark and returns its time (ms after navigation start), or throws with what was seen */
export const mark = async (
  page: Page,
  name: string,
  timeoutMs = 30_000
): Promise<number> => {
  const handle = await page
    // Polled on a timer, not on animation frames: inside a full check a WebKit player page sometimes stopped
    // running frames, and a 1 s look then never returned until the audit's time limit (2026-10-24, 3 in 13 runs)
    .waitForFunction((n) => window.__bench.marks[n], name, {
      polling: 100,
      timeout: timeoutMs,
    })
    .catch(async () => {
      const seen = await page.evaluate(() => Object.keys(window.__bench.marks))
      throw new Error(
        `mark "${name}" never fired within ${timeoutMs}ms; saw: ${seen.join(', ') || 'none'}`
      )
    })
  return await handle.jsonValue()
}

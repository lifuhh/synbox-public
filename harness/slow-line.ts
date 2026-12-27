// How soon Home's largest picture is in on a slow phone line, for two or more builds side by side, in Chromium and in
// WebKit. For a change to what a first visit asks for, or in what order: a priority, a preload, a preconnect, a list
// that asks for less. cdp-perf and `trend` slow each request inside the browser, so they see neither the setting up of
// connections nor the order a server answers in, and called such changes wrongly in both directions (README.md).
//
//   bun harness/slow-line.ts <base> <candidate>… [--loads 10] [--engine chromium,webkit] [--no-fonts]
//                            [--mbps 1.47] [--rtt 562] [--cpu 4] [--picture 'img[fetchpriority=high]']
//
// A side is a git ref, `.` for this working tree, or the folder of a build (a copy with its index.html edited is the
// quickest way to try a preload). Decide the number of loads before the run. Read-only: every write is refused.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import type { Page, Request } from 'playwright'

import { buildRef, buildWorkingTree } from './bench/build'
import { closeBrowsers, open } from './bench/engines/browser'
import { SITE_HOST, slowLine } from './bench/engines/line'
import { mannWhitney, median } from './bench/scorer/stats'
import { serveBuild } from './bench/server'
import type { BenchServer } from './bench/server'
import { repoAt, storeDir } from './bench/store'
import type { Surface } from './bench/types'

const LANES = 4
const PICTURE_MS = 45_000
const ANSWER_MS = 5000
// What the first screen still asks for once its largest picture is in
const AFTER_MS = 1000
// The lists are shuffled by Math.random. It answers one of these, the same on every side, so that both time the same
// pictures: their sizes differ by more than most changes save
const SHUFFLES = [0.1, 0.9]

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    cpu: { default: '4', type: 'string' },
    engine: { default: 'chromium,webkit', type: 'string' },
    loads: { default: '10', type: 'string' },
    mbps: { default: '1.47', type: 'string' },
    'no-fonts': { default: false, type: 'boolean' },
    picture: { default: 'img[fetchpriority=high]', type: 'string' },
    rtt: { default: '562', type: 'string' },
  },
})
if (positionals.length < 2) {
  console.error(
    'usage: bun harness/slow-line.ts <base> <candidate>… [--loads N] [--engine chromium,webkit] [--no-fonts] [--mbps N] [--rtt MS] [--cpu N] [--picture CSS]'
  )
  process.exit(1)
}
const numberOf = (name: 'cpu' | 'loads' | 'mbps' | 'rtt') => {
  const value = Number(flags[name])
  if (!(value > 0)) {
    throw new Error(`--${name} must be a number above 0, not "${flags[name]}"`)
  }
  return value
}
const cpu = numberOf('cpu')
const loads = numberOf('loads')
const mbps = numberOf('mbps')
const roundTrip = numberOf('rtt')
const hosts = flags['no-fonts']
  ? /^i\.ytimg\.com$/u
  : /^(?:i\.ytimg\.com|fonts\.(?:googleapis|gstatic)\.com)$/u

const ENGINES = ['chromium', 'webkit'] as const
type Engine = (typeof ENGINES)[number]
const engines = ENGINES.filter((engine) =>
  flags.engine.split(',').includes(engine)
)
if (engines.length === 0) {
  throw new Error(`--engine: ${ENGINES.join(', ')} or both`)
}

interface Load {
  /** First paint, the picture asked for, the picture in: ms after the page was asked for */
  painted: number
  asked: number
  here: number
  /** The site's own addresses asked for more than once */
  again: string[]
}

declare global {
  interface Window {
    __picture?: { at: number; url: string }
  }
}

// In the page, before anything else
const watch = ({ picture, random }: { picture: string; random: number }) => {
  Math.random = () => random
  // The site's name on the line is not a secure one, and only a secure page has it
  if (!isSecureContext) {
    crypto.randomUUID = () => '00000000-0000-4000-8000-000000000000'
  }
  // The first picture marked, by address: on a slow line the row moves on (after 6 s) before it is in, and takes the mark
  // with it. The load then never ended (2026-12-26, WebKit)
  let marked: string | null = null
  new MutationObserver(() => {
    const first = document.querySelector(picture)
    if (
      marked === null &&
      first instanceof HTMLImageElement &&
      first.src !== ''
    ) {
      marked = first.src
    }
  }).observe(document, { attributes: true, childList: true, subtree: true })
  document.addEventListener(
    'load',
    ({ target }) => {
      if (
        window.__picture === undefined &&
        target instanceof HTMLImageElement &&
        (target.matches(picture) || target.src === marked)
      ) {
        window.__picture = { at: performance.now(), url: target.currentSrc }
      }
    },
    true
  )
}

const SURFACES: Record<Engine, Surface> = {
  chromium: { engine: 'chromium', kind: 'phone', orientation: 'portrait' },
  webkit: { engine: 'webkit', kind: 'phone', orientation: 'portrait' },
}

/** What a load whose picture never came was doing: its pictures, what was asked for and what was still open */
const stateOf = async (page: Page, waiting: string[], asked: string[]) => {
  const pictures = await Promise.race([
    page
      .evaluate(() =>
        [...document.images].map(
          (image) =>
            `${image.fetchPriority} ${image.complete ? `in, ${image.naturalWidth}px` : 'not in'} ${image.src}`
        )
      )
      .catch((error: unknown) => [String(error)]),
    // A page that hangs answers nothing
    setTimeout(ANSWER_MS, ['the page does not answer']),
  ])
  return Object.entries({
    'asked for': asked,
    pictures,
    'still open': waiting,
  })
    .map(([name, list]) => [`  ${name}:`, ...list].join('\n    '))
    .join('\n')
}

const load = async (
  server: BenchServer,
  engine: Engine,
  random: number
): Promise<Load> => {
  const line = await slowLine({ hosts, mbps, roundTrip })
  const { context, page, close } = await open(SURFACES[engine], {
    cpu,
    profile: true,
    proxy: { server: line.server },
    serviceWorkers: 'block',
  })
  const asked: string[] = []
  const waiting = new Map<Request, string>()
  const begun = performance.now()
  page.on('request', (request) => {
    const at = Math.round(performance.now() - begun)
    asked.push(`${at} ms ${request.url()}`)
    waiting.set(request, request.url())
  })
  page.on('requestfinished', (request) => {
    waiting.delete(request)
  })
  page.on('requestfailed', (request) => {
    waiting.delete(request)
  })
  try {
    // A routed context has no browser cache. The line refuses what the routes would have answered
    await context.unrouteAll()
    await page.addInitScript(watch, { picture: flags.picture, random })
    const { port } = new URL(server.origin)
    await page.goto(`http://${SITE_HOST}:${port}/`, { waitUntil: 'commit' })
    await page
      .waitForFunction(() => window.__picture !== undefined, undefined, {
        polling: 100,
        timeout: PICTURE_MS,
      })
      .catch(async () => {
        throw new Error(
          `the picture was not in after ${PICTURE_MS / 1000} s\n${await stateOf(page, [...waiting.values()], asked)}`
        )
      })
    await page.waitForTimeout(AFTER_MS)
    const times = await page.evaluate(() => {
      const { at = 0, url = '' } = window.__picture ?? {}
      return {
        asked: performance.getEntriesByName(url)[0]?.startTime ?? 0,
        here: at,
        painted:
          performance.getEntriesByName('first-contentful-paint')[0]
            ?.startTime ?? 0,
      }
    })
    return {
      ...times,
      again: [
        ...new Set(
          line.asked.filter((one, index) => line.asked.indexOf(one) < index)
        ),
      ],
    }
  } finally {
    await close()
    line.close()
  }
}

const repo = repoAt(process.cwd())
const say = (message: string) => {
  console.log(`· ${message}`)
}
const buildOf = async (side: string) => {
  if (side === '.') {
    return await buildWorkingTree(repo, say)
  }
  if (existsSync(path.join(side, 'index.html')) && path.isAbsolute(side)) {
    return side
  }
  const sha = execFileSync(
    'git',
    ['-C', repo.top, 'rev-parse', '--verify', `${side}^{commit}`],
    { encoding: 'utf-8' }
  ).trim()
  const { dist } = await buildRef(repo, sha, say)
  return dist
}

const sides: { name: string; server: BenchServer }[] = []
for (const side of positionals) {
  sides.push({
    name: path.basename(side) === '.' ? 'working tree' : path.basename(side),
    server: serveBuild({
      // As the live site answers it, so that an early request for it can be used again
      apiCache: { '/api/recommendations': 'public,max-age=60' },
      // oxlint-disable-next-line no-await-in-loop -- one build at a time
      distDir: await buildOf(side),
      fixturesDir: storeDir(repo, 'bench', 'fixtures'),
      mode: 'replay',
      repoTop: repo.top,
    }),
  })
}

const results = new Map<string, Load[]>()
const keyOf = (engine: Engine, name: string) => `${engine} ${name}`
const rounds = Array.from({ length: loads }, (_, round) =>
  engines.map((engine) => ({ engine, round }))
).flat()
const left = rounds.values()
await Promise.all(
  Array.from({ length: LANES }, async () => {
    for (const { engine, round } of left) {
      // The sides take turns to begin, each for one round of every shuffle
      const first = Math.floor(round / SHUFFLES.length) % sides.length
      for (const { name, server } of [
        ...sides.slice(first),
        ...sides.slice(0, first),
      ]) {
        const random = SHUFFLES[round % SHUFFLES.length]
        try {
          // oxlint-disable-next-line no-await-in-loop -- a lane's loads run one after another
          const one = await load(server, engine, random)
          const key = keyOf(engine, name)
          results.set(key, [...(results.get(key) ?? []), one])
        } catch (error) {
          console.log(
            `no sample: ${name} in ${engine}, list order ${random}: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
  })
)

const ms = (value: number) => `${Math.round(value).toLocaleString('en-US')} ms`
/** The middle of every difference between the two sides: what a load typically gains or loses */
const typical = (base: number[], other: number[]) =>
  median(other.flatMap((x) => base.map((y) => x - y)))
const against = (
  what: string,
  base: Load[],
  other: Load[],
  key: 'here' | 'painted'
) => {
  const from = base.map((one) => one[key])
  const to = other.map((one) => one[key])
  const difference = Math.round(typical(from, to))
  return `${what} ${difference > 0 ? '+' : ''}${difference} ms (p ${mannWhitney(from, to).toFixed(3)})`
}

console.log(
  `\n${mbps} Mbps, ${roundTrip} ms round trip, Chromium at ${cpu}x CPU, ${flags['no-fonts'] ? 'without' : 'with'} the web fonts. Medians; a difference is what a load typically gains or loses, p from Mann-Whitney U, two-sided`
)
for (const engine of engines) {
  console.log(`\n${engine}`)
  const base = results.get(keyOf(engine, sides[0].name)) ?? []
  for (const [index, { name }] of sides.entries()) {
    const own = results.get(keyOf(engine, name)) ?? []
    const at = (key: 'asked' | 'here' | 'painted') =>
      ms(median(own.map((one) => one[key])))
    const again = [...new Set(own.flatMap((one) => one.again))]
    console.log(
      own.length === 0
        ? `  ${name}: no sample`
        : [
            `  ${name}: ${own.length} loads, first paint ${at('painted')}, picture asked for ${at('asked')}, in ${at('here')}`,
            ...(index === 0 || base.length === 0
              ? []
              : [
                  `    against ${sides[0].name}: ${against('picture', base, own, 'here')}, ${against('first paint', base, own, 'painted')}`,
                ]),
            ...(again.length === 0
              ? []
              : [`    asked for more than once: ${again.join(', ')}`]),
          ].join('\n')
    )
  }
}
await closeBrowsers()
for (const { server } of sides) {
  server.stop()
}
process.exit(0)

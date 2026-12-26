// The song across the player page and the installed app's mini bar (WebKit, 390×844), against a stand-in for YouTube's
// player (engines/fake-youtube.ts), since a headless browser can't bring the real one to a song's end or make it hang.
//
// Five visits, side by side, each on its own page:
// - ends: a song set to Repeat Once ends in the bar (it plays again), ends again (the queue's next song), and that
//   one ends on the player page (the queue's next).
// - list: a song ends in the bar with a chip picked whose songs were all played lately: the whole list goes on.
// - stuck: the next song never gets past buffering: the player is built again, then the bar offers Retry, which plays
//   it once it can.
// - offline: the next song fails with no connection: back online, the player is built again.
// - return: down to the bar and back up, twice, then paused in the bar and back up. Sound needs a tap on the player,
//   as on an iPhone, and is given once.
//
// Counted:
// - endsNotOne: ends that didn't lead to exactly one song, the right one, playing, taken off the queue once and
//   counted as one listen.
// - stallsLeft: steps of `stuck` and `offline` that never came.
// - pauseOverSilence: visits where the bar showed Pause for over SILENCE_MS while nothing played. Only the time between
//   two looks that came when due counts: a look that came late says nothing of what the bar showed before it. Over the
//   limit only with that time counted is undecided: the visit is made again, VISITS times at most, never passed.
// - returnFaults: trips where the time jumped, the song was cued again, the player was built again or its frame
//   reloaded, the sound or the playing state was lost, or a listen was counted again.
//
// Every wait has room for a slow machine; none of the rules is on how fast something happens but SILENCE_MS.

import { writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page } from 'playwright'

import { open, PWA_PORTRAIT } from '../engines/browser'
import type { FakeEvent, FakePlan, FakeState } from '../engines/fake-youtube'
import { fakeYouTube } from '../engines/fake-youtube'
import type { BenchContext, Sample } from '../types'

const LIMIT_MS = 120_000
const SILENCE_MS = 1000
const SAMPLE_MS = 100
/** A look later than this after the one before was held up, by the page or the machine */
const LATE_LOOK_MS = 2 * SAMPLE_MS
const VISITS = 3
/** The stage's end guard stops a song a second before its end, so this is just short of it */
const NEAR_END_SEC = 1.5
/** From an end to everything it leads to, with time for a second, wrong song to follow */
const END_SETTLES_MS = 3000
/** The app waits 10 s (STALL_MS) before the rebuild and again before Retry; half as much over it */
const STALL_LIMIT_MS = 15_000
/** How far a trip may move the song from the time that passed, both read in the page in one go: a reading that is slow to
 *  come back on a busy machine then counts for nothing */
const JUMP_SEC = 0.7

export const MINI_BAR_FINDINGS = [
  'endsNotOne',
  'stallsLeft',
  'pauseOverSilence',
  'returnFaults',
] as const
type Finding = (typeof MINI_BAR_FINDINGS)[number]

/** Songs of the library, playing first, then the queue */
const PLAYING = 'ZRtdQ81jPUQ'
const QUEUE = ['sOiMD45QGLs', 'oZpYEEcvu5I', 'K1Tz2yNmamI']

const listSong = (videoId: string) => ({
  author: 'Bench',
  thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  title: `Song ${videoId}`,
  videoId,
})

declare global {
  interface Window {
    __silence?: { most: number; seen: number }
  }
}

interface Visit {
  page: Page
  listens: string[]
  /** Broken rules, with what was seen */
  broken: { finding: Finding; note: string }[]
  /** Why nobody can say whether a rule was broken, or null */
  undecided: string | null
}

const yt = async (page: Page): Promise<FakeState> => {
  const state = await page.evaluate(() => window.__yt.state())
  if (state === null) {
    throw new Error('the app built no player')
  }
  return state
}

/** What the player was told since `from` (a length of the log) */
const logSince = async (page: Page, from: number): Promise<FakeEvent[]> =>
  await page.evaluate((n) => window.__yt.log.slice(n), from)
const logLength = async (page: Page): Promise<number> =>
  await page.evaluate(() => window.__yt.log.length)

const until = async (
  page: Page,
  what: string,
  test: (arg: string) => boolean,
  arg = '',
  timeout = 15_000
): Promise<void> => {
  await page
    .waitForFunction(test, arg, { polling: SAMPLE_MS, timeout })
    .catch(() => {
      throw new Error(`${what} never came within ${timeout / 1000}s`)
    })
}
const came = async (wait: Promise<void>): Promise<boolean> =>
  await wait.then(() => true).catch(() => false)

const barLoaded = async (page: Page) => {
  await until(page, 'the mini bar’s code', () =>
    performance
      .getEntriesByType('resource')
      .some((entry) => entry.name.includes('/mini-bar'))
  )
}

const isPlaying = (videoId: string) => {
  const state = window.__yt.state()
  return state?.playing === true && state.videoId === videoId
}
/** The bar's one button that plays, pauses or retries */
const BAR_BUTTON =
  '[data-resume-box] button:is([aria-label=Play],[aria-label=Pause],[aria-label=Retry])'

/** A song playing on the player page, the mini bar's code loaded */
const visit = async (
  origin: string,
  plan: Partial<FakePlan>,
  stored: Record<string, unknown>,
  run: (v: Visit) => Promise<void>
): Promise<Visit> => {
  const { page, close } = await open(PWA_PORTRAIT.surface)
  const v: Visit = { broken: [], listens: [], page, undecided: null }
  try {
    page.on('request', (request) => {
      const listen = /\/api\/songs\/(?<id>[\w-]{11})\/listen/u.exec(
        request.url()
      )
      if (request.method() === 'POST' && listen?.groups !== undefined) {
        v.listens.push(listen.groups.id)
      }
    })
    await fakeYouTube(page, plan)
    await page.addInitScript((values) => {
      if (window === window.top && localStorage.getItem('miniBar') === null) {
        localStorage.setItem('miniBar', 'seeded')
        for (const [key, value] of Object.entries(values)) {
          localStorage.setItem(key, JSON.stringify(value))
        }
      }
    }, stored)
    await page.goto(`${origin}/v/${PLAYING}`, { waitUntil: 'commit' })
    await until(page, 'the first song playing', isPlaying, PLAYING, 30_000)
    await barLoaded(page)
    await run(v)
    return v
  } finally {
    await close()
  }
}

/** Down to the bar, from which on every sample asks whether it shows Pause over silence */
const minimise = async (page: Page) => {
  await page.evaluate(() => {
    document
      .querySelector<HTMLElement>('button[aria-label="Minimize Player"]')
      ?.click()
  })
  await until(
    page,
    'the mini bar',
    () => document.querySelector('[data-resume-box]') !== null
  )
}
const expand = async (page: Page) => {
  await page.locator('[data-resume-box] a').tap()
  await until(
    page,
    'the player page',
    () =>
      document.querySelector('[data-player-stage]') !== null &&
      document.querySelector('[data-resume-box]') === null
  )
}

/**
 * The longest the bar showed Pause with nothing playing, watched from now on: `seen` by looks that came when due, and
 * `most`, with the time before late looks too
 */
const watchSilence = async (page: Page) => {
  await page.evaluate(
    ({ every, late }) => {
      const longest = { most: 0, seen: 0 }
      window.__silence = longest
      let span = { most: 0, seen: 0 }
      let silent = false
      let last = performance.now()
      setInterval(() => {
        const now = performance.now()
        const passed = now - last
        last = now
        const before = silent
        silent =
          document.querySelector('[data-resume-box] svg.lucide-pause') !==
            null && window.__yt.state()?.playing !== true
        if (!silent) {
          span = { most: 0, seen: 0 }
        } else if (before) {
          span.most += passed
          span.seen += passed > late ? 0 : passed
        }
        longest.most = Math.max(longest.most, span.most)
        longest.seen = Math.max(longest.seen, span.seen)
      }, every)
    },
    { every: SAMPLE_MS, late: LATE_LOOK_MS }
  )
}
const judgeSilence = async (v: Visit, name: string) => {
  const { most, seen } = await v.page.evaluate(
    () => window.__silence ?? { most: 0, seen: 0 }
  )
  if (seen > SILENCE_MS) {
    v.broken.push({
      finding: 'pauseOverSilence',
      note: `${name}: Pause shown for ${(seen / 1000).toFixed(1)}s with nothing playing`,
    })
  } else if (most > SILENCE_MS) {
    v.undecided = `${name}: Pause over silence for ${(seen / 1000).toFixed(1)}s to ${(most / 1000).toFixed(1)}s, the page held up`
  }
}

/** The playing song brought to its end, and what followed */
const end = async (page: Page) => {
  const from = await logLength(page)
  await page.evaluate((sec) => {
    window.__yt.nearEnd(sec)
  }, NEAR_END_SEC)
  await page.waitForTimeout(NEAR_END_SEC * 1000 + END_SETTLES_MS)
  const log = await logSince(page, from)
  return {
    cued: log.filter((e) => e.what === 'cue').map((e) => e.videoId),
    restarts: log.filter((e) => e.what === 'restart').length,
    state: await yt(page),
  }
}

const queued = async (page: Page): Promise<string[]> =>
  await page.evaluate(() => {
    const songs: unknown = JSON.parse(
      localStorage.getItem('listeningQueue') ?? '[]'
    )
    return Array.isArray(songs)
      ? songs.map((song: { videoId: string }) => song.videoId)
      : []
  })

/** One end that must play the queue's `next`, leave `rest` in it and count one listen */
const endInto = async (v: Visit, where: string, next: string, rest: string) => {
  const before = v.listens.length
  const { cued, state } = await end(v.page)
  const left = await queued(v.page)
  const listens = v.listens.slice(before).join(' ')
  const right =
    cued.join(' ') === next &&
    state.playing &&
    state.videoId === next &&
    left.join(' ') === rest &&
    listens === next
  if (!right) {
    v.broken.push({
      finding: 'endsNotOne',
      note: `${where}: cued ${cued.length} (${cued.slice(0, 5).join(' ') || 'none'}), ${state.playing ? 'playing' : 'silent'} on ${state.videoId}, listens "${listens}", queue "${left.join(' ')}"; expected ${next}, then "${rest}"`,
    })
  }
}

const ends = async (origin: string): Promise<Visit> =>
  await visit(
    origin,
    {},
    { listeningQueue: QUEUE.map((id) => listSong(id)) },
    async (v) => {
      const { page } = v
      await watchSilence(page)
      // Off, Repeat, Repeat Once
      for (let press = 0; press < 2; press += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one press after the other
        await page.evaluate(() => {
          document
            .querySelector<HTMLElement>('button[aria-label="Repeat"]')
            ?.click()
        })
        // oxlint-disable-next-line eslint/no-await-in-loop -- one press after the other
        await page.waitForTimeout(100)
      }
      await minimise(page)
      const again = await end(page)
      if (
        again.cued.length > 0 ||
        again.restarts !== 1 ||
        !again.state.playing
      ) {
        v.broken.push({
          finding: 'endsNotOne',
          note: `Repeat Once in the bar: ${again.restarts} restart(s), cued ${again.cued.join(' ') || 'none'}, ${again.state.playing ? 'playing' : 'silent'}`,
        })
      }
      await endInto(v, 'in the bar', QUEUE[0], `${QUEUE[1]} ${QUEUE[2]}`)
      await expand(page)
      await endInto(v, 'on the page', QUEUE[1], QUEUE[2])
      await judgeSilence(v, 'ends')
    }
  )

/** The smallest chip over Up Next, picked; the songs it lists */
const pickChip = async (page: Page, label: string | null) => {
  const chips = page.locator('section[aria-label="Up Next"] fieldset button')
  await chips.first().waitFor({ timeout: 15_000 })
  const labels = await chips.allTextContents()
  const listed = async () =>
    await page.evaluate(() => [
      ...new Set(
        [
          ...document.querySelectorAll<HTMLAnchorElement>(
            'section[aria-label="Up Next"] a[href^="/v/"]'
          ),
        ].map((a) => new URL(a.href).pathname.slice(3))
      ),
    ])
  let best: { label: string; ids: string[] } | null = null
  for (const text of label === null ? labels.slice(1) : [label]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one chip after the other
    await chips.filter({ hasText: text }).first().tap()
    // oxlint-disable-next-line eslint/no-await-in-loop -- one chip after the other
    await page.waitForTimeout(200)
    // oxlint-disable-next-line eslint/no-await-in-loop -- one chip after the other
    const ids = await listed()
    if (ids.length > 0 && (best === null || ids.length < best.ids.length)) {
      best = { ids, label: text }
    }
  }
  if (best === null) {
    throw new Error(`no chip over Up Next lists a song: ${labels.join(', ')}`)
  }
  return best
}

const list = async (origin: string): Promise<Visit> =>
  await visit(origin, {}, {}, async (v) => {
    const { page } = v
    const { ids, label } = await pickChip(page, null)
    await page.evaluate(
      (songs) => {
        localStorage.setItem('history', JSON.stringify(songs))
      },
      ids.map((id) => ({ ...listSong(id), timestamp: Date.now() }))
    )
    await page.reload({ waitUntil: 'commit' })
    await until(page, 'the first song playing', isPlaying, PLAYING, 30_000)
    await barLoaded(page)
    await pickChip(page, label)
    await minimise(page)
    const { cued, state } = await end(page)
    if (cued.length !== 1 || !state.playing || ids.includes(cued[0])) {
      v.broken.push({
        finding: 'endsNotOne',
        note: `"${label}" (${ids.length} songs, all played) in the bar: cued ${cued.join(' ') || 'none'}, ${state.playing ? 'playing' : 'silent'}`,
      })
    }
  })

const stuck = async (origin: string): Promise<Visit> =>
  await visit(
    origin,
    { stuck: [QUEUE[0]] },
    { listeningQueue: [listSong(QUEUE[0])] },
    async (v) => {
      const { page } = v
      const left = (note: string) => {
        v.broken.push({ finding: 'stallsLeft', note: `stuck: ${note}` })
      }
      await watchSilence(page)
      await minimise(page)
      await page.evaluate((sec) => {
        window.__yt.nearEnd(sec)
      }, NEAR_END_SEC)
      const rebuilt = await came(
        until(
          page,
          'a new player',
          () => (window.__yt.state()?.builds ?? 0) > 1,
          '',
          STALL_LIMIT_MS + NEAR_END_SEC * 1000
        )
      )
      if (!rebuilt) {
        left('the player was not built again')
      }
      // Without the rebuild there is nothing to wait for
      const offered = await came(
        until(
          page,
          'Retry',
          () =>
            document.querySelector(
              '[data-resume-box] button[aria-label=Retry]'
            ) !== null,
          '',
          rebuilt ? STALL_LIMIT_MS : SAMPLE_MS
        )
      )
      if (!offered) {
        left('no Retry')
      }
      await page.evaluate(() => {
        window.__yt.plan.stuck = []
      })
      await page.locator(BAR_BUTTON).tap()
      if (
        !(await came(
          until(page, 'the song playing', isPlaying, QUEUE[0], 5000)
        ))
      ) {
        left('a press on its button did not play it')
      }
      await judgeSilence(v, 'stuck')
    }
  )

const offline = async (origin: string): Promise<Visit> =>
  await visit(
    origin,
    {},
    { listeningQueue: [listSong(QUEUE[0])] },
    async (v) => {
      const { page } = v
      const left = (note: string) => {
        v.broken.push({ finding: 'stallsLeft', note: `offline: ${note}` })
      }
      await watchSilence(page)
      await minimise(page)
      await page.evaluate((sec) => {
        window.__yt.plan.offline = true
        window.__yt.nearEnd(sec)
      }, NEAR_END_SEC)
      await page.waitForTimeout(NEAR_END_SEC * 1000 + 1500)
      await page.evaluate(() => {
        window.__yt.plan.offline = false
        window.dispatchEvent(new Event('online'))
      })
      if (
        !(await came(
          until(
            page,
            'a new player',
            () => (window.__yt.state()?.builds ?? 0) > 1,
            '',
            3000
          )
        ))
      ) {
        left('the player was not built again')
      }
      await page.waitForTimeout(1500)
      const { playing } = await yt(page)
      if (!playing) {
        await page.locator(BAR_BUTTON).tap()
      }
      if (
        !(await came(
          until(page, 'the song playing', isPlaying, QUEUE[0], 5000)
        ))
      ) {
        left('the song never played')
      }
      await judgeSilence(v, 'offline')
    }
  )

const back = async (origin: string): Promise<Visit> =>
  await visit(origin, { needsTap: true }, {}, async (v) => {
    const { page } = v
    await watchSilence(page)
    // The one tap that gives the sound: on the video
    await page.touchscreen.tap(195, 200)
    await until(
      page,
      'sound after a tap',
      () => window.__yt.state()?.muted === false
    )
    const from = await logLength(page)
    /** One trip, judged against the clock before it */
    const trip = async (
      name: string,
      playing: boolean,
      go: () => Promise<void>
    ) => {
      const logged = await logLength(page)
      const before = await yt(page)
      await go()
      await page.waitForTimeout(1200)
      const after = await yt(page)
      const passed = playing ? (after.at - before.at) / 1000 : 0
      const drift = after.time - before.time - passed
      const shown = await page.evaluate(
        ({ button }) => {
          const stage = document.querySelector<HTMLElement>(
            '[data-player-stage]'
          )
          return (
            stage?.dataset.phase ??
            document.querySelector(button)?.getAttribute('aria-label') ??
            'nothing'
          )
        },
        { button: BAR_BUTTON }
      )
      const faults = [
        Math.abs(drift) > JUMP_SEC &&
          `the time moved ${drift.toFixed(1)}s from where it should be`,
        after.videoId !== PLAYING && 'another song',
        after.builds !== 1 && 'the player was built again',
        after.loads !== 1 && 'the frame reloaded',
        after.muted && 'the sound was lost',
        after.playing !== playing && (playing ? 'it stopped' : 'it started'),
        !(playing ? ['playing', 'Pause'] : ['paused', 'Play']).includes(
          shown
        ) && `shown as ${shown}`,
      ].filter((fault) => fault !== false)
      if (faults.length > 0) {
        const told = await logSince(page, logged)
        v.broken.push({
          finding: 'returnFaults',
          note: `${name}: ${faults.join(', ')}; the player did: ${told.map((e) => e.what).join(', ') || 'nothing'}`,
        })
      }
    }
    for (const round of ['first', 'second']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one trip after the other
      await trip(`${round} time down`, true, async () => {
        await minimise(page)
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- one trip after the other
      await trip(`${round} time up`, true, async () => {
        await expand(page)
      })
    }
    await minimise(page)
    await page.waitForTimeout(500)
    await page.locator(BAR_BUTTON).tap()
    await until(page, 'the pause', () => window.__yt.state()?.playing === false)
    await trip('paused, up', false, async () => {
      await expand(page)
    })
    const log = await logSince(page, from)
    const cues = log.filter((e) => e.what === 'cue').length
    if (cues > 0 || v.listens.length !== 1) {
      v.broken.push({
        finding: 'returnFaults',
        note: `all trips: cued ${cues} time(s), ${v.listens.length} listen(s) for one song`,
      })
    }
    await judgeSilence(v, 'return')
  })

/** A visit, made again while nobody can say whether it broke a rule */
const decided = async (
  make: (origin: string) => Promise<Visit>,
  origin: string
): Promise<Visit> => {
  let v = await make(origin)
  for (let again = 1; again < VISITS && v.undecided !== null; again += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- again only once this one can't be judged
    v = await make(origin)
  }
  if (v.undecided !== null) {
    throw new Error(`undecided on all ${VISITS} visits: ${v.undecided}`)
  }
  return v
}

const run = async (origin: string, artifactDir: string): Promise<Sample> => {
  const visits = await Promise.all(
    [ends, list, stuck, offline, back].map(
      async (make) => await decided(make, origin)
    )
  )
  const broken = visits.flatMap((v) => v.broken)
  writeFileSync(
    path.join(artifactDir, 'broken.json'),
    JSON.stringify(broken, null, 1)
  )
  return {
    notes: broken.map(({ finding, note }) => `${finding}: ${note}`),
    values: Object.fromEntries(
      MINI_BAR_FINDINGS.map((finding) => [
        finding,
        broken.filter((b) => b.finding === finding).length,
      ])
    ),
  }
}

/** The song across the player page and the mini bar in the installed app */
export const miniBarAudit = async (
  ctx: BenchContext
): Promise<{ samples: Sample[]; errors: string[] }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
  const late = new Promise<{ samples: Sample[]; errors: string[] }>(
    (resolve) => {
      timer = setTimeout(() => {
        resolve({
          errors: [`mini bar audit stuck for ${LIMIT_MS / 1000}s`],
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
      late,
    ])
  } finally {
    clearTimeout(timer)
  }
}

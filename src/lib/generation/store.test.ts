import { beforeEach, expect, test, vi } from 'vite-plus/test'

import { beginStage, reportFraction } from './progress'
import { encodeJobs, STORAGE_KEY } from './queue'
import type { Job } from './store'
import {
  generationPhase,
  getGenerationState,
  leadJob,
  opensPanel,
  MAX_RUNNING,
  requestGeneration,
  setGenerationExpanded,
  startGeneration,
} from './store'

// Every request hangs until it is aborted, so started jobs stay running
beforeEach(() => {
  vi.stubGlobal('document', {
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
  })
  vi.stubGlobal(
    'fetch',
    async (_url: string, init: RequestInit) =>
      // oxlint-disable-next-line promise/avoid-new -- a fetch that only ends when aborted
      await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
  )
})

const kinds = () => getGenerationState().jobs.map((job) => job.status.kind)

test('songs past the running limit wait, and start when a slot frees', () => {
  for (const video of ['a', 'b', 'c', 'd']) {
    startGeneration({ mode: 'new', videoId: video.repeat(11) })
  }
  expect(MAX_RUNNING).toBe(3)
  expect(kinds()).toEqual(['running', 'running', 'running', 'waiting'])

  // The same song again opens the one already going instead of adding it twice
  expect(startGeneration({ mode: 'new', videoId: 'b'.repeat(11) })).toBe(false)
  expect(getGenerationState().jobs).toHaveLength(4)

  const { focusedId, jobs } = getGenerationState()
  expect(focusedId).toBe(jobs[1].id)
})

vi.mock('@/lib/auth', () => ({
  backendToken: async () => await Promise.resolve(null),
  // A guest: the account's list is never asked
  lastAccount: () => null,
}))

// YouTube's details for the video checks at the button (preflight.ts): this id is a 10-minute video
const TOO_LONG = 'L'.repeat(11)
vi.mock('@/lib/youtube/api', () => ({
  getVideoFacts: async (videoId: string) =>
    await Promise.resolve({
      duration: videoId === TOO_LONG ? 'PT10M' : 'PT4M',
      title: 'A Song',
    }),
}))

// The player answers 150 for this id, as YouTube does for age-restricted videos
const YOUTUBE_ONLY = 'x8VYWazR5mE'
vi.mock('@/lib/youtube/embed-check', () => ({
  playsOutsideYouTube: async (videoId: string) =>
    await Promise.resolve(videoId !== YOUTUBE_ONLY),
}))

test('a video YouTube keeps to youtube.com fails before the backend is asked, with no retry', async () => {
  vi.resetModules()
  const store = await import('./store')
  const fetchMock = vi.fn(globalThis.fetch)
  vi.stubGlobal('fetch', fetchMock)

  store.startGeneration({ mode: 'new', videoId: YOUTUBE_ONLY })
  await vi.waitFor(() => {
    expect(store.getGenerationState().jobs[0].status.kind).toBe('failed')
  })
  const [job] = store.getGenerationState().jobs
  expect(job.status).toMatchObject({ kind: 'failed', retry: false })
  expect(
    fetchMock.mock.calls.filter(
      ([, init]) =>
        typeof init?.body === 'string' && init.body.includes(YOUTUBE_ONLY)
    )
  ).toEqual([])

  // Any other video still goes to the backend
  store.startGeneration({ mode: 'new', videoId: 'b'.repeat(11) })
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalled()
  })
})

const ndjson = (lines: object[]) =>
  new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
    headers: { 'content-type': 'application/x-ndjson' },
  })
const check = (fraction: number) => ({
  data: { expected_s: 5, fraction, stage: 'check' },
  type: 'progress',
})

test('a stream the backend hands over with a resume line is asked again at once, and nothing shows as lost', async () => {
  vi.resetModules()
  const store = await import('./store')
  const asked: string[] = []
  const askedAt: number[] = []
  const hanging = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/validate')) {
      return await hanging(url, init)
    }
    asked.push(typeof init.body === 'string' ? init.body : '')
    askedAt.push(Date.now())
    // The first stream ends after 270 s with the job still running; the next one replays it from the start
    return asked.length === 1
      ? ndjson([
          check(0),
          check(0.5),
          { data: { request_id: 'r' }, type: 'resume' },
        ])
      : ndjson([
          check(0),
          check(0.5),
          check(1),
          {
            data: { full_vid_info: { title: 'Handed Over' } },
            type: 'vid_info',
          },
        ])
  })

  store.startGeneration({ mode: 'new', videoId: 'h'.repeat(11) })
  await vi.waitFor(() => {
    expect(store.getGenerationState().jobs[0].video?.title).toBe('Handed Over')
  })
  const [job] = store.getGenerationState().jobs
  expect(asked).toHaveLength(2)
  expect(asked[1]).toBe(asked[0])
  // At once: not after a retry's wait (1.5 s) or a reconnect's (2 s)
  expect(askedAt[1] - askedAt[0]).toBeLessThan(500)
  expect(JSON.parse(asked[0])).toMatchObject({ resume: true })
  expect(job.status).toMatchObject({ kind: 'running', phase: 'transcribe' })
  expect(job.reconnectingSince).toBeNull()
})

const jobAt = (
  id: number,
  startedAt: number,
  status: Job['status'],
  separated = 0
): Job => ({
  ahead: 0,
  id: String(id),
  mode: 'new',
  reconnectingSince: null,
  requestId: String(id),
  runs:
    separated > 0
      ? reportFraction(beginStage({}, 'separate', 0), 'separate', separated, 0)
      : {},
  seen: false,
  skipUploaderLyrics: false,
  startedAt,
  status,
  title: '',
  video: null,
  videoId: String(id).repeat(11),
})

const RUNNING = { kind: 'running', phase: 'transcribe' } as const

test('the ring follows the song that started running first, then the one further along', () => {
  // A later song further along does not take the ring from the head of the line
  const head = jobAt(2, 100, RUNNING, 0.1)
  const later = jobAt(3, 200, RUNNING, 0.9)
  const waiting = jobAt(1, 50, { kind: 'waiting' })
  expect(leadJob([waiting, head, later], 1000)?.id).toBe('2')
  // Started at the same moment: the one further along
  const twin = jobAt(4, 100, RUNNING, 0.6)
  expect(leadJob([head, twin], 1000)?.id).toBe('4')
  // Nothing running yet: the first in line; nothing in progress: none
  expect(leadJob([waiting, jobAt(5, 10, { kind: 'waiting' })], 1000)?.id).toBe(
    '1'
  )
  const failed = {
    at: 0,
    code: undefined,
    kind: 'failed',
    message: '',
    retry: true,
  } as const
  expect(leadJob([jobAt(6, 10, failed, 0.5)], 1000)).toBeNull()
})

test('a start from a link field opens the panel on its song every time; one from a list only for the first song going', () => {
  const running = jobAt(1, 10, RUNNING, 0.2)
  const done = {
    at: 0,
    code: undefined,
    kind: 'failed',
    message: '',
    retry: true,
  } as const
  // From a list: the first song in progress, or a press on one already going
  expect(opensPanel([], 'a', true, 'first')).toBe(true)
  expect(opensPanel([jobAt(2, 10, done)], 'a', true, 'first')).toBe(true)
  expect(opensPanel([running], 'a', true, 'first')).toBe(false)
  expect(opensPanel([running], running.videoId, true, 'first')).toBe(true)
  // The listener moved on while the backend answered
  expect(opensPanel([], 'a', false, 'always')).toBe(false)

  // From a link field, while another song runs: the panel opens on the new song
  startGeneration({ mode: 'new', videoId: 'p'.repeat(11) })
  setGenerationExpanded(false)
  startGeneration(
    { mode: 'new', videoId: 'q'.repeat(11) },
    { opening: 'always' }
  )
  const { expanded, focusedId, jobs } = getGenerationState()
  expect(expanded).toBe(true)
  expect(jobs.find((job) => job.id === focusedId)?.videoId).toBe('q'.repeat(11))
  // ...and from a list it stays closed
  setGenerationExpanded(false)
  startGeneration({ mode: 'new', videoId: 'r'.repeat(11) })
  expect(getGenerationState().expanded).toBe(false)
})

test('a second press while the song is being checked asks the backend once and starts one job', async () => {
  const videoId = 'k'.repeat(11)
  let answer: ((body: unknown) => void) | undefined
  const checks = vi.fn(
    async () =>
      // oxlint-disable-next-line promise/avoid-new -- the check answers when the test says
      await new Promise<Response>((resolve) => {
        answer = (body) => {
          resolve(Response.json(body))
        }
      })
  )
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
    url.endsWith('/generation-check')
      ? await checks()
      : // oxlint-disable-next-line promise/avoid-new -- a stream that only ends when aborted
        await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
  )
  const first = requestGeneration({ mode: 'new', videoId })
  await vi.waitFor(() => {
    expect(checks).toHaveBeenCalledTimes(1)
  })
  expect(generationPhase(getGenerationState(), videoId)).toBe('checking')
  expect(await requestGeneration({ mode: 'new', videoId })).toBe('checking')
  expect(checks).toHaveBeenCalledTimes(1)

  answer?.({ ok: true })
  expect(await first).toBeNull()
  expect(generationPhase(getGenerationState(), videoId)).toBe('generating')
  const jobs = getGenerationState().jobs.filter(
    (job) => job.videoId === videoId
  )
  expect(jobs).toHaveLength(1)
})

test('a video the backend would refuse is refused at the button and never becomes a job', async () => {
  vi.stubGlobal(
    'fetch',
    async () => await Promise.resolve(Response.json({ ok: true }))
  )
  const refusal = await requestGeneration({ mode: 'new', videoId: TOO_LONG })
  expect(refusal).toMatchObject({ code: 'too_long' })
  expect(
    getGenerationState().jobs.some((job) => job.videoId === TOO_LONG)
  ).toBe(false)
  expect(generationPhase(getGenerationState(), TOO_LONG)).toBeNull()
})

test('a check that cannot reach the backend refuses at the button instead of starting a job that fails', async () => {
  const videoId = 'u'.repeat(11)
  vi.stubGlobal(
    'fetch',
    async () => await Promise.reject(new TypeError('Failed to fetch'))
  )
  expect(await requestGeneration({ mode: 'new', videoId })).toMatchObject({
    code: 'unreachable',
  })
  expect(getGenerationState().jobs.some((job) => job.videoId === videoId)).toBe(
    false
  )
})

test("a started song carries YouTube's title before the backend sends its own", async () => {
  const videoId = 't'.repeat(11)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
    url.endsWith('/generation-check')
      ? Response.json({ ok: true })
      : // oxlint-disable-next-line promise/avoid-new -- a stream that only ends when aborted
        await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
  )
  expect(await requestGeneration({ mode: 'new', videoId })).toBeNull()
  const job = getGenerationState().jobs.find(
    (current) => current.videoId === videoId
  )
  expect(job?.title).toBe('A Song')
})

test('a press after the link warmed a cold backend waits for that one check and starts the song', async () => {
  vi.resetModules()
  const store = await import('./store')
  const { warmGeneration } = await import('./stream')
  const videoId = 'w'.repeat(11)
  const checks: ((answer: Response) => void)[] = []
  vi.stubGlobal(
    'fetch',
    async (url: string, init: RequestInit) =>
      // oxlint-disable-next-line promise/avoid-new -- answered by the test, or ends when aborted
      await new Promise<Response>((resolve, reject) => {
        if (url.endsWith('/generation-check')) {
          checks.push(resolve)
        }
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
  )
  warmGeneration(videoId)
  const pressed = store.requestGeneration({ mode: 'new', videoId })
  await vi.waitFor(() => {
    expect(checks).toHaveLength(1)
  })
  checks[0](Response.json({ ok: true }))
  expect(await pressed).toBeNull()
  expect(checks).toHaveLength(1)
  expect(
    store.getGenerationState().jobs.some((job) => job.videoId === videoId)
  ).toBe(true)
})

const done = (id: number, at: number): Job =>
  jobAt(id, at - 60_000, {
    at,
    karaoke: null,
    kind: 'complete',
    outcome: { kind: 'created' },
  })

test('a song finished in this browser, even before a reload, is waited for rather than shown as missing', async () => {
  const now = Date.now()
  const stored = encodeJobs([done(7, now - 10_000), done(8, now - 10 * 60_000)])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === STORAGE_KEY ? stored : null),
    removeItem: () => {},
    setItem: () => {},
  })
  vi.resetModules()
  const store = await import('./store')
  expect(store.getGenerationState().jobs).toHaveLength(2)
  // Just finished: a "not found" for it is asked again (the lyrics and timing queries, useSongPresence)
  expect(store.justMade('7'.repeat(11), now)).toBe(true)
  // Long finished, or never made here: "not found" is believed
  expect(store.justMade('8'.repeat(11), now)).toBe(false)
  expect(store.justMade('9'.repeat(11), now)).toBe(false)
  expect(store.justMade('7'.repeat(11), now + store.JUST_MADE_MS)).toBe(false)
  vi.unstubAllGlobals()
})

const MINUTE = 60_000

// Opens the app on a stored song that was translating when it was last seen, with the generating service silent (it
// starts up for half a minute) and the lyrics dates answering `savedAt`. `asked`: what the service was sent
const reopen = async (startedAgo: number, savedAgo: number | null) => {
  const now = Date.now()
  const translating = {
    ...jobAt(5, now - startedAgo, { kind: 'running', phase: 'translate' }),
    runs: beginStage({}, 'translate', now - startedAgo),
  }
  vi.stubGlobal('localStorage', {
    getItem: (key: string) =>
      key === STORAGE_KEY ? encodeJobs([translating]) : null,
    removeItem: () => {},
    setItem: () => {},
  })
  const asked: string[] = []
  const aborted: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/lyrics-dates')) {
      return Response.json({
        songs:
          savedAgo === null
            ? []
            : [{ updatedAt: now - savedAgo, videoId: translating.videoId }],
      })
    }
    asked.push(url)
    // oxlint-disable-next-line promise/avoid-new -- a fetch that only ends when aborted
    return await new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        aborted.push(url)
        reject(new DOMException('Aborted', 'AbortError'))
      })
    })
  })
  vi.resetModules()
  const store = await import('./store')
  return { aborted, asked, store }
}

test('a song left days ago is never shown as going: it reads as ready once its saved lyrics are found', async () => {
  const day = 24 * 60 * MINUTE
  const { asked, store } = await reopen(3 * day, 3 * day - 6 * MINUTE)
  expect(store.activeCount(store.getGenerationState())).toBe(0)
  await vi.waitFor(() => {
    expect(store.getGenerationState().jobs[0].status.kind).toBe('complete')
  })
  // Asking the generating service about a song that failed would start, and pay for, a second run
  expect(asked).toEqual([])
})

test('a song left days ago with nothing saved since says so, and runs again only when asked', async () => {
  const day = 24 * 60 * MINUTE
  // Its lyrics from before this run are not this run's
  const { asked, store } = await reopen(3 * day, 9 * day)
  await vi.waitFor(() => {
    expect(store.getGenerationState().jobs[0].status).toMatchObject({
      code: undefined,
      kind: 'failed',
      message: 'This song didn’t finish',
      retry: true,
    })
  })
  expect(asked).toEqual([])
})

test('a song that finished while the page was away is ready before the generating service answers', async () => {
  const { aborted, asked, store } = await reopen(20 * MINUTE, 5 * MINUTE)
  await vi.waitFor(() => {
    expect(store.getGenerationState().jobs[0].status.kind).toBe('complete')
  })
  expect(aborted).toEqual(asked)
})

test('a song out of touch can be dismissed, which ends its stream', async () => {
  const { aborted, asked, store } = await reopen(5 * MINUTE, null)
  await vi.waitFor(() => {
    expect(asked).toHaveLength(1)
  })
  expect(store.activeCount(store.getGenerationState())).toBe(1)
  store.dismissGeneration(store.getGenerationState().jobs[0].id)
  expect(store.getGenerationState().jobs).toEqual([])
  expect(aborted).toEqual(asked)
  vi.unstubAllGlobals()
})

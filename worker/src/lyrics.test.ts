import { afterEach, expect, mock, spyOn, test } from 'bun:test'

import worker from './index'
import { lyricsRowIds } from './library-songs'
import {
  LYRICS_FIELDS,
  markColumn,
  readMarks,
  TRACE_CHARS,
  traceMark,
  traceTag,
} from './lyrics'
import { migratedD1, sessionCookie } from './test-d1'

const SONG = '6rG_irmOQsM'
const OTHER = 'EaA6NlH80wg'
const THIRD = 'PYhCIS29gtc'
const SECRET = 'test-secret-test-secret-test-secret'
const TRACE = 'trace-test-key'

afterEach(() => {
  mock.restore()
})

// The lookup service as the Worker sees it
const upstream = () => {
  const asked: { url: string; headers: Headers }[] = []
  // oxlint-disable-next-line eslint/require-await -- fetch's shape; nothing here waits
  const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString()
    asked.push({ headers: new Headers(init?.headers), url })
    if (url.includes('/karaoke/')) {
      return Response.json({ lines: [], version: 2 })
    }
    throw new Error(`unexpected fetch of ${url}`)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's fetch type adds preconnect, never called here
  spyOn(globalThis, 'fetch').mockImplementation(answer as typeof fetch)
  return asked
}

const addSong = async (db: D1Database, videoId: string) => {
  await db
    .prepare(
      `insert into "lyrics" ("id", "active_version", "chi_translation", "eng_translation", "full_lyrics",
         "labelled_full_lyrics", "plain_lyrics", "romaji", "visit_count", "createdAt", "updatedAt")
       values (?1, 2, ?2, ?3, 'never sent', '[]', 'plain', ?4, 9, '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z')`
    )
    .bind(
      lyricsRowIds(videoId)[0],
      JSON.stringify(['第一行', '']),
      JSON.stringify(['First line', '']),
      JSON.stringify(['ichi'])
    )
    .run()
}

const setup = async (
  guestPerHour = '60',
  networkPerHour = '300',
  songs = [SONG, OTHER, THIRD]
) => {
  const { db } = migratedD1()
  for (const song of songs) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a few rows, one after another
    await addSong(db, song)
  }
  await db
    .prepare(
      `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       values ('me', 'Me', 'me@x', 1, 0, 0)`
    )
    .run()
  const cookie = await sessionCookie(db, SECRET, 'me')
  const env = {
    BETTER_AUTH_SECRET: SECRET,
    BETTER_AUTH_URL: 'http://localhost:5173',
    DB: db,
    GOOGLE_CLIENT_ID: 'x',
    GOOGLE_CLIENT_SECRET: 'x',
    INTERNAL_SECRET: 'internal',
    LOOKUP_BASE: 'https://lookup.test',
    LOOKUP_KEY: 'lookup-key',
    LYRICS_ACCOUNT_PER_HOUR: '3',
    LYRICS_GUEST_PER_HOUR: guestPerHour,
    LYRICS_NETWORK_PER_HOUR: networkPerHour,
    TRACE_KEY: TRACE,
    TRUSTED_ORIGINS: 'http://localhost:5173',
  }
  // The work a handler leaves for after its answer (the song's count), done before the next call, as a Worker does
  const deferred: Promise<unknown>[] = []
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one method the handlers call
  const ctx = {
    waitUntil: (work: Promise<unknown>) => {
      deferred.push(work)
    },
  } as unknown as ExecutionContext
  const call = async (path: string, headers: Record<string, string> = {}) => {
    const response = await worker.fetch(
      new Request(`http://localhost${path}`, {
        headers: { 'cf-connecting-ip': '203.0.113.7', ...headers },
      }),
      env,
      ctx
    )
    await Promise.all(deferred.splice(0))
    return response
  }
  const statusOf = async (
    path: string,
    headers: Record<string, string> = {}
  ) => {
    const response = await call(path, headers)
    return response.status
  }
  return { call, cookie, db, statusOf }
}

test('a song is the fields the app reads, no others', async () => {
  upstream()
  const { call } = await setup()
  const response = await call(`/api/lyrics/${SONG}`)
  expect(response.status).toBe(200)
  const body: Record<string, unknown> = await response.json()
  expect(Object.keys(body).toSorted()).toEqual(
    ['createdAt', 'updatedAt', 'videoId', ...LYRICS_FIELDS].toSorted()
  )
  expect(body).not.toHaveProperty('full_lyrics')
})

test('there is no list of lyrics: dates only, and only for named songs', async () => {
  upstream()
  const { call, statusOf } = await setup()
  expect(await statusOf('/api/lyrics')).toBe(404)
  expect(await statusOf('/api/lyrics-dates')).toBe(400)
  const response = await call(`/api/lyrics-dates?ids=${SONG},${OTHER}`)
  const body: { songs: Record<string, unknown>[] } = await response.json()
  expect(new Set(body.songs.map((song) => song.videoId))).toEqual(
    new Set([OTHER, SONG])
  )
  expect(Object.keys(body.songs[0] ?? {}).toSorted()).toEqual([
    'createdAt',
    'updatedAt',
    'videoId',
  ])
})

test('a guest past the hourly songs is refused, a song already opened is not', async () => {
  upstream()
  const { call, statusOf } = await setup('1')
  expect(await statusOf(`/api/lyrics/${SONG}`)).toBe(200)
  expect(await statusOf(`/api/karaoke/${SONG}`)).toBe(200)
  expect(await statusOf(`/api/lyrics/${SONG}`)).toBe(200)
  const refused = await call(`/api/lyrics/${OTHER}`)
  expect(refused.status).toBe(429)
  expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0)
  // Another network counts on its own
  expect(
    await statusOf(`/api/lyrics/${OTHER}`, {
      'cf-connecting-ip': '198.51.100.2',
    })
  ).toBe(200)
})

test('an account counts apart from its network', async () => {
  upstream()
  const { cookie, statusOf } = await setup('1')
  expect(await statusOf(`/api/lyrics/${SONG}`)).toBe(200)
  expect(await statusOf(`/api/lyrics/${OTHER}`, { cookie })).toBe(200)
})

test('karaoke timing goes to the lookup service with its key', async () => {
  const asked = upstream()
  const { call, statusOf } = await setup()
  const response = await call(`/api/karaoke/${SONG}?version=3`)
  expect(response.status).toBe(200)
  const lookup = asked.find((ask) => ask.url.includes('/karaoke/'))
  expect(lookup?.url).toBe(`https://lookup.test/karaoke/${SONG}?version=3`)
  expect(lookup?.headers.get('X-Synbox-Lookup-Key')).toBe('lookup-key')
  expect(await statusOf(`/api/karaoke/${SONG}?version=x`)).toBe(400)
})

test("the translations carry the requester's mark, and it reads back", async () => {
  upstream()
  const { call, cookie } = await setup()
  const response = await call(`/api/lyrics/${SONG}`, { cookie })
  const body: Record<string, unknown> = await response.json()
  const eng: unknown = JSON.parse(String(body.eng_translation))
  const romaji: unknown = JSON.parse(String(body.romaji))
  const lines = Array.isArray(eng) ? eng.map(String) : []
  expect(lines[1]).toBe('')
  const line = lines[0] ?? ''
  expect(line.replaceAll(TRACE_CHARS, '')).toBe('First line')
  expect(readMarks(line)).toEqual([await traceTag(TRACE, 'u:me')])
  expect(romaji).toEqual(['ichi'])
})

test('a mark survives a copy of part of a line and a column that is not JSON stays', async () => {
  const tag = await traceTag(TRACE, 'g:abc')
  const marked = markColumn(JSON.stringify(['Hello there']), traceMark(tag))
  const parsed: unknown = JSON.parse(String(marked))
  const line = Array.isArray(parsed) ? String(parsed[0]) : ''
  expect(readMarks(`copied: ${line.slice(0, 40)}`)).toEqual([tag])
  expect(markColumn('not json', traceMark(tag))).toBe('not json')
})

const DEVICE_A = '0f8b3c3e-6a1e-4c62-9d2a-5b7d1f0c9e11'
const DEVICE_B = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'

test('guests on one network are counted by browser, under the network backstop', async () => {
  upstream()
  const { statusOf } = await setup('1', '2')
  const a = { 'x-synbox-device': DEVICE_A }
  const b = { 'x-synbox-device': DEVICE_B }
  // Each browser opens its one song; the network's two are spent
  expect(await statusOf(`/api/lyrics/${SONG}`, a)).toBe(200)
  expect(await statusOf(`/api/lyrics/${OTHER}`, b)).toBe(200)
  // A browser past its own budget, then a new browser past the network's
  expect(await statusOf(`/api/lyrics/${OTHER}`, a)).toBe(429)
  expect(
    await statusOf(`/api/lyrics/${THIRD}`, {
      'x-synbox-device': '2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e',
    })
  ).toBe(429)
  // Songs a browser already opened stay free
  expect(await statusOf(`/api/lyrics/${SONG}`, a)).toBe(200)
})

test("a request without a browser id is counted by its network at a browser's rate", async () => {
  upstream()
  const { statusOf } = await setup('1', '100')
  expect(await statusOf(`/api/lyrics/${SONG}`)).toBe(200)
  expect(await statusOf(`/api/lyrics/${OTHER}`)).toBe(429)
  expect(
    await statusOf(`/api/lyrics/${OTHER}`, { 'x-synbox-device': 'not-a-uuid' })
  ).toBe(429)
})

test("the app's pages, its deploy previews included, may read a song; other sites may not", async () => {
  upstream()
  const { call } = await setup()
  const allowOf = async (origin: string) => {
    const response = await call(`/api/lyrics/${SONG}`, { origin })
    return response.headers.get('access-control-allow-origin')
  }
  expect(await allowOf('https://synbox.io')).toBe('https://synbox.io')
  expect(await allowOf('https://deploy-preview-380--synbox.netlify.app')).toBe(
    'https://deploy-preview-380--synbox.netlify.app'
  )
  expect(await allowOf('https://evil.netlify.app')).toBeNull()
  expect(await allowOf('https://synbox.netlify.app.evil.test')).toBeNull()
  expect(await allowOf('https://x--evil.netlify.app')).toBeNull()
})

// The edge cache as Cloudflare's caches.default behaves for these keys: put keeps a response, match returns it
const edgeCache = () => {
  const kept = new Map<string, Response>()
  const cache = {
    // oxlint-disable-next-line eslint/require-await -- the Cache API's shape
    match: async (request: Request) => kept.get(request.url)?.clone(),
    // oxlint-disable-next-line eslint/require-await -- the Cache API's shape
    put: async (request: Request, response: Response) => {
      kept.set(request.url, response)
    },
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the two methods the Worker calls
  ;(globalThis as unknown as { caches: unknown }).caches = { default: cache }
  return () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- undoing the stand-in above
    delete (globalThis as unknown as { caches?: unknown }).caches
  }
}

test('a song missing while it generates is found the moment it saves: a miss is never kept at the edge', async () => {
  const restore = edgeCache()
  try {
    let saved = false
    // oxlint-disable-next-line eslint/require-await -- fetch's shape; nothing here waits
    const answer = async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.includes('/karaoke/')) {
        return saved
          ? Response.json({ lines: [], version: 0 })
          : Response.json({ code: 'not_found' }, { status: 404 })
      }
      throw new Error(`unexpected fetch of ${url}`)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's fetch type adds preconnect, never called here
    spyOn(globalThis, 'fetch').mockImplementation(answer as typeof fetch)
    const { call, db, statusOf } = await setup('60', '300', [])
    const missing = await call(`/api/lyrics/${THIRD}`)
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')
    expect(await statusOf(`/api/karaoke/${THIRD}`)).toBe(404)
    saved = true
    await addSong(db, THIRD)
    expect(await statusOf(`/api/lyrics/${THIRD}`)).toBe(200)
    expect(await statusOf(`/api/karaoke/${THIRD}`)).toBe(200)
  } finally {
    restore()
  }
})

test('song info names the songs asked for, under either id encoding, and leaves out the rest', async () => {
  upstream()
  const { call, db, statusOf } = await setup()
  for (const [id, title] of [
    ['yt_h0-OZND5HY0', 'current'],
    ['yt__0_OZND5HY0', 'legacy'],
    ['yt_PYhCIS29_tc', 'only legacy'],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- three rows, one after another
    await db
      .prepare(
        `insert into "song_info" ("id", "title", "author", "thumbnailUrl", "createdAt", "updatedAt")
         values (?1, ?2, 'a', 'u', '2026-10-01T00:00:00.000Z', '')`
      )
      .bind(id, title)
      .run()
  }
  const response = await call(
    '/api/song-info?ids=-0-OZND5HY0,PYhCIS29-tc,6rG_irmOQsM'
  )
  const body: { songs: Record<string, unknown>[] } = await response.json()
  expect(body.songs.map((song) => [song.videoId, song.title])).toEqual([
    ['-0-OZND5HY0', 'current'],
    ['PYhCIS29-tc', 'only legacy'],
  ])
  expect(await statusOf('/api/song-info?ids=short')).toBe(400)
})

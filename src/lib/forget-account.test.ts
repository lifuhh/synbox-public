// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'

// A device an account used, each store read as the app opens on it (so every test loads the app's modules anew). The
// databases, which this test's browser has none of, are the account-state audit's (harness/bench/probes)

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

// Loading the app takes seconds on a busy machine, and a test cut off runs on into the ones after it
const PATIENCE = 30_000
vi.setConfig({ testTimeout: 2 * PATIENCE })

const SONG = {
  author: 'YOASOBI',
  thumbnailUrl: '',
  title: 'A Song',
  videoId: 'ZRtdQ81jPUQ',
}
const ACCOUNT = {
  email: 'a@example.com',
  id: 'mine',
  image: null,
  name: 'A',
  role: 'user',
}
const ACCOUNTS: Record<string, unknown> = {
  favorites: [SONG],
  history: [{ ...SONG, timestamp: 1 }],
  libraryOutbox: [{ at: 1, kind: 'play', song: SONG }],
  libraryOwner: 'mine',
  listeningQueue: [SONG],
  'lyricsStyle:ZRtdQ81jPUQ': { style: { customHue: 20 }, updatedAt: 1, v: 1 },
  lyricsTheme: 'sakura',
  offlineMine: [{ generatedAt: 1, videoId: SONG.videoId }],
  offlineSyncedAt: 1,
  playlists: [
    { createdAt: 1, id: 'p', name: 'Mine', songs: [SONG], updatedAt: 1 },
  ],
  prefsChangedAt: { 'lyricsStyle:ZRtdQ81jPUQ': 1, lyricsTheme: 1 },
  // No store of today's: what a later version of the app adds goes too
  someLaterStore: SONG,
  'synbox:generations': [],
}
const DEVICES = {
  playerVideoFit: { portrait: 'zoom' },
  playerVolume: { level: 0.3, muted: false },
  playerWatchLayout: 'theater',
  'synbox:cover-fit': { a: { x: 0, y: 0, zoom: 1 } },
  synboxDevice: 'a-random-id',
  // The app notes its build on opening
  synboxLastBuild: 'local',
}
const TABS = { listeningPlayed: [SONG], listeningResume: SONG }

const fill = (storage: Storage, entries: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(entries)) {
    storage.setItem(key, JSON.stringify(value))
  }
}
// Everything stored, but the records with nothing in them
const held = (storage: Storage) =>
  Object.keys(storage)
    .filter((key) => !['[]', '{}'].includes(storage.getItem(key) ?? ''))
    .toSorted()

const toasts = vi.hoisted((): unknown[] => [])
vi.mock(import('@/components/ui/use-toast'), async (original) => ({
  ...(await original()),
  toast: (shown) => {
    toasts.push(shown.title)
    return {
      dismiss: vi.fn<() => void>(),
      id: '1',
      update: vi.fn<() => void>(),
    }
  },
}))

let root: Root | null = null
let asked: string[] = []
const caches = new Set<string>()

const settle = async () => {
  await act(async () => {
    // oxlint-disable-next-line promise/avoid-new -- the server here answers at once; the clearing is a lazy part
    await new Promise((resolve) => {
      setTimeout(resolve, 300)
    })
  })
}

// The clearing is a lazy part of the app, slow to load on a busy machine. Its last step puts the open lists back
const cleared = async (gone: string) => {
  const { queryClient } = await import('./react-query/query-client')
  await act(async () => {
    await vi.waitFor(
      () => {
        expect(localStorage.getItem(gone)).toBe(null)
        expect(queryClient.isFetching()).toBe(0)
      },
      { timeout: PATIENCE }
    )
  })
  await settle()
}

// The app opens; `session` is who /api/me names, `answer` what it says about a deleted account
const visit = async (session: unknown, answer: () => Response) => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    await Promise.resolve()
    if (url === '/api/me') {
      return Response.json({ user: session })
    }
    if (url === '/api/me/deleted') {
      asked.push(typeof init?.body === 'string' ? init.body : '')
      return answer()
    }
    return new Response(null, { status: 404 })
  })
  const { DeletedAccount } = await import('./deleted-account')
  const { queryClient } = await import('./react-query/query-client')
  act(() => {
    root = createRoot(document.createElement('div'))
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(DeletedAccount)
      )
    )
  })
  // Who is signed in, answered; what that sets off starts within the settling
  await act(async () => {
    await vi.waitFor(
      () => {
        const queries = queryClient.getQueryCache().getAll()
        expect(queries.some((query) => query.state.dataUpdateCount > 0)).toBe(
          true
        )
      },
      { timeout: PATIENCE }
    )
  })
  await settle()
}
const deleted = () => Response.json({ deleted: true })

beforeEach(() => {
  vi.resetModules()
  asked = []
  toasts.length = 0
  caches.clear()
  for (const name of ['avatars', 'google-fonts', 'workbox-precache-v2-x']) {
    caches.add(name)
  }
  vi.stubGlobal('caches', {
    delete: async (name: string) => await Promise.resolve(caches.delete(name)),
    keys: async () => await Promise.resolve([...caches]),
  })
  fill(localStorage, { ...ACCOUNTS, ...DEVICES })
  localStorage.setItem('prefsOwner', 'mine')
  fill(sessionStorage, TABS)
})
afterEach(() => {
  act(() => {
    root?.unmount()
  })
  root = null
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

test('a deleted account leaves nothing on the device but the device’s own', async () => {
  await visit(null, deleted)
  await cleared('favorites')

  expect(asked).toEqual([JSON.stringify({ id: 'mine' })])
  expect(held(localStorage)).toEqual(Object.keys(DEVICES).toSorted())
  expect(held(sessionStorage)).toEqual([])
  expect([...caches]).toEqual(['google-fonts', 'workbox-precache-v2-x'])

  // Nor in memory: the next thing played starts a history of its own, for no account
  const { getDefaultStore } = await import('jotai')
  const { addToHistoryAtom } = await import('./library/store')
  getDefaultStore().set(addToHistoryAtom, { ...SONG, videoId: 'next-song-1' })
  expect(localStorage.getItem('history')).not.toContain(SONG.videoId)
  expect(localStorage.getItem('history')).toContain('next-song-1')
  expect(held(localStorage)).not.toContain('libraryOutbox')
})

test.each([
  ['it was not deleted', () => Response.json({ deleted: false })],
  ['an older Worker', () => new Response('404 Not Found', { status: 404 })],
  ['an error', () => Response.json({ deleted: true }, { status: 500 })],
  ['a page instead of an answer', () => new Response('<!doctype html>')],
  [
    'no answer',
    () => {
      throw new TypeError('Failed to fetch')
    },
  ],
])('nothing is lost: %s', async (_name, answer) => {
  const before = [held(localStorage), held(sessionStorage)]
  await visit(null, answer)

  expect(asked).toHaveLength(1)
  expect([held(localStorage), held(sessionStorage)]).toEqual(before)
  expect(caches.has('avatars')).toBe(true)
})

test('a signed-in account is never asked about', async () => {
  await visit(ACCOUNT, deleted)

  expect(asked).toEqual([])
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
})

test('a library no account owns is a guest’s: only the account’s settings go', async () => {
  localStorage.removeItem('libraryOwner')
  fill(localStorage, {
    lyricsCustomHue: 90,
    prefsChangedByOthers: ['lyricsCustomHue'],
  })
  await visit(null, deleted)
  await cleared('prefsOwner')

  expect(asked).toEqual([JSON.stringify({ id: 'mine' })])
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
  expect(localStorage.getItem('lyricsTheme')).toBe(null)
  expect(localStorage.getItem('lyricsStyle:ZRtdQ81jPUQ')).toBe(null)
  expect(localStorage.getItem('lyricsCustomHue')).toBe('90')
})

test('another open tab clears its own copy when one tab learns it', async () => {
  await visit(null, () => Response.json({ deleted: false }))
  const other = new BroadcastChannel('synbox-forget-account')
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  other.postMessage({ account: 'mine', library: true, prefs: ['lyricsTheme'] })
  await cleared('favorites')
  other.close()

  expect(held(sessionStorage)).toEqual([])
  expect(localStorage.getItem('favorites')).toBe(null)
})

// Signs `mine` out of a Worker where `session` is signed in and the call `fails` gets no answer
const pressSignOut = async (
  session: string | null,
  fails: string,
  answered = true
) => {
  const calls: string[] = []
  let user = session
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    await Promise.resolve()
    const { pathname } = new URL(url, location.origin)
    const call = `${init?.method ?? 'GET'} ${pathname}`
    calls.push(call)
    if (call === fails) {
      throw new TypeError('Failed to fetch')
    }
    if (call === 'POST /api/auth/sign-out') {
      user = null
      return Response.json({ success: true })
    }
    return Response.json({
      bookmarks: [],
      history: [],
      playlists: [],
      prefs: {},
      user: user === null ? null : { ...ACCOUNT, id: user },
    })
  })
  // The page the press is on, drawn while the session was there
  const { queryClient } = await import('./react-query/query-client')
  const { QUERY_KEYS } = await import('./react-query/query-keys')
  if (answered) {
    queryClient.setQueryData([QUERY_KEYS.GET_ME], { user: ACCOUNT })
  }
  const { signOut } = await import('./sign-out')
  await signOut()
  return calls
}

test('Sign Out sends what changed here, then leaves nothing but the device’s own', async () => {
  const calls = await pressSignOut('mine', 'none')

  const before = calls.slice(0, calls.indexOf('POST /api/auth/sign-out'))
  expect(before).toContain('POST /api/me/library')
  expect(before).toContain('POST /api/me/prefs')
  expect(held(localStorage)).toEqual(Object.keys(DEVICES).toSorted())
  expect(held(sessionStorage)).toEqual([])
  expect(caches.has('avatars')).toBe(false)
  expect(toasts).toEqual([])
})

test.each([
  ['the library can’t be sent', 'mine', 'POST /api/me/library'],
  ['the settings can’t be sent', 'mine', 'POST /api/me/prefs'],
  ['the session can’t be ended', 'mine', 'POST /api/auth/sign-out'],
  ['the session had run out', null, 'none'],
])('Sign Out loses nothing and says so: %s', async (_name, session, fails) => {
  const before = held(sessionStorage)
  const calls = await pressSignOut(session, fails)

  expect(calls.includes('POST /api/auth/sign-out')).toBe(
    fails === 'POST /api/auth/sign-out'
  )
  expect(localStorage.getItem('libraryOwner')).toBe('"mine"')
  expect(localStorage.getItem('lyricsTheme')).toBe('"sakura"')
  expect(held(localStorage)).toContain('listeningQueue')
  expect(held(sessionStorage)).toEqual(before)
  expect(caches.has('avatars')).toBe(true)
  expect(toasts).toEqual([
    session === null ? 'Already Signed Out' : 'Couldn’t Sign Out',
  ])
})

test('Sign Out leaves another account alone when a tab signed in to it since', async () => {
  const calls = await pressSignOut('theirs', 'none')

  expect(calls).not.toContain('POST /api/auth/sign-out')
  // The settings are the other account's by now, as signing in to it makes them
  expect(held(localStorage)).toEqual(
    expect.arrayContaining(['libraryOutbox', 'listeningQueue', 'offlineMine'])
  )
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
  expect(toasts).toEqual(['Account Changed'])
})

test('Sign Out before the account check has answered says it can’t', async () => {
  localStorage.setItem('synboxLastMe', JSON.stringify({ user: ACCOUNT }))
  const calls = await pressSignOut('mine', 'GET /api/me', false)

  expect(calls).not.toContain('POST /api/auth/sign-out')
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
  expect(toasts).toEqual(['Couldn’t Sign Out'])
})

test('Sign Out shows nobody signed in, whoever the library belongs to', async () => {
  localStorage.setItem('libraryOwner', '"theirs"')
  localStorage.removeItem('libraryOutbox')
  await pressSignOut('mine', 'none')

  const { accountNow } = await import('./auth')
  expect(accountNow()).toEqual({ state: 'expired' })
  expect(localStorage.getItem('synboxLastMe')).toBe(null)
  // The other account's library is not this one's to clear
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
  expect(localStorage.getItem('lyricsTheme')).toBe(null)
})

test('another tab shows nobody signed in too, whoever the library belongs to', async () => {
  localStorage.setItem('libraryOwner', '"theirs"')
  await visit(ACCOUNT, deleted)
  const { accountNow } = await import('./auth')
  const other = new BroadcastChannel('synbox-forget-account')
  // Someone else leaving is not this tab's account leaving
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  other.postMessage({ account: 'someone', library: false, prefs: null })
  await settle()
  expect(accountNow().state).toBe('user')
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  other.postMessage({ account: 'mine', library: false, prefs: null })
  await act(async () => {
    await vi.waitFor(() => {
      expect(accountNow().state).not.toBe('user')
    })
  })
  other.close()
})

test('Sign Out says how many songs had not started', async () => {
  const job = {
    ahead: 0,
    mode: 'new',
    reconnectingSince: null,
    runs: {},
    seen: false,
    skipUploaderLyrics: false,
    startedAt: Date.now(),
    title: SONG.title,
    video: null,
    videoId: SONG.videoId,
  }
  const jobs = [
    { kind: 'running', phase: 'transcribe' },
    { kind: 'waiting' },
    { kind: 'waiting' },
  ].map((status, n) => ({ ...job, id: `${n}`, requestId: `${n}`, status }))
  fill(localStorage, { 'synbox:generations': { jobs, v: 1 } })
  await pressSignOut('mine', 'none')

  expect(toasts).toEqual(['2 Songs Didn’t Start'])
  expect(held(localStorage)).toEqual(Object.keys(DEVICES).toSorted())
})

test('every stored atom is made where clearing finds it', () => {
  const src = path.resolve(import.meta.dirname, '..')
  const direct = readdirSync(src, { encoding: 'utf-8', recursive: true })
    .filter((file) => /\.tsx?$/u.test(file))
    .filter((file) =>
      /import \{[^}]*\batomWithStorage\b[^}]*\} from 'jotai\/utils'/u.test(
        readFileSync(path.join(src, file), 'utf-8')
      )
    )
  expect(direct).toEqual([path.join('lib', 'stored-atom.ts')])
})

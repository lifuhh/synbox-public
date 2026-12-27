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

const SONG = {
  author: 'YOASOBI',
  thumbnailUrl: '',
  title: 'A Song',
  videoId: 'ZRtdQ81jPUQ',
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
      { timeout: 4000 }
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
  await settle()
}
const deleted = () => Response.json({ deleted: true })

beforeEach(() => {
  vi.resetModules()
  asked = []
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
  await visit(
    {
      email: 'a@example.com',
      id: 'mine',
      image: null,
      name: 'A',
      role: 'user',
    },
    deleted
  )

  expect(asked).toEqual([])
  expect(localStorage.getItem('favorites')).toContain(SONG.videoId)
})

test('after Sign Out the library is a guest’s: only the account’s settings go', async () => {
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
  const other = new BroadcastChannel('synbox-account-deleted')
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  other.postMessage({ library: true, prefs: ['lyricsTheme'] })
  await cleared('favorites')
  other.close()

  expect(held(sessionStorage)).toEqual([])
  expect(localStorage.getItem('favorites')).toBe(null)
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

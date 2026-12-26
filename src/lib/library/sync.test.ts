// @vitest-environment happy-dom
import { createStore } from 'jotai'
import { afterEach, expect, test, vi } from 'vite-plus/test'

import type { Me } from '@/lib/auth'
import type { ListSong } from '@/lib/listening/model'
import { queryClient } from '@/lib/react-query/query-client'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'

import type { LibraryOp } from './model'
import { emptyLibrary } from './model'
import { libraryAtom, libraryOutboxAtom, libraryOwnerAtom } from './store'
import { syncLibrary } from './sync'

const me = (id: string): Me => ({
  user: { email: `${id}@example.com`, id, image: null, name: id, role: 'user' },
})
const song = (videoId: string): ListSong => ({
  author: 'Artist',
  thumbnailUrl: '',
  title: videoId,
  videoId,
})
const bookmark = (videoId: string): LibraryOp => ({
  at: 5,
  kind: 'bookmark',
  saved: true,
  song: song(videoId),
})

// A device holding `mine`'s library and one unsent bookmark, whose last sign-in check, just now, named `mine`
const device = () => {
  const store = createStore()
  store.set(libraryAtom, { ...emptyLibrary, bookmarks: [song('a')] })
  store.set(libraryOutboxAtom, [bookmark('a')])
  store.set(libraryOwnerAtom, 'mine')
  queryClient.setQueryData([QUERY_KEYS.GET_ME], me('mine'))
  return store
}

// The server, with `session` signed in and one bookmark of its own there; `onSend` runs while a send is on its way
const serve = (session: string, onSend?: () => void) => {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)
    await Promise.resolve()
    if (url === '/api/me') {
      return Response.json(me(session))
    }
    if (method === 'POST') {
      onSend?.()
      return new Response(null, { status: 204 })
    }
    return Response.json({ ...emptyLibrary, bookmarks: [song('theirs')] })
  })
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  queryClient.clear()
  localStorage.clear()
})

test('a session that became another account’s since the last check is sent nothing and nothing of it is taken', async () => {
  const store = device()
  const calls = serve('other')

  await syncLibrary(store)

  expect(calls).toEqual(['GET /api/me'])
  expect(store.get(libraryAtom).bookmarks).toEqual([song('a')])
  expect(store.get(libraryOutboxAtom)).toEqual([bookmark('a')])
})

test('a library that changes hands during a send keeps its new queue', async () => {
  const store = device()
  const calls = serve('mine', () => {
    store.set(libraryAtom, emptyLibrary)
    store.set(libraryOutboxAtom, [bookmark('b')])
    store.set(libraryOwnerAtom, 'other')
  })

  await syncLibrary(store)

  expect(store.get(libraryOutboxAtom)).toEqual([bookmark('b')])
  expect(store.get(libraryAtom)).toEqual(emptyLibrary)
  expect(calls).toEqual(['GET /api/me', 'POST /api/me/library'])
})

test.each([
  { name: 'sent the same queue first', queue: [bookmark('b')] },
  { name: 'only added to it', queue: [bookmark('a'), bookmark('b')] },
])(
  'a change queued during a send is sent, when another tab $name',
  async ({ queue }) => {
    const store = device()
    let sends = 0
    const calls = serve('mine', () => {
      sends += 1
      if (sends === 1) {
        store.set(libraryOutboxAtom, queue)
      }
    })

    await syncLibrary(store)

    expect(calls).toEqual([
      'GET /api/me',
      'POST /api/me/library',
      'POST /api/me/library',
      'GET /api/me/library',
    ])
    expect(store.get(libraryOutboxAtom)).toEqual([])
  }
)

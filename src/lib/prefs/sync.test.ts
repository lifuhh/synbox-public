// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vite-plus/test'

import { confirmedUserId, recheckAccount } from '@/lib/auth'
import type { Me } from '@/lib/auth'
import { queryClient } from '@/lib/react-query/query-client'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'

import { touchPref } from './storage'
import { PrefsSync } from './sync'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

const me = (id: string): Me => ({
  user: { email: `${id}@example.com`, id, image: null, name: id, role: 'user' },
})
const NOBODY: Me = { user: null }

const setHere = (key: string, value: unknown) => {
  localStorage.setItem(key, JSON.stringify(value))
  touchPref(key)
}

interface Op {
  key: string
  value: unknown
}
// The server, with `session` signed in and `prefs` its account's; what it was sent. `onSend` runs while a send is on
// its way
const serve = (
  session: Me,
  prefs: Record<string, { at: number; value: unknown }>,
  onSend?: () => void
) => {
  const sent: Op[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    await Promise.resolve()
    if (url === '/api/me') {
      return Response.json(session)
    }
    if (init?.method === 'POST') {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the body this app just wrote
      const { ops } = JSON.parse(init.body as string) as { ops: Op[] }
      sent.push(...ops.map(({ key, value }) => ({ key, value })))
      onSend?.()
      return new Response(null, { status: 204 })
    }
    return Response.json({ prefs })
  })
  return sent
}

let root: Root | null = null
const leave = () => {
  act(() => {
    root?.unmount()
  })
  root = null
}

// The app open, its latest sign-in check naming `who`, until every sync it starts has settled
const visit = async (who: Me) => {
  queryClient.setQueryData([QUERY_KEYS.GET_ME], who)
  await act(async () => {
    root = createRoot(document.createElement('div'))
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(PrefsSync)
      )
    )
    // oxlint-disable-next-line promise/avoid-new -- a few turns of the event loop: the server here answers at once
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
  })
}

const kept = (key: string): unknown =>
  JSON.parse(localStorage.getItem(key) ?? 'null')

afterEach(() => {
  leave()
  vi.unstubAllGlobals()
  queryClient.clear()
  localStorage.clear()
})

test('a setting changed here while a sync is sending keeps the change', async () => {
  const sent = serve(
    me('mine'),
    { lyricsCustomHue: { at: 5, value: 200 } },
    () => {
      setHere('lyricsCustomHue', 90)
    }
  )
  // Newer here, so there is something to send
  setHere('lyricsTwoLines', true)

  await visit(me('mine'))

  expect(sent).toContainEqual({ key: 'lyricsTwoLines', value: true })
  expect(kept('lyricsCustomHue')).toBe(90)
})

// The account `first` picks a theme and a song's style on this device, then its session ends
const leftBy = async (first: string) => {
  serve(me(first), {})
  await visit(me(first))
  setHere('lyricsTheme', 'first')
  setHere('lyricsStyle:ZRtdQ81jPUQ', { v: 1 })
  leave()
}

test('another account is sent nothing the last one set, and starts from its own settings', async () => {
  await leftBy('first')

  const sent = serve(me('second'), {
    lyricsCustomHue: { at: 5, value: 200 },
  })
  await visit(me('second'))

  expect(sent).toEqual([])
  expect(kept('lyricsTheme')).toBe(null)
  expect(kept('lyricsStyle:ZRtdQ81jPUQ')).toBe(null)
  expect(kept('lyricsCustomHue')).toBe(200)
})

test('settings made while signed out go to whichever account signs in next, unless it has its own', async () => {
  await leftBy('first')
  await visit(NOBODY)
  setHere('lyricsTheme', 'signed out')
  setHere('lyricsCustomHue', 90)
  leave()

  const sent = serve(me('second'), {
    lyricsCustomHue: { at: 5, value: 200 },
  })
  await visit(me('second'))

  expect(sent).toEqual([{ key: 'lyricsTheme', value: 'signed out' }])
  expect(kept('lyricsCustomHue')).toBe(200)
})

test('the same account back finds and sends what changed here meanwhile', async () => {
  await leftBy('first')
  await visit(NOBODY)
  setHere('lyricsCustomHue', 90)
  leave()

  const sent = serve(me('first'), {})
  await visit(me('first'))

  expect(sent.map(({ key }) => key).toSorted()).toEqual([
    'lyricsCustomHue',
    'lyricsStyle:ZRtdQ81jPUQ',
    'lyricsTheme',
  ])
  expect(kept('lyricsTheme')).toBe('first')
})

test('a session that became another account’s since the last check is sent nothing of the last one’s', async () => {
  await leftBy('first')

  const sent = serve(me('second'), {})
  await visit(me('first'))

  expect(sent).toEqual([])
  expect(kept('lyricsTheme')).toBe(null)
})

test('settings changed before the account’s first sync got through are its own too', async () => {
  vi.stubGlobal('fetch', async () => {
    await Promise.resolve()
    return new Response(null, { status: 503 })
  })
  await visit(me('first'))
  setHere('lyricsTheme', 'first')
  leave()

  const sent = serve(me('second'), {})
  await visit(me('second'))

  expect(sent).toEqual([])
  expect(kept('lyricsTheme')).toBe(null)
})

test('the sign-in check asked again while a sync waits on it: the sync goes on with the newer answer', async () => {
  serve(me('mine'), {})
  const answer = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') {
      // oxlint-disable-next-line promise/avoid-new -- an answer that takes a while
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
    }
    return await answer(url, init)
  })
  await visit(me('mine'))
  // The library asks first and the settings join it; then the app reports a new time zone and asks again
  const waiting = Promise.all([confirmedUserId(), confirmedUserId()])
  await act(async () => {
    await recheckAccount()
  })

  expect(await waiting).toEqual(['mine', 'mine'])
})

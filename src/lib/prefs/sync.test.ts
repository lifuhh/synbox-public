// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vite-plus/test'

import { touchPref } from './storage'
import { syncPrefs } from './sync'

const setHere = (key: string, value: unknown) => {
  localStorage.setItem(key, JSON.stringify(value))
  touchPref(key)
}

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

test('a setting changed here while a sync is sending keeps the change', async () => {
  // Newer here, so there is something to send
  setHere('lyricsTwoLines', true)
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    await Promise.resolve()
    if (init?.method === 'POST') {
      setHere('lyricsCustomHue', 90)
      return new Response(null, { status: 204 })
    }
    return Response.json({ prefs: { lyricsCustomHue: { at: 5, value: 200 } } })
  })
  const reload = vi.fn<(key: string) => void>()

  await syncPrefs(reload)

  expect(reload).toHaveBeenCalledWith('lyricsCustomHue')
  expect(localStorage.getItem('lyricsCustomHue')).toBe('90')
})

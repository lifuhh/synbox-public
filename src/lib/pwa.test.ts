// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'

import { until } from '@/lib/testing/until'

import { holdUpdate } from './update-hold'

const worker = vi.hoisted((): { ready: (() => void) | null } => ({
  ready: null,
}))
vi.mock('virtual:pwa-register', () => ({
  registerSW: (options: { onNeedRefresh: () => void }) => {
    worker.ready = options.onNeedRefresh
  },
}))
vi.mock('@/lib/first-screen', () => ({
  firstScreenIn: async () => {
    await Promise.resolve()
  },
}))

it('lets a later page change through when the load it asked for never lands', async () => {
  // No worker waiting: another tab activated the version already, so the load is asked for at once
  vi.stubGlobal('navigator', {
    onLine: true,
    serviceWorker: {
      getRegistration: async () => {
        await Promise.resolve()
      },
    },
  })
  const loads: string[] = []
  vi.spyOn(window.location, 'assign').mockImplementation((to) => {
    loads.push(new URL(to, 'https://synbox.test').pathname)
  })
  let playing = false
  holdUpdate({ holds: () => playing })
  const { openOnNewVersion } = await import('./pwa')
  // Registers once the first screen is in
  await until(() => {
    expect(worker.ready).not.toBeNull()
  })
  worker.ready?.()

  // Two presses before the load is asked for: one load, of the last
  expect(openOnNewVersion('/gallery')).toBe(true)
  expect(openOnNewVersion('/you')).toBe(true)
  await until(() => {
    expect(loads).toEqual(['/you'])
  })

  // The page is still here: the next press loads its own address
  expect(openOnNewVersion('/search')).toBe(true)
  await until(() => {
    expect(loads).toEqual(['/you', '/search'])
  })

  // Still here, and a song plays by now: the press opens in the app
  playing = true
  expect(openOnNewVersion('/about')).toBe(false)
})

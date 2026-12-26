// @vitest-environment happy-dom
import { expect, test, vi } from 'vite-plus/test'

import { until } from '@/lib/testing/until'

const report = vi.hoisted(() => vi.fn())
vi.mock('../instrument', () => ({ report }))

// Sentry comes after the first render, so an error before it would go unseen
test('an error before Sentry is here brings it and is handed over; later ones are Sentry’s own', async () => {
  await import('./early-errors')
  const early = new Error('before the first render')
  window.dispatchEvent(new ErrorEvent('error', { error: early }))
  await until(() => {
    expect(report).toHaveBeenCalledWith({ error: early, from: 'window' })
  })

  // Sentry's own listener has this one: a second report would count it twice
  window.dispatchEvent(new ErrorEvent('error', { error: new Error('later') }))
  expect(report).toHaveBeenCalledTimes(1)
})

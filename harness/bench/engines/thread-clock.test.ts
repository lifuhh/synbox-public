import { describe, expect, test } from 'vite-plus/test'

import { workBetween } from './thread-clock'
import type { ThreadSample } from './thread-clock'

const at = (t: number, fast: number, slow: number): ThreadSample => ({
  fast,
  fastInstructions: fast * 11e6,
  slow,
  slowInstructions: slow * 3e6,
  t,
})

describe('workBetween', () => {
  // Busy on a fast core to 110, then moved to a slow one
  const samples = [at(100, 50, 7), at(110, 60, 7), at(120, 60, 17)]

  test('splits a frame that moved between cores, its edges between samples', () => {
    expect(workBetween(samples, 105, 118)).toMatchObject({ fast: 5, slow: 8 })
  })

  test('says nothing of a time the samples do not reach', () => {
    expect(workBetween(samples, 90, 115)).toBeNull()
    expect(workBetween(samples, 105, 130)).toBeNull()
  })
})

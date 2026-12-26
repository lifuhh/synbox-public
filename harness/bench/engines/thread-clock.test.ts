import { describe, expect, test } from 'vite-plus/test'

import { threadInStep, workBetween } from './thread-clock'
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

test("a page's thread is the one that works and rests as the page is asked to", () => {
  const asked = [true, false, true, false]
  const page = [600e6, 2e6, 580e6, 4e6]
  const helper = [30e6, 1e6, 25e6, 0]
  const busyElsewhere = [900e6, 850e6, 910e6, 870e6]
  const idle = [0, 0, 0, 0]
  expect(threadInStep([busyElsewhere, helper, page, idle], asked)).toBe(2)
  // Another page asked to work in the same rounds: nobody can say which is which
  expect(threadInStep([page, [500e6, 1e6, 640e6, 2e6]], asked)).toBe(null)
  expect(
    threadInStep([busyElsewhere, idle, [600e6, null, null, 0]], asked)
  ).toBe(null)
})

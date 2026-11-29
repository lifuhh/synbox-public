import { describe, expect, test } from 'vite-plus/test'

import {
  focusOf,
  glideAt,
  homeIndex,
  loopCopies,
  planGlide,
  readSwipes,
  releaseTarget,
  TRACKPAD_GLIDE,
} from './carousel-motion'

const release = (position: number, velocity: number, momentum = true) =>
  releaseTarget({ from: 40, maxTravel: 31, momentum, position, velocity })

const flick = (position: number, velocity: number) =>
  releaseTarget({
    from: 40,
    glide: TRACKPAD_GLIDE,
    maxTravel: 31,
    momentum: true,
    position,
    velocity,
  })

describe('releaseTarget', () => {
  // A 300px slide: a gentle 0.3 px/ms swipe and a hard 4 px/ms flick
  test('a hard flick travels several slides, a gentle swipe one', () => {
    expect(release(40.3, 4 / 300)).toBe(47)
    expect(release(40.15, 0.3 / 300)).toBe(41)
  })

  test('a slow drag past the commit distance still moves one slide, either way', () => {
    expect(release(40.12, 0)).toBe(41)
    expect(release(39.88, 0)).toBe(39)
    expect(release(40.05, 0)).toBe(40)
  })

  test('a drag back against its own flick lands where the flick points', () => {
    expect(release(41.2, -1.5 / 300)).toBe(39)
  })

  test('a short trackpad flick goes on to the slide it points at, not back', () => {
    expect(flick(40.05, 0.5 / 500)).toBe(41)
    expect(flick(39.95, -0.5 / 500)).toBe(39)
  })

  test('a flick never runs past the clones', () => {
    expect(release(40.5, 40 / 300)).toBe(71)
  })

  test('reduced motion moves at most one slide', () => {
    expect(release(40.3, 4 / 300, false)).toBe(41)
  })
})

describe('loop', () => {
  test('a short list gets more copies so a flick cannot reach the end', () => {
    expect(loopCopies(32, 16)).toBe(3)
    expect(loopCopies(5, 16)).toBe(9)
    expect(loopCopies(1, 16)).toBe(1)
  })

  test('homeIndex maps any copy of a slide, and negatives, into the middle copy', () => {
    expect(homeIndex(3, 32, 3)).toBe(35)
    expect(homeIndex(70, 32, 3)).toBe(38)
    expect(homeIndex(-1, 32, 3)).toBe(63)
  })
})

describe('glide', () => {
  const FRAME_MS = 1000 / 60
  const path = (distance: number, velocity: number) => {
    const glide = planGlide(distance, velocity)
    const frames = Math.ceil(glide.duration / FRAME_MS)
    return Array.from({ length: frames + 1 }, (_, frame) =>
      glideAt(glide, Math.min(1, (frame * FRAME_MS) / glide.duration))
    )
  }

  test.each([
    [496, 0],
    [496, 0.4],
    [300, 1],
    [1200, 4],
    [40, 4],
    [-250, -1.2],
    [496, 0.1],
  ])(
    '%d px from %d px/ms moves one way and lands on the slide',
    (px, speed) => {
      const xs = path(px, speed)
      const steps = xs.slice(1).map((x, at) => (x - xs[at]) * Math.sign(px))
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(-1e-9)
      expect(xs.at(-1)).toBeCloseTo(px)
    }
  )

  test('turned back, it slows before it turns and still lands on the slide', () => {
    const xs = path(-300, 0.8)
    const turn = xs.indexOf(Math.max(...xs))
    expect(turn).toBeGreaterThan(0)
    expect(Math.max(...xs)).toBeLessThan(60)
    expect(
      xs.slice(turn).every((x, at, rest) => at === 0 || x <= rest[at - 1])
    ).toBe(true)
    expect(xs.at(-1)).toBeCloseTo(-300)
  })

  test('a release goes on at the speed it was let go', () => {
    const [from, to] = path(600, 2)
    expect((to - from) / FRAME_MS).toBeCloseTo(2, 1)
  })

  test('from rest it eases in: the first frame barely moves', () => {
    const [from, to] = path(496, 0)
    expect(to - from).toBeLessThan(1)
  })
})

describe('focusOf', () => {
  test('passes from one slide to the next in step, only ever two slides sharing it', () => {
    for (const position of [40, 40.2, 40.5, 40.9]) {
      const all = [38, 39, 40, 41, 42].map((at) => focusOf(at, position))
      expect(all.reduce((sum, focus) => sum + focus, 0)).toBeCloseTo(1)
    }
  })
})

const run = (dxs: number[], dy = 0) => {
  const read = readSwipes()
  return dxs.map((dx, at) => read(at * 8, dx, dy).kind)
}

describe('readSwipes', () => {
  // Events 8 ms apart: fingers speeding up, then the system's momentum
  const push = [1, 4, 12, 22, 30, 34]
  const momentum = Array.from({ length: 60 }, (_, at) =>
    Math.max(1, Math.round(34 * 0.94 ** (at + 1)))
  )

  test('a swipe is let go once, soon after the fingers lift, and its momentum coasts', () => {
    const kinds = run([...push, ...momentum])
    expect(kinds.filter((kind) => kind === 'release')).toHaveLength(1)
    const at = kinds.indexOf('release')
    expect(at).toBeGreaterThanOrEqual(push.length)
    expect(at).toBeLessThan(push.length + 6)
    expect(kinds.slice(at + 1).every((kind) => kind === 'coast')).toBe(true)
  })

  test('a second swipe in the first one’s momentum moves the row again', () => {
    const kinds = run([...push, ...momentum.slice(0, 40), ...push, ...momentum])
    expect(kinds.filter((kind) => kind === 'release')).toHaveLength(2)
  })

  test('a swipe back in the momentum turns the row', () => {
    const back = [...push, ...momentum].map((dx) => -dx)
    const kinds = run([...push, ...momentum.slice(0, 10), ...back])
    expect(kinds.filter((kind) => kind === 'release')).toHaveLength(2)
  })

  test('a slow drag is followed, never let go early', () => {
    const kinds = run([1, 2, 2, 1, 1, 2, 1, 1, 1, 1, 2, 1])
    expect(kinds.every((kind) => kind === 'follow')).toBe(true)
  })

  test('an up-or-down scroll is the page’s, sideways wobble and all', () => {
    const kinds = run([0, 3, 9, 12, 8, 4], 10)
    expect(kinds.every((kind) => kind === 'pass')).toBe(true)
  })
})

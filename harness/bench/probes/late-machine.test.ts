import { expect, test } from 'vite-plus/test'

import { judgeDock, pillStall, tells } from './dock-nav'
import type { DockFrame } from './dock-nav'
import { judge } from './theater-motion'

const VSYNC = 1000 / 60

// The control bar gone from 1 to 0.3 in one frame (2026-12-26), its fade's other frames as recorded
const fade = (gap: { read: number; drawn: number }) => {
  let [t, clock] = [0, 0]
  const frames = [1, 1, 1, 1, 0.3, 0.22, 0.16, 0.11, 0.05, 0].map((o, i) => {
    t += i === 4 ? gap.read : VSYNC
    clock += i === 4 ? gap.drawn : VSYNC
    const bar = { b: 800, l: 0, o, r: 1000, t: 700 }
    return { clock, parts: { bar }, scroll: 0, t }
  })
  return judge('exit', { frames, input: 0 })
}

test('a fade that skips most of its way in one frame is a teleport when the frame came on time', () => {
  const judged = fade({ drawn: VSYNC, read: VSYNC })
  expect([...judged.teleports]).toEqual(['bar'])
  expect(judged.stall).toBeNull()
})

test('the same step is recorded again in a frame late enough for a fade to make it, by either clock', () => {
  for (const gap of [
    { drawn: 60, read: VSYNC },
    { drawn: VSYNC, read: 60 },
  ]) {
    const judged = fade(gap)
    expect([...judged.teleports]).toEqual([])
    expect(judged.stall).not.toBeNull()
    expect(judged.unexplained).toBe(false)
  }
  // Late, but no fade goes that far in 40ms
  expect([...fade({ drawn: 40, read: 40 }).teleports]).toEqual(['bar'])
  // Late enough to hide anything
  expect(fade({ drawn: 200, read: 200 }).unexplained).toBe(true)
})

// The tab bar at full size, its pill from one tab to the next
const FULL = 374
const pillAt = (pills: number[], late = 0): DockFrame[] => {
  const frames = [
    ...Array.from({ length: 5 }, () => pills[0]),
    ...pills,
    ...Array.from({ length: 20 }, () => pills.at(-1)),
  ]
  return frames.map((pill, i) => ({
    changing: false,
    pill: (pill ?? 0) / FULL,
    t: i * VSYNC + (i > 5 ? late : 0),
    tab: 280 / FULL,
    width: FULL,
  }))
}

test('a pill that crossed over inside a stall was not seen; one that jumped between two frames on time is a fault', () => {
  expect(pillStall(pillAt([4, 280], 900), FULL)).toBeGreaterThan(900)
  // Seen on its way all the same: judged as it is
  expect(pillStall(pillAt([4, 90, 190, 280], 900), FULL)).toBeNull()
  const jumped = pillAt([4, 280])
  expect(pillStall(jumped, FULL)).toBeNull()
  expect(judgeDock(jumped, FULL).map(({ rule }) => rule)).toEqual(['pillJumps'])
})

test("a slow tap counts by the page's own work, not by the clock on the wall", () => {
  expect(tells({ ms: 147, worked: 30 })).toBe(false)
  expect(tells({ ms: 147, worked: null })).toBe(false)
  expect(tells({ ms: 214, worked: 180 })).toBe(true)
  expect(tells({ ms: 60, worked: 50 })).toBe(true)
})

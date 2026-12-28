import { describe, expect, it, vi } from 'vite-plus/test'

import type { Shown } from './fresh-order'
import { freshOrder } from './fresh-order'
import type { Random } from './listening/shuffle'

// 12,000 visits are drawn: under a second, but over 5 on a busy machine
vi.setConfig({ testTimeout: 60_000 })

// Park–Miller's minimal standard generator, seeded, so each run checks the same visits
const MODULUS = 2_147_483_647
const seeded = (seed: number): Random => {
  let state = seed
  return () => {
    state = (state * 48_271) % MODULUS
    return state / MODULUS
  }
}

// The row's size on the live site: 36 songs, 10 of them by five artists with two each
const songs = Array.from({ length: 36 }, (_, index) => ({
  channel: index < 10 ? `pair ${index % 5}` : `artist ${index}`,
  videoId: `s${index}`,
}))
const idsOf = (order: { videoId: string }[]) =>
  order.map((song) => song.videoId)
const later = (before: string[] = [], now: string[] = []) => [
  ...before.filter((id) => !now.includes(id)),
  ...now,
]

// Visits to Home, each resting on `rested` songs of the row
const visits = (count: number, rested: number, seed: number) => {
  const random = seeded(seed)
  const orders: string[][] = []
  let shown: Shown = {}
  for (let visit = 0; visit < count; visit += 1) {
    const order = idsOf(freshOrder('recommendations', songs, shown, random))
    orders.push(order)
    shown = {
      led: later(shown.led, order.slice(0, 1)),
      recommendations: later(shown.recommendations, [
        ...order.slice(-1),
        ...order.slice(0, rested + 1),
      ]),
    }
  }
  return orders
}

describe('the recommendations', () => {
  it('open on another song for many visits, however long each one is', () => {
    for (const rested of [1, 4, 12, 35]) {
      for (let seed = 1; seed <= 50; seed += 1) {
        const openers = visits(60, rested, seed).map((order) => order[0])
        const soonest = Math.min(
          ...openers.map((opener, visit) => {
            const again = openers.indexOf(opener, visit + 1)
            return again === -1 ? openers.length : again - visit
          })
        )
        expect(soonest).toBeGreaterThanOrEqual(9)
      }
    }
  })

  it('show nothing beside the first song that was beside it or on it the visit before', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const orders = visits(30, 1, seed)
      for (const [visit, order] of orders.slice(1).entries()) {
        const before = orders[visit]
        const seen = new Set([...before.slice(0, 2), ...before.slice(-1)])
        const now = [...order.slice(0, 2), ...order.slice(-1)]
        expect(now.filter((id) => seen.has(id))).toEqual([])
      }
    }
  })

  it('hold every song once, also in a list of one, two or three seen before', () => {
    for (const length of [0, 1, 2, 3, 36]) {
      const list = songs.slice(0, length)
      const ids = idsOf(list)
      const shown = { led: ids, recommendations: ids }
      const order = idsOf(
        freshOrder('recommendations', list, shown, seeded(length + 1))
      )
      expect(order.toSorted()).toEqual(ids.toSorted())
    }
  })

  it('open a small list on a song it did not open on last time', () => {
    const list = songs.slice(0, 3)
    let shown: Shown = {}
    const random = seeded(3)
    const openers = Array.from({ length: 20 }, () => {
      const [opener] = idsOf(freshOrder('recommendations', list, shown, random))
      shown = {
        led: later(shown.led, [opener]),
        recommendations: later(shown.recommendations, [opener]),
      }
      return opener
    })
    expect(openers.filter((id, visit) => id === openers[visit - 1])).toEqual([])
  })
})

describe('the gallery', () => {
  it('starts with songs not seen lately, and ends with those seen last', () => {
    const seen = idsOf(songs).slice(0, 12)
    const order = idsOf(
      freshOrder('gallery', songs, { gallery: seen }, seeded(1))
    )
    expect(order.slice(-12).toSorted()).toEqual(seen.toSorted())
  })

  it('goes back to songs seen longest ago once all have been', () => {
    const seen = idsOf(songs)
    const order = idsOf(
      freshOrder('gallery', songs, { gallery: seen }, seeded(1))
    )
    expect(order.slice(0, 18).toSorted()).toEqual(seen.slice(0, 18).toSorted())
  })
})

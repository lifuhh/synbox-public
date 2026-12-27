// The order of Home's two shuffled lists. A plain shuffle forgets what it showed: with 36 songs in the row, two of ten
// visits opened on the same song three times in four, which reads as a bad shuffle. So this device remembers what it was
// shown, and a new order starts with what was not on screen lately
import { z } from 'zod'

import type { Random } from './listening/shuffle'
import { spreadShuffle } from './listening/shuffle'

export type HomeList = 'recommendations' | 'gallery'

interface Song {
  videoId: string
  author?: string
  channel?: string
}

// Video ids, the latest last. `led`: the songs the row opened on
export type Shown = Partial<Record<HomeList | 'led', string[]>>

const STORE = 'synbox:home-shown'
// Covers the half of the gallery held back (HELD_BACK) until it has 800 songs
const KEPT = 400
const shownSchema = z.object({
  gallery: z.array(z.string()).optional(),
  led: z.array(z.string()).optional(),
  recommendations: z.array(z.string()).optional(),
})

const readShown = (): Shown => {
  try {
    const stored = shownSchema.safeParse(
      JSON.parse(localStorage.getItem(STORE) ?? '{}')
    )
    return stored.success ? stored.data : {}
  } catch {
    return {}
  }
}

export const markShown = (list: keyof Shown, ids: readonly string[]) => {
  const shown = readShown()
  const now = new Set(ids)
  const earlier = (shown[list] ?? []).filter((id) => !now.has(id))
  try {
    localStorage.setItem(
      STORE,
      JSON.stringify({ ...shown, [list]: [...earlier, ...now].slice(-KEPT) })
    )
  } catch {
    // Storage is full or blocked: the next order is a plain shuffle
  }
}

const artistOf = (song: Song) => song.author ?? song.channel ?? ''

// How lately each song was in `ids`: 0 for never, then higher the later
const recencyIn = (ids: readonly string[] = []) => {
  const places = new Map(ids.map((id, index) => [id, index + 1]))
  return (song: Song) => places.get(song.videoId) ?? 0
}

// The share of a list held back as seen lately. The other half is enough to surprise with
const HELD_BACK = 0.5

const split = <S extends Song>(
  songs: readonly S[],
  ids: readonly string[] | undefined
) => {
  const recency = recencyIn(ids)
  const held = new Set(
    songs
      .filter((song) => recency(song) > 0)
      .toSorted((a, b) => recency(b) - recency(a))
      .slice(0, Math.floor(songs.length * HELD_BACK))
  )
  return { fresh: songs.filter((song) => !held.has(song)), held: [...held] }
}

const galleryOrder = <S extends Song>(
  songs: readonly S[],
  shown: Shown,
  random: Random
) => {
  const { fresh, held } = split(songs, shown.gallery)
  return [
    ...spreadShuffle(fresh, artistOf, random),
    ...spreadShuffle(held, artistOf, random),
  ]
}

// The row loops, so its last songs stand to the left of its first
const LEFT_OF_FIRST = 3

const rowOrder = <S extends Song>(
  songs: readonly S[],
  shown: Shown,
  random: Random
) => {
  const { fresh, held } = split(songs, shown.recommendations)
  const ring = spreadShuffle(fresh, artistOf, random)
  // It opens on one of the half that opened it longest ago, or never. Turning the ring to that song, instead of moving
  // the song, keeps each artist's songs apart
  const led = recencyIn(shown.led)
  const openers = new Set(
    ring
      .toSorted((a, b) => led(a) - led(b))
      .slice(0, Math.ceil(ring.length / 2))
  )
  const first = Math.max(
    0,
    ring.findIndex((song) => openers.has(song))
  )
  const turned = [...ring.slice(first), ...ring.slice(0, first)]
  const cut =
    turned.length - Math.min(LEFT_OF_FIRST, Math.floor(turned.length / 2))
  return [
    ...turned.slice(0, cut),
    ...spreadShuffle(held, artistOf, random),
    ...turned.slice(cut),
  ]
}

// Math.random, not the cryptographic source: the harness seeds it, so that its runs compare the same songs
export const freshOrder = <S extends Song>(
  list: HomeList,
  songs: readonly S[],
  shown: Shown = readShown(),
  random: Random = Math.random
): S[] =>
  list === 'gallery'
    ? galleryOrder(songs, shown, random)
    : rowOrder(songs, shown, random)

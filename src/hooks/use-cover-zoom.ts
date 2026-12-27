import { useEffect, useSyncExternalStore } from 'react'
import { z } from 'zod'

import type { CoverFit } from '@/lib/cover-zoom'
import { firstScreenIn } from '@/lib/first-screen'

const STORE = 'synbox:cover-fit'
// The latest measured. One dropped is measured again the next time it shows
const KEPT = 1000
const UNCHANGED: CoverFit = { x: 0, y: 0, zoom: 1 }

const readStore = () => {
  try {
    const stored = z
      .record(
        z.string(),
        z.object({
          x: z.number().min(-0.5).max(0.5),
          y: z.number().min(-0.5).max(0.5),
          zoom: z.number().min(1).max(2),
        })
      )
      .safeParse(JSON.parse(localStorage.getItem(STORE) ?? '{}'))
    return stored.success ? stored.data : {}
  } catch {
    return {}
  }
}

// Measured once per picture and kept, so on later visits it is drawn zoomed from its first frame
const known = new Map<string, CoverFit>(Object.entries(readStore()))
const asked = new Set<string>()
const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// The pixel reading loads on demand, after the page: the first load carries only this store. A picture that
// can't be read is not recorded, so the next visit asks again
const measure = async (src: string) => {
  const { measureCover } = await import('@/lib/cover-zoom')
  const fit = await measureCover(src)
  if (fit === null) {
    return
  }
  known.set(src, fit)
  try {
    localStorage.setItem(
      STORE,
      JSON.stringify(Object.fromEntries([...known].slice(-KEPT)))
    )
    // The store before this one, kept by song
    localStorage.removeItem('synbox:cover-zoom')
  } catch {
    // Storage is full or blocked: the measurement still holds for this visit
  }
  for (const listener of listeners) {
    listener()
  }
}

/** Measures the picture at `src` unless it has been. Called as a card's picture arrives, so its bars go at once */
export const readCover = (src: string) => {
  if (!known.has(src) && !asked.has(src)) {
    asked.add(src)
    void measure(src)
  }
}

/** Measures a list's pictures ahead of its scroll. Most are out of view: measured at once, they shared the connection
 *  with the ones on screen */
export const useReadCovers = (
  songs: { thumbnailUrl: string }[] | undefined
) => {
  useEffect(() => {
    void (async () => {
      await firstScreenIn()
      for (const { thumbnailUrl } of songs ?? []) {
        readCover(thumbnailUrl)
      }
    })()
  }, [songs])
}

/** How the picture at `src` fills a 16:9 frame with no black bars (`lib/cover-zoom.ts`): unchanged until it is
 *  measured */
export const useCoverFit = (src: string): CoverFit =>
  useSyncExternalStore(subscribe, () => known.get(src) ?? UNCHANGED)

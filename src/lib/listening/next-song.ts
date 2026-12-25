import { useAtom, useAtomValue } from 'jotai'

import { historyAtom } from '@/lib/library/store'

import type { ListSong } from './model'
import { followSong, nextSong } from './model'
import { useNextList } from './recommendations'
import type { OpenedBy } from './store'
import { autoplayAtom, contextAtom, queueAtom } from './store'

// A recommendation among the songs played this recently is passed over
const RECENT = 20

export interface NextSong {
  song: ListSong
  // A song from the queue leaves the playlist waiting; the playlist's own is in it
  by: OpenedBy | undefined
  // Moves the queue and the playlist on to it. Whoever plays it calls this once, then opens it
  take: () => void
}

// What plays after `videoId`, on the player page and in the mini bar alike (model › nextSong): the queue's first song,
// else the playlist's next, else a recommendation not played lately. `pressed`: Next was pressed, which goes on to a
// recommendation with autoplay off too
export const useNextSong = (videoId: string) => {
  const [queue, setQueue] = useAtom(queueAtom)
  const [context, setContext] = useAtom(contextAtom)
  const autoplay = useAtomValue(autoplayAtom)
  const history = useAtomValue(historyAtom)
  const { all, songs } = useNextList(videoId)
  return function stepFrom(pressed: boolean): NextSong | null {
    const state = { autoplay, context, queue }
    const recent = history.slice(0, RECENT).map((item) => item.videoId)
    // A chip whose songs were all played lately hands over to the whole list rather than stopping
    const next =
      nextSong(state, videoId, songs, recent, pressed) ??
      nextSong(state, videoId, all, recent, pressed)
    if (next === null) {
      return null
    }
    const queued = next.context === context
    return {
      by: queued ? 'queued' : undefined,
      song: next.song,
      take: () => {
        setQueue(next.queue)
        setContext(followSong(next.context, next.song.videoId, queued))
      },
    }
  }
}

import { useAtom } from 'jotai'
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'

import { repeatAtom } from '@/context/atoms'
import type { RepeatMode } from '@/context/atoms'

// The button's order: off, over and over, one more time, off
const NEXT_REPEAT: Record<RepeatMode, RepeatMode> = {
  forever: 'once',
  off: 'forever',
  once: 'off',
}

// What the song's end leads to: start it again; it was already sent back and hasn't got there; or it is over
export type SongEnd = 'restart' | 'restarting' | 'over'

// Past this the song is playing again: a player just sent back can say 0 for a moment, then the end once more
const RESTARTED_SEC = 1

// Repeat for the song on the player. It belongs to that song: another one starts without it, and it goes with the
// song to the mini bar and back. `atEnd` is asked whenever the end is seen, and Repeat Once is used up by the first
// answer, so the next end goes on to whatever plays next. `beforeEnd` is told the time while the song is short of
// its end: a song sent back reports the end until the seek lands, seconds later on a slow connection, and that is
// not a second end
export const useRepeat = (videoId: string) => {
  const [repeat, setRepeat] = useAtom(repeatAtom)
  const mode = repeat?.videoId === videoId ? repeat.mode : 'off'
  const stale = repeat !== null && repeat.videoId !== videoId
  useEffect(() => {
    if (stale) {
      setRepeat(null)
    }
  }, [stale, setRepeat])

  const latest = useRef(mode)
  useLayoutEffect(() => {
    latest.current = mode
  })
  const restarting = useRef(false)
  const atEnd = useCallback((): SongEnd => {
    if (restarting.current) {
      return 'restarting'
    }
    if (latest.current === 'off') {
      return 'over'
    }
    restarting.current = true
    if (latest.current === 'once') {
      setRepeat(null)
    }
    return 'restart'
  }, [setRepeat])
  const beforeEnd = useCallback((time: number) => {
    if (time > RESTARTED_SEC) {
      restarting.current = false
    }
  }, [])

  const handleCycle = () => {
    setRepeat({ mode: NEXT_REPEAT[mode], videoId })
  }
  return { atEnd, beforeEnd, handleCycle, mode }
}

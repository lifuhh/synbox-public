import { holdUpdate } from '@/lib/update-hold'

// The song and an app update, which loads the page and takes the player with it. While a song plays, or the next
// one is on its way, the update waits (update-hold.ts). Once it is paused the page may load, and the song goes on
// from the same place after, Repeat with it

const REPEAT_MODES = ['off', 'forever', 'once'] as const
export type RepeatMode = (typeof REPEAT_MODES)[number]

interface Place {
  videoId: string
  time: number
  duration: number
  /** Repeat goes on with the song */
  repeat: RepeatMode
}
const PLACE_KEY = 'listeningPlace'
// This close to its end a song is over: it starts again
const END_SEC = 2

const readPlace = (): Place | null => {
  try {
    const stored: unknown = JSON.parse(
      sessionStorage.getItem(PLACE_KEY) ?? 'null'
    )
    return typeof stored === 'object' &&
      stored !== null &&
      'videoId' in stored &&
      typeof stored.videoId === 'string' &&
      'time' in stored &&
      typeof stored.time === 'number' &&
      'duration' in stored &&
      typeof stored.duration === 'number'
      ? {
          duration: stored.duration,
          repeat:
            REPEAT_MODES.find(
              (mode) => 'repeat' in stored && stored.repeat === mode
            ) ?? 'off',
          time: stored.time,
          videoId: stored.videoId,
        }
      : null
  } catch {
    // Storage blocked: the song starts from the top
    return null
  }
}
// Where the song was before the page loaded, until a song plays
let place = readPlace()
const keepPlace = (next: Place | null) => {
  place = next
  try {
    if (next === null) {
      sessionStorage.removeItem(PLACE_KEY)
    } else {
      sessionStorage.setItem(PLACE_KEY, JSON.stringify(next))
    }
  } catch {
    // Storage blocked: the song starts from the top after a load
  }
}
const placeOf = (videoId: string) => (place?.videoId === videoId ? place : null)

export const keptStart = (videoId: string) => placeOf(videoId)?.time ?? 0
export const keptRepeat = (videoId: string): RepeatMode =>
  placeOf(videoId)?.repeat ?? 'off'
// How far into the song that is, 0 to 1
export const keptProgress = (videoId: string) => {
  const kept = placeOf(videoId)
  return kept === null ? 0 : kept.time / kept.duration
}

// A song plays: the place has been used
export const forgetPlace = () => {
  if (place !== null) {
    keepPlace(null)
  }
}

// `now`: the playback session's song (player-stage/playback-session.ts), 0 long until the player has it
export const holdUpdateForSong = (
  now: () => {
    videoId: string | null
    going: boolean
    time: number
    duration: number
    repeat: RepeatMode
  }
) => {
  holdUpdate({
    holds: (to) => {
      const { going, videoId } = now()
      return (
        going ||
        // The mini bar tapped: the same song, going back to its page
        (videoId !== null &&
          to?.pathname === `/v/${videoId}` &&
          to.pathname !== window.location.pathname)
      )
    },
    leaving: () => {
      const { duration, repeat, time, videoId } = now()
      if (videoId !== null && duration > 0 && time > 0) {
        keepPlace(
          time < duration - END_SEC ? { duration, repeat, time, videoId } : null
        )
      }
    },
  })
}

import { useAtom, useSetAtom } from 'jotai'
import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useNavigate } from 'react-router'

import {
  getDuration,
  getPlayback,
  getTime,
  openSong,
  pause,
  play,
  subscribeFrame,
  togglePlay,
} from '@/components/player-stage/playback-session'
import type { Playback } from '@/components/player-stage/playback-session'
import {
  usePlayback,
  usePlayerVolume,
  useSurface,
} from '@/components/player-stage/use-playback'
import {
  floatEngine,
  glideEngine,
} from '@/components/player-stage/youtube-engine'
import { useSongPresence } from '@/lib/library/presence'
import { addToHistoryAtom } from '@/lib/library/store'
import type { ListSong } from '@/lib/listening/model'
import { leftSong } from '@/lib/listening/model'
import { useNextSong } from '@/lib/listening/next-song'
import { keptProgress } from '@/lib/listening/song-hold'
import {
  playedAtom,
  resumeSongAtom,
  songPath,
  songState,
} from '@/lib/listening/store'
import { skipNextNavTransition } from '@/lib/nav/app-router'
import { countListen } from '@/lib/song-stats'

import { growFromBar } from './grow-from-bar'
import type { MiniButton } from './mini-bar-view'
import { MiniBarView, THUMB_RADIUS_PX } from './mini-bar-view'

// The player's wide layout (watch-page.tsx), which has no drag to minimise to grow back along
const WIDE = '(min-width: 1000px)'

// A wait shorter than this keeps the button as it was: a pause or a play is answered in less
const WAIT_SHOWS_MS = 800

// What the button shows: Pause only over a song that plays, and a spinner over one that keeps the listener waiting
const useButton = (
  phase: Playback['phase']['kind'],
  going: boolean
): MiniButton => {
  let settled: MiniButton | null = going ? null : 'play'
  if (phase === 'playing') {
    settled = 'pause'
  } else if (phase === 'stalled' || phase === 'error') {
    settled = 'retry'
  }
  const [shown, setShown] = useState<MiniButton>(settled ?? 'waiting')
  if (settled !== null && settled !== shown) {
    setShown(settled)
  }
  const waiting = settled === null
  useEffect(() => {
    const timer = waiting
      ? setTimeout(() => {
          setShown('waiting')
        }, WAIT_SHOWS_MS)
      : undefined
    return () => {
      clearTimeout(timer)
    }
  }, [waiting])
  return settled ?? shown
}

// A song started here, not on its page, is a listen and goes in the history as the page would have done
const useListenHere = (song: ListSong, startedHere: boolean) => {
  const presence = useSongPresence(song.videoId)
  const addToHistory = useSetAtom(addToHistoryAtom)
  const inLibrary = presence.kind === 'in-library'
  useEffect(() => {
    if (startedHere && inLibrary) {
      countListen(song.videoId)
      addToHistory(song)
    }
  }, [startedHere, inLibrary, song, addToHistory])
}

// A computed `scale` ('none' or one number) as a number
const scaleOf = (value: string | null | undefined) => {
  const scale = Number(value)
  return value !== null &&
    value !== undefined &&
    value !== '' &&
    Number.isFinite(scale)
    ? scale
    : 1
}

// The bar zooms with the tabs when the top bar's state flips: the whole dock scales, as one CSS transition
// (globals.css). The video, laid over the thumbnail from outside the dock, glides along with the same timing
// (youtube-engine › glideEngine), to where the thumbnail ends: the zoom about the dock's origin, applied to where it
// is now. Read on the flip itself, the style flushed so the transition exists
const followZoom = (thumb: HTMLElement, dock: HTMLElement) => {
  const observer = new MutationObserver(() => {
    const style = getComputedStyle(dock)
    const now = scaleOf(style.scale)
    const zoom = dock
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === 'scale'
      )
    const frames =
      zoom?.effect instanceof KeyframeEffect ? zoom.effect.getKeyframes() : []
    const last = frames.at(-1)?.scale
    if (zoom === undefined || typeof last !== 'string' || now === 0) {
      return
    }
    const ratio = scaleOf(last) / now
    const [ox = 0, oy = 0] = style.transformOrigin
      .split(' ')
      .map((part) => Number(part.replace('px', '')))
    const box = dock.getBoundingClientRect()
    const x = box.left + ox * now
    const y = box.top + oy * now
    const at = thumb.getBoundingClientRect()
    glideEngine(
      {
        height: at.height * ratio,
        left: x + (at.left - x) * ratio,
        top: y + (at.top - y) * ratio,
        width: at.width * ratio,
      },
      zoom
    )
  })
  observer.observe(document.documentElement, {
    attributeFilter: ['data-topbar-state'],
  })
  return () => {
    observer.disconnect()
  }
}

// The video shrunk onto the thumbnail; handing the song back to its page, it stays there until the page places it
const floatThumb = (el: HTMLElement, restoring: RefObject<boolean>) => {
  const release = floatEngine(el, THUMB_RADIUS_PX)
  return () => {
    release({ keepShown: restoring.current })
  }
}

// The installed app's mini player, above the tabs: the song left on the player page goes on here. Its picture is
// the video itself while it plays (the one YouTube player, laid over it: youtube-engine), the still thumbnail
// otherwise, since a paused embed draws YouTube's own overlays. A line along its foot is the song's progress.
// Tapping it goes back to the player, the song going on where it is; when it ends, the next one plays here. The song
// itself is the playback session's (player-stage/playback-session.ts)
const MiniPlayer = ({
  song,
  onClose,
}: {
  song: ListSong
  onClose: () => void
}) => {
  const setSong = useSetAtom(resumeSongAtom)
  const navigate = useNavigate()
  const playback = usePlayback()
  // Not after a reload, which brings the bar back without a player
  const mine = playback.videoId === song.videoId
  const going = mine && playback.going
  const phase = mine ? playback.phase.kind : 'paused'
  const button = useButton(phase, going)
  const [startedHere, setStartedHere] = useState(false)
  const restoring = useRef(false)
  const thumb = useRef<HTMLSpanElement>(null)
  const line = useRef<HTMLSpanElement>(null)
  // Landing from the drag to minimise, the bar's stand-in was already showing in its place: no fade in. Marked once,
  // before paint, so the flag clearing later doesn't start the fade then (globals.css)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (
      box.current !== null &&
      'minimised' in document.documentElement.dataset
    ) {
      box.current.dataset.landed = ''
    }
  }, [])

  const stepFrom = useNextSong(song.videoId)
  const setPlayed = useSetAtom(playedAtom)
  useListenHere(song, startedHere)
  const step = stepFrom(false)
  useSurface({
    keepsPlaying: () => restoring.current,
    onOver:
      step === null
        ? undefined
        : () => {
            // One render, or the bar would show the song before with the next one's state
            flushSync(() => {
              step.take()
              setPlayed((played) => leftSong(played, song))
              setSong(step.song)
              setStartedHere(true)
              openSong(step.song.videoId)
              play()
            })
          },
  })
  const first = useRef(song.videoId)
  useLayoutEffect(() => {
    const { going: coming, phase: at, videoId } = getPlayback()
    if (videoId !== first.current) {
      // Left before the bar knew the page's song: nothing plays that the bar doesn't name
      pause()
    } else if (coming && (at.kind === 'loading' || at.kind === 'ready')) {
      // It follows an end, and the page left was to play it once its lyrics came
      play()
    }
  }, [])

  // A song that plays muted here (the browser refused sound when it started, or the listener muted it on the
  // player) shows Unmute: the press is the permission the browser waits for, as the stage's Tap to Unmute. The saved
  // volume follows, so the player agrees when the bar is tapped
  const { saved, setVolume, volume } = usePlayerVolume()

  // The video over the thumbnail while it plays
  useLayoutEffect(() => {
    const el = thumb.current
    return going && el !== null ? floatThumb(el, restoring) : undefined
  }, [going])
  useEffect(() => {
    const el = thumb.current
    const dock = el?.closest<HTMLElement>('[data-tabbar-root]')
    return el && dock ? followZoom(el, dock) : undefined
  }, [])

  // The progress line, written straight to its transform each frame while the song plays
  useEffect(() => {
    const draw = (time: number) => {
      const duration = getDuration()
      const progress =
        mine && duration > 0 ? time / duration : keptProgress(song.videoId)
      line.current?.style.setProperty(
        'scale',
        `${phase === 'ended' ? 1 : progress} 1`
      )
    }
    draw(getTime())
    return phase === 'playing' ? subscribeFrame(draw) : undefined
  }, [mine, phase, song.videoId])

  const toggle = () => {
    if (!mine) {
      openSong(song.videoId)
      play()
    } else if (going) {
      // On its way counts as playing: the press takes it back
      pause()
    } else {
      togglePlay()
    }
  }

  return (
    <div ref={box} data-resume-box>
      <MiniBarView
        song={song}
        button={button}
        ended={phase === 'ended'}
        muted={volume.muted}
        thumbRef={thumb}
        lineRef={line}
        onOpen={(event) => {
          restoring.current = mine
          // The player the drag to minimise works on (watch-page.tsx: not wide) grows back out of this bar, starting
          // on the tap; a new tab or window opens the link as it is
          const el = thumb.current
          if (
            el === null ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            matchMedia(WIDE).matches
          ) {
            return
          }
          event.preventDefault()
          // In a transition, so React renders the player page in slices between the grow's frames
          growFromBar(el, () => {
            skipNextNavTransition()
            startTransition(() => {
              void navigate(songPath(song.videoId), {
                state: songState(song.videoId, 'resume'),
              })
            })
          })
        }}
        onToggle={toggle}
        onUnmute={() => {
          setVolume({ ...saved, muted: false })
        }}
        onClose={() => {
          pause()
          onClose()
        }}
      />
    </div>
  )
}

const MiniBar = () => {
  const [song, setSong] = useAtom(resumeSongAtom)
  if (song === null) {
    return null
  }
  return (
    <MiniPlayer
      song={song}
      onClose={() => {
        setSong(null)
      }}
    />
  )
}

export default MiniBar

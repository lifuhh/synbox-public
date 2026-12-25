import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import {
  LoaderCircleIcon,
  PlayIcon,
  RotateCcwIcon,
  RotateCwIcon,
  VolumeXIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  lyricsStylePanelAtom,
  lyricsVisibilityAtom,
  playbackRateAtom,
  playerChromeHeldAtom,
  playerChromeOpenAtom,
  playerVolumeAtom,
  stageClockAtom,
  stageFullscreenAtom,
} from '@/context/atoms'
import { PHONE_QUERY, useLandscapeLock } from '@/hooks/use-landscape-lock'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useThemeColor } from '@/hooks/use-theme-color'
import { useWakeLock } from '@/hooks/use-wake-lock'
import { trackLyricsFeature } from '@/lib/usage'
import { transitionLayout } from '@/lib/view-transition'
import type { CssVars } from '@/types'
import { cn } from '@/utils/cn'

import { CenterPlayButton, useYouTubeCenterShowing } from './center-play-button'
import { PlayFlash, usePlayFlash } from './play-flash'
import { clampSeek, HOLD_JUMP_MS, holdStep } from './seek-steps'
import { shortcutFor } from './shortcuts'
import type { PlayerAction } from './shortcuts'
import { StageControls, stepSpeed } from './stage-controls'
import { useIdle } from './use-idle'
import { useRepeat } from './use-repeat'
import type { SeekFlash } from './use-stage-taps'
import { TAP_SEEK_SEC, useStageTaps } from './use-stage-taps'
import type {
  PlayerVolume,
  StagePhase,
  StagePlayer,
} from './use-you-tube-player'
import { useYouTubePlayer } from './use-you-tube-player'
import type { VideoFit } from './video-fit'
import { useVideoAspect, useVideoFit } from './video-fit'
import { setEngineRate } from './youtube-engine'
import type { YouTubeQuirks } from './youtube-quirks'

// The floating UI goes this long after the last input: with a finger, and 40% sooner with a mouse (owner,
// 2026-10-25), whose controls are a hover away
const IDLE_MS = 1800
const MOUSE_IDLE_MS = 1080
const VOLUME_STEP = 0.05

const COVERED_PHASES = new Set<StagePhase['kind']>([
  'loading',
  'ready',
  'starting',
  'ended',
  'stalled',
])

// A pause leaves the frame in view: with controls=0 YouTube draws nothing over a paused video
const coversPhase = (phase: StagePhase) =>
  COVERED_PHASES.has(phase.kind) || (phase.kind === 'playing' && !phase.settled)

// Calls `handler` inside the next trusted click or key press anywhere, while the browser still counts it
const onNextPress = (handler: () => void) => {
  const types = ['click', 'keydown'] as const
  const listener = (event: Event) => {
    if (event.isTrusted) {
      handler()
    }
  }
  for (const type of types) {
    window.addEventListener(type, listener, { capture: true })
  }
  return () => {
    for (const type of types) {
      window.removeEventListener(type, listener, { capture: true })
    }
  }
}

// The video's box: whole inside the stage, or covering it
const BOX_WIDTH: Record<VideoFit, string> = {
  fit: 'w-[min(100cqw,calc(var(--video-aspect)*100cqh))]',
  zoom: 'w-[max(100cqw,calc(var(--video-aspect)*100cqh))]',
}
// Upright, the lyrics get the space under a whole video, and lie over one that covers the stage
const LYRICS_TOP: Record<VideoFit, string> = {
  fit: 'portrait:top-[calc(var(--video-cy)+min(50cqw/var(--video-aspect),50cqh)+0.5rem)]',
  zoom: '',
}

// What sits outside the stage reads from it: the song's clock (the watch page's lyrics), and whether it is the
// whole screen now (fullscreen, or iPhone's stand-in), which turns the watch page back into the stage alone
const usePublishStage = (
  { getTime, seek, pause, subscribeFrame, phase }: StagePlayer,
  fullscreen: boolean,
  immersive: boolean,
  onEnded: (() => void) | undefined
) => {
  // The song played to its end (not repeating): the page decides what plays next
  const onEndedRef = useRef(onEnded)
  useLayoutEffect(() => {
    onEndedRef.current = onEnded
  })
  const ended = phase.kind === 'ended'
  useEffect(() => {
    if (ended) {
      onEndedRef.current?.()
    }
  }, [ended])
  const setClock = useSetAtom(stageClockAtom)
  useEffect(() => {
    setClock({ getTime, pause, seek, subscribeFrame })
    return () => {
      setClock(null)
    }
  }, [getTime, pause, seek, subscribeFrame, setClock])
  const setStageFullscreen = useSetAtom(stageFullscreenAtom)
  const full = fullscreen || immersive
  useEffect(() => {
    setStageFullscreen(full)
  }, [full, setStageFullscreen])
  useEffect(
    () => () => {
      setStageFullscreen(false)
    },
    [setStageFullscreen]
  )
}

const markImmersive = () => {
  const root = document.documentElement
  root.dataset.immersive = ''
  return () => {
    delete root.dataset.immersive
  }
}

// Full Screen. The whole page goes fullscreen, not just the stage, so the rail and the controls stay in reach;
// iPhone Safari has no fullscreen for a page, and a browser may refuse it, so there it hides the app's own top bar
// instead (`immersive`). A phone has no upright full screen: there it holds the player on its side until the
// phone, turned on its side, is turned upright again (use-landscape-lock). `shown`: whether the button reads Exit
// Fullscreen
const useFullscreen = () => {
  const [fullscreen, setFullscreen] = useState(false)
  const [immersive, setImmersive] = useState(false)
  const landscape = useLandscapeLock()
  const phone = useMediaQuery(PHONE_QUERY)
  const onItsSide = useMediaQuery('(orientation: landscape)')
  const showImmersive = (on: boolean) => {
    transitionLayout('zoom', () => {
      setImmersive(on)
    })
  }
  const enterFullscreen = async () => {
    try {
      await document.documentElement.requestFullscreen()
    } catch {
      // Chrome rejects with a TypeError when it refuses (a site setting, a policy, the click's activation used up)
      showImmersive(true)
    }
  }
  const toggleFullscreen = () => {
    if (matchMedia(PHONE_QUERY).matches) {
      void landscape.toggleFullscreen()
      return
    }
    if (immersive || !document.fullscreenEnabled) {
      showImmersive(!immersive)
      return
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    void enterFullscreen()
  }

  // Before paint, so the zoom's view transition snapshots the full-screen layout
  useLayoutEffect(() => (immersive ? markImmersive() : undefined), [immersive])

  useEffect(() => {
    const sync = () => {
      setFullscreen(document.fullscreenElement !== null)
    }
    document.addEventListener('fullscreenchange', sync)
    return () => {
      document.removeEventListener('fullscreenchange', sync)
    }
  }, [])

  return {
    fullscreen,
    immersive,
    setImmersive,
    // On a phone on its side the player is always full screen
    shown: fullscreen || immersive || (phone && (landscape.held || onItsSide)),
    toggleFullscreen,
  }
}

// The floating UI shows after input until idle, never while locked or dragging. Paused, it stays while the
// mouse is over the player and goes with it. With a finger it also stays while YouTube's own centre button shows
// under ours, so the centre button never outlives the rest of the UI on its own. With a mouse it doesn't wait for
// that: the rest goes on idle or the moment the mouse leaves. A tap that hides the controls (`dismissed`) hides
// them whatever holds them, paused or not (owner, 2026-10-25). Either way the centre button alone stays over
// YouTube's until it goes (CenterPlayButton). Something that must be seen beside its button holds it (`held`)
const showsControls = (state: {
  locked: boolean
  dragging: boolean
  idle: boolean
  held: boolean
  dismissed: boolean
  outside: boolean
  playing: boolean
  mouse: boolean
  youTubeCenterShowing: boolean
}) =>
  !state.locked &&
  !state.dragging &&
  (!state.idle ||
    state.held ||
    (!state.dismissed &&
      ((state.youTubeCenterShowing && !state.mouse) ||
        (!state.playing && !state.outside))))

const SeekFlashBadge = ({ flash }: { flash: SeekFlash }) => (
  <div
    className={cn(
      'pointer-events-none absolute top-(--video-cy) z-26 flex w-1/3 -translate-y-1/2 justify-center',
      flash.side === 'back' ? 'left-0' : 'right-0'
    )}>
    <span
      key={flash.key}
      className='flex animate-in items-center gap-1 rounded-full bg-black/55 px-4 py-2 text-base font-semibold text-white tabular-nums shadow-stage backdrop-blur-md zoom-in-90 fade-in'>
      {flash.side === 'back' ? (
        <RotateCcwIcon className='size-4' aria-hidden />
      ) : null}
      {flash.side === 'back' ? '−' : '+'}
      {flash.seconds}s
      {flash.side === 'forward' ? (
        <RotateCwIcon className='size-4' aria-hidden />
      ) : null}
    </span>
  </div>
)

const clampVolume = (level: number) => ({
  level: Math.min(1, Math.max(0, level)),
  muted: false,
})

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

const INTERACTIVE =
  'button, a, [role=switch], [role=tab], [role=menuitem], [role=option], [data-grip]'

// Whether a key press is the player's. Not one a menu or a control already took, nor Space or Enter on a
// focused control (they press it). On the watch page only presses on the page itself or inside the stage
// count: the arrows reorder a queue or move through a menu there, not the volume or the song
const playerOwnsKey = (event: KeyboardEvent) => {
  if (
    event.defaultPrevented ||
    isEditable(event.target) ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  ) {
    return false
  }
  const target = event.target instanceof Element ? event.target : null
  if (target === null || target === document.body) {
    return true
  }
  if (
    (event.key === ' ' || event.key === 'Enter') &&
    target.closest(INTERACTIVE) !== null
  ) {
    return false
  }
  if (document.documentElement.dataset.watch !== undefined) {
    return target.closest('[data-player-stage]') !== null
  }
  return target.closest('[role=menu], [role=dialog], [data-grip]') === null
}

const StageCover = ({
  videoId,
  phase,
}: {
  videoId: string
  phase: StagePhase
}) => {
  const [thumb, setThumb] = useState('maxresdefault')
  return (
    <div className='pointer-events-none absolute inset-0 z-10 grid place-items-center overflow-hidden bg-black'>
      <img
        src={`https://i.ytimg.com/vi/${videoId}/${thumb}.jpg`}
        alt=''
        onError={() => {
          setThumb('hqdefault')
        }}
        className={cn(
          'absolute inset-0 size-full object-cover transition-opacity duration-300',
          phase.kind === 'ended' && 'opacity-60'
        )}
      />
      <div className='relative text-white drop-shadow-stage'>
        {(phase.kind === 'loading' || phase.kind === 'starting') && (
          <LoaderCircleIcon className='size-14 motion-safe:animate-spin' />
        )}
        {phase.kind === 'ready' && (
          <PlayIcon className='size-20 fill-current opacity-90' />
        )}
        {phase.kind === 'ended' && <RotateCcwIcon className='size-16' />}
      </div>
    </div>
  )
}

// The video never got going, even on a player built again (use-you-tube-player.ts › STALL_MS): the spinner gives way
// to this, centred on the video and above the stage's own input layer
const StallRetry = ({
  phase,
  onRetry,
}: {
  phase: StagePhase
  onRetry: () => void
}) =>
  phase.kind === 'stalled' ? (
    <button
      type='button'
      data-bench='stall-retry'
      onClick={() => {
        onRetry()
      }}
      className='absolute top-(--video-cy) left-1/2 z-40 flex -translate-1/2 items-center gap-2.5 rounded-full bg-black/60 px-5 py-2.5 text-base font-medium whitespace-nowrap text-white shadow-lg backdrop-blur-md transition duration-300 hover:bg-black/80 enabled:active:scale-[0.96]'>
      <RotateCwIcon className='size-5' aria-hidden='true' />
      Retry
    </button>
  ) : null

// The stage while the page still checks what the video is (player-page.tsx): the cover the stage itself opens with,
// in the video's 16:9 box, so the stage taking over changes nothing on screen
export const StagePlaceholder = ({ videoId }: { videoId: string }) => (
  <div className='grid size-full place-items-center' aria-busy>
    <div className='relative aspect-video h-full max-w-full'>
      <StageCover videoId={videoId} phase={{ kind: 'loading' }} />
    </div>
  </div>
)

export interface StageLayout {
  // Controls stay hidden while dragging, so the drop position is the real one
  onDragChange: (dragging: boolean) => void
  // A finger's tap on the lyrics, passed on to the stage: pressStage as it lands, tapStage when it lifts without a
  // drag. A double tap there seeks as on the video; a single tap opens Lyrics Style rather than the controls
  // `across`: how far across the stage it landed, 0 to 1
  pressStage: (pointerType: string, across: number) => void
  tapStage: () => void
}

interface PlayerStageProps {
  videoId: string
  quirks: YouTubeQuirks
  renderLyrics?: (player: StagePlayer, layout: StageLayout) => ReactNode
  // Start playing once this turns true (e.g. when the lyrics have loaded)
  autoplay?: boolean
  onEvent?: (message: string) => void
  className?: string
  // Theater on the watch page: the control bar's toggle and the T key, where the page offers it
  theater?: boolean
  onToggleTheater?: () => void
  // The song played to its end
  onEnded?: () => void
  // The song before this one, and the one after; undefined where there is none
  onPrevious?: () => void
  onNext?: () => void
}

// Previous restarts a song past its first seconds, as every player does; only near its start does it go back a
// song (or, with none to go back to, restart it)
const RESTART_AFTER_SEC = 3

export const PlayerStage = ({
  videoId,
  quirks,
  renderLyrics,
  autoplay = false,
  onEvent,
  className,
  theater = false,
  onToggleTheater,
  onEnded,
  onPrevious,
  onNext,
}: PlayerStageProps) => {
  const [storedVolume, setStoredVolume] = useAtom(playerVolumeAtom)
  // Browsers block unmuted autoplay until the viewer has interacted with the
  // site; the muted retry is temporary and never written to storedVolume
  const [autoplayMuted, setAutoplayMuted] = useState(false)
  const volume = autoplayMuted ? { ...storedVolume, muted: true } : storedVolume
  const setVolume = (next: PlayerVolume) => {
    setAutoplayMuted(false)
    setStoredVolume(next)
  }
  const repeat = useRepeat(videoId)
  const { fullscreen, immersive, setImmersive, shown, toggleFullscreen } =
    useFullscreen()
  const player = useYouTubePlayer({
    onBlocked: () => {
      setAutoplayMuted(true)
    },
    onEvent,
    quirks,
    repeat,
    videoId,
    volume,
  })
  const { phase, stageRef, boxRef } = player

  const aspect = useVideoAspect(videoId)
  const { fit, toggleFit } = useVideoFit()

  const autoplayedRef = useRef(false)
  const { play, unlockSound } = player
  const isReady = phase.kind === 'ready'
  useEffect(() => {
    if (!(autoplay && isReady) || autoplayedRef.current) {
      return
    }
    autoplayedRef.current = true
    play()
  }, [autoplay, isReady, play])

  // While the song is muted only because the browser refused sound, the next tap or key anywhere turns it
  // on: that press is the permission the browser waits for, and it lasts the visit (see youtube-engine). A listener
  // who muted the player keeps it muted: the press only ends the refusal
  const savedMute = storedVolume.muted
  useEffect(
    () =>
      autoplayMuted
        ? onNextPress(() => {
            if (!savedMute) {
              unlockSound()
            }
            setAutoplayMuted(false)
          })
        : undefined,
    [autoplayMuted, savedMute, unlockSound]
  )

  const mouse = useMediaQuery('(pointer: fine)')
  const { dismissed, idle, outside, sleep, wake } = useIdle(
    mouse ? MOUSE_IDLE_MS : IDLE_MS,
    stageRef
  )
  // A song that starts playing shows its controls for the idle time, as on YouTube: the time it took to load
  // doesn't count. Not to a mouse that has left the player
  const lastPhase = useRef(phase.kind)
  // Before paint, so the controls never blink off as playback starts
  useLayoutEffect(() => {
    if (
      phase.kind === 'playing' &&
      lastPhase.current === 'starting' &&
      !outside
    ) {
      wake()
    }
    lastPhase.current = phase.kind
  }, [phase.kind, wake, outside])
  const chromeHeld = useAtomValue(playerChromeHeldAtom)
  // Released, the UI stays the idle time from then, as after any input; not for a mouse away from the player
  const wasHeld = useRef(chromeHeld)
  useEffect(() => {
    if (wasHeld.current && !chromeHeld && !outside) {
      wake()
    }
    wasHeld.current = chromeHeld
  }, [chromeHeld, wake, outside])
  const [dragging, setDragging] = useState(false)
  const [locked, setLocked] = useState(false)
  useWakeLock(phase.kind === 'playing' || phase.kind === 'buffering')
  useThemeColor(stageRef)

  // YouTube's own error screens (unavailable, sign-in, age gate) need its UI
  const handsOff = phase.kind === 'error'
  const showCover = !handsOff && coversPhase(phase)
  // Paused, the controls stay while the mouse is over the player, and go with it
  // YouTube's centre button is hidden under the cover, and its error screens are left alone
  const youTubeCenterShowing =
    useYouTubeCenterShowing(phase) && !showCover && !handsOff
  const controlsVisible = showsControls({
    dismissed,
    dragging,
    held: chromeHeld,
    idle,
    locked,
    mouse,
    outside,
    playing: phase.kind === 'playing',
    youTubeCenterShowing,
  })
  const blockInput = quirks.blockIframeInput && !handsOff
  const setChromeOpen = useSetAtom(playerChromeOpenAtom)
  useEffect(() => {
    setChromeOpen(controlsVisible)
  }, [controlsVisible, setChromeOpen])
  useEffect(
    () => () => {
      setChromeOpen(true)
    },
    [setChromeOpen]
  )
  const seekBy = (seconds: number) => {
    player.seek(player.getTime() + seconds)
  }
  const previous = () => {
    if (onPrevious === undefined || player.getTime() > RESTART_AFTER_SEC) {
      player.seek(0)
    } else {
      onPrevious()
    }
  }
  // Every press that plays or pauses (the video, the keys, the bar's button) flashes what it did, as YouTube's
  // player does: the icon fades in growing, then out (play-flash.tsx)
  const { flash: playFlash, togglePlay } = usePlayFlash(
    phase,
    player.togglePlay
  )
  const flashingPlayer = useMemo(
    () => ({ ...player, togglePlay }),
    [player, togglePlay]
  )
  const [stylePanel, setStylePanel] = useAtom(lyricsStylePanelAtom)
  const taps = useStageTaps({
    controlsVisible,
    hideControls: sleep,
    // The lyrics in view as they change: the controls go while Lyrics Style opens
    openLyricsStyle: () => {
      sleep()
      setStylePanel('pinned')
    },
    revealControls: wake,
    seekBy,
    showCover,
    toggleFullscreen,
    togglePlay,
  })
  const layout: StageLayout = {
    onDragChange: (next) => {
      setDragging(next)
      // After a drop, keep the controls away until the pointer moves again
      if (!next) {
        sleep()
      }
    },
    pressStage: (pointerType, across) => {
      taps.press(pointerType, across, 'lyrics')
    },
    tapStage: taps.forward,
  }

  usePublishStage(player, fullscreen, immersive, onEnded)

  // What only a key reaches from here: the speed (the bar's Playback Speed menu) and the lyrics over the video (the
  // rail's Lyrics toggle)
  const [rate, setRate] = useAtom(playbackRateAtom)
  const setSpeed = (next: number) => {
    setRate(next)
    setEngineRate(next)
  }
  const [showLyrics, setShowLyrics] = useAtom(lyricsVisibilityAtom)

  // The arrow key being held: how many jumps it has made, when the last one was, and where it aimed. A
  // held key's jumps build on that aim, since the player's own time lags a seek it has not finished
  const hold = useRef<{
    key: string
    jumps: number
    at: number
    target: number
  } | null>(null)
  const holdSeek = (event: KeyboardEvent) => {
    const held = event.repeat && hold.current?.key === event.key
    const now = performance.now()
    if (held && hold.current !== null && now - hold.current.at < HOLD_JUMP_MS) {
      return
    }
    const jumps = held && hold.current !== null ? hold.current.jumps : 0
    const from =
      held && hold.current !== null ? hold.current.target : player.getTime()
    const direction = event.key === 'ArrowLeft' ? -1 : 1
    const target = clampSeek(
      from + direction * holdStep(jumps),
      player.getDuration(),
      quirks.endGuardSec
    )
    player.seek(target)
    hold.current = { at: now, jumps: jumps + 1, key: event.key, target }
  }

  // One listener for the stage's life, calling the latest handler: a press that shows the controls renders
  // the stage while the press is still being dispatched, and a listener swapped then would miss it
  const keyDownRef = useRef<((event: KeyboardEvent) => void) | null>(null)
  useLayoutEffect(() => {
    keyDownRef.current = (event: KeyboardEvent) => {
      // Lock Screen leaves only Unlock working
      if (locked || !playerOwnsKey(event)) {
        return
      }
      const onSlider =
        event.target instanceof HTMLElement &&
        event.target.getAttribute('role') === 'slider'
      const actions: Record<PlayerAction, (() => void) | undefined> = {
        back: () => {
          seekBy(-TAP_SEEK_SEC)
        },
        faster: () => {
          setSpeed(stepSpeed(rate, 1))
        },
        forward: () => {
          seekBy(TAP_SEEK_SEC)
        },
        fullscreen: toggleFullscreen,
        lyrics: () => {
          setShowLyrics(!showLyrics)
          trackLyricsFeature('lyrics', !showLyrics)
        },
        mute: () => {
          setVolume({ ...volume, muted: !volume.muted })
        },
        next: onNext,
        playPause: togglePlay,
        previous,
        slower: () => {
          setSpeed(stepSpeed(rate, -1))
        },
        theater: onToggleTheater,
        zoom: toggleFit,
      }
      const shortcut = shortcutFor(event)
      const action = shortcut === null ? undefined : actions[shortcut]
      if (action !== undefined) {
        action()
        event.preventDefault()
        return
      }
      // The arrows with Shift belong to whatever has focus (a text selection, a list)
      if (event.shiftKey) {
        return
      }
      switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowRight': {
          if (onSlider) {
            return
          }
          holdSeek(event)
          break
        }
        case 'ArrowUp': {
          if (onSlider) {
            return
          }
          setVolume(clampVolume(volume.level + VOLUME_STEP))
          break
        }
        case 'ArrowDown': {
          if (onSlider) {
            return
          }
          setVolume(clampVolume(volume.level - VOLUME_STEP))
          break
        }
        case 'Escape': {
          if (!immersive) {
            return
          }
          setImmersive(false)
          break
        }
        default: {
          return
        }
      }
      event.preventDefault()
    }
  })
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      keyDownRef.current?.(event)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  const stageVars: CssVars = { '--video-aspect': String(aspect) }
  return (
    <div
      ref={stageRef}
      data-player-stage
      data-phase={phase.kind}
      data-fit={fit}
      style={stageVars}
      className={cn(
        // --video-cy is the video's vertical centre: the middle of the stage, in portrait too, with the lyrics
        // in the space below it. The video and the black around it are youtube-engine's layer, under the stage.
        // Clipped, not hidden: a hidden box still scrolls when a menu hands focus back to its trigger, and then the
        // lyrics stay that far up
        '[container-type:size] relative size-full overflow-clip [--video-cy:50cqh]',
        !controlsVisible && 'cursor-none',
        className
      )}>
      {/* The video's box, in the video's own shape: whole inside the stage, or filling it and cropped. The
          engine lays the video over it */}
      <div
        ref={boxRef}
        className={cn(
          'absolute top-(--video-cy) left-1/2 aspect-(--video-aspect) -translate-1/2 overflow-hidden',
          BOX_WIDTH[fit]
        )}>
        {showCover && <StageCover videoId={videoId} phase={phase} />}
      </div>

      {/* The play/pause control shows and hides with the rest of the floating UI, which stays as long as
          YouTube's own button under it. It sits outside the video box so it draws above the lyrics */}
      {!showCover && !handsOff && (
        <CenterPlayButton
          phase={phase}
          controlsVisible={controlsVisible}
          youTubeCenterShowing={youTubeCenterShowing}
          fullScreen={shown}
          onToggle={togglePlay}
          onPrevious={previous}
          onNext={onNext}
        />
      )}

      {blockInput && (
        <div
          data-testid='stage-input'
          data-press-ok='the stage: a drag down from the press minimises; its taps act on release'
          aria-hidden='true'
          className={cn(
            'absolute inset-0 z-20',
            controlsVisible && 'cursor-pointer'
          )}
          {...taps.handlers}
        />
      )}

      {taps.flash && <SeekFlashBadge flash={taps.flash} />}
      <PlayFlash flash={playFlash} />

      <StallRetry
        phase={phase}
        onRetry={() => {
          player.retry()
        }}
      />

      {autoplayMuted && (
        // In a narrow watch page's small video the controls' middle row stands where the pill does: while they
        // show, the bar's own Unmute does its job and the pill steps aside
        <button
          type='button'
          data-unmute-pill
          onClick={() => {
            setVolume({ ...storedVolume, muted: false })
          }}
          className={cn(
            'absolute top-[calc(var(--topbar-h)+0.5rem+var(--notices-h,0px)+var(--preview-banner-h,0px))] left-1/2 z-40 flex -translate-x-1/2 items-center gap-2.5 rounded-full bg-black/60 px-5 py-2.5 text-base font-medium whitespace-nowrap text-white shadow-lg backdrop-blur-md transition duration-300 hover:bg-black/80',
            controlsVisible &&
              'watch-narrow:pointer-events-none watch-narrow:opacity-0'
          )}>
          <VolumeXIcon className='size-5' aria-hidden='true' />
          Tap to Unmute
        </button>
      )}

      {renderLyrics && (
        // In portrait the lyrics get the space under a whole video, and lie over one that fills the stage; on a
        // phone on its side they keep clear of the rail's column and the notch. The floating UI at the bottom
        // draws over them and never moves them
        <div
          // Lyrics Style open: the lyrics keep full strength, so their size and colour read as they change
          data-styling={stylePanel !== 'closed'}
          className={cn(
            'pointer-events-none absolute inset-0 z-25 lyrics-behind-controls short:inset-x-controls-rail',
            LYRICS_TOP[fit]
          )}>
          {renderLyrics(player, layout)}
        </div>
      )}

      <StageControls
        player={flashingPlayer}
        visible={controlsVisible}
        repeat={repeat.mode}
        onCycleRepeat={repeat.handleCycle}
        fullscreen={shown}
        onToggleFullscreen={toggleFullscreen}
        theater={theater}
        onToggleTheater={onToggleTheater}
        zoomed={fit === 'zoom'}
        onToggleZoom={toggleFit}
        onSeekBy={seekBy}
        onPrevious={previous}
        onNext={onNext}
        volume={volume}
        onVolumeChange={setVolume}
        locked={locked}
        onLockedChange={setLocked}
      />
    </div>
  )
}

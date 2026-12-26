import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'

import { linkStartTime } from '@/lib/start-time'

import type { StagePhase, Surface } from './playback-session'
import {
  getDuration,
  getPlayback,
  getTime,
  openSong,
  pause,
  play,
  retry,
  seek,
  setQuirks,
  subscribeFrame,
  togglePlay,
} from './playback-session'
import { usePlayback, useSurface } from './use-playback'
import { placeEngine } from './youtube-engine'
import type { YouTubeQuirks } from './youtube-quirks'

interface UseYouTubePlayerOptions extends Surface {
  videoId: string
  quirks: YouTubeQuirks
}

const LOADING: StagePhase = { kind: 'loading' }

// The player page's stage on the playback session: opens its song there and lays the video over its box
export const useYouTubePlayer = ({
  videoId,
  quirks,
  onEvent,
  onOver,
}: UseYouTubePlayerOptions) => {
  const stageRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const playback = usePlayback()
  const phase = playback.videoId === videoId ? playback.phase : LOADING

  useSurface({ onEvent, onOver })
  useLayoutEffect(() => {
    setQuirks(quirks)
  }, [quirks])
  useLayoutEffect(() => {
    // A link with `?t=` starts the song there, as YouTube's do
    openSong(videoId, linkStartTime() ?? 0)
  }, [videoId])

  // The video lies over this stage's box. YouTube's own error screens (unavailable, sign-in, age gate)
  // need its UI, so they take input
  const blockInput = quirks.blockIframeInput && phase.kind !== 'error'
  const { cropPx } = quirks
  useLayoutEffect(() => {
    const stage = stageRef.current
    const box = boxRef.current
    return stage && box
      ? placeEngine(stage, box, { blockInput, cropPx })
      : undefined
  }, [blockInput, cropPx])

  // A phone suspends the page, and the embed with it, once the app leaves the screen: the song pauses
  // there and waits, at the same time, on the same player
  useEffect(() => {
    const handleVisibility = () => {
      if (
        document.visibilityState === 'hidden' &&
        matchMedia('(pointer: coarse)').matches
      ) {
        pause()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  // The lyrics ask before this stage's song is the session's: its clock is the song before's until then
  const getSongTime = useCallback(
    () => (getPlayback().videoId === videoId ? getTime() : 0),
    [videoId]
  )
  return {
    boxRef,
    getDuration,
    getTime: getSongTime,
    pause,
    phase,
    play,
    repeat: playback.repeat,
    retry,
    seek,
    stageRef,
    subscribeFrame,
    togglePlay,
  }
}

export type StagePlayer = ReturnType<typeof useYouTubePlayer>

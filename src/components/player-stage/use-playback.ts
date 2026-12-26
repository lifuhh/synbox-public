import { useAtom } from 'jotai'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react'

import { playerVolumeAtom } from '@/context/atoms'

import type { Playback, PlayerVolume, Surface } from './playback-session'
import {
  attachSurface,
  getPlayback,
  setVolume,
  subscribePlayback,
  syncVolume,
} from './playback-session'

export const usePlayback = (): Playback =>
  useSyncExternalStore(subscribePlayback, getPlayback)

// Shows the song (playback-session.ts › attachSurface) while mounted.
export const useSurface = (surface: Surface) => {
  const latest = useRef(surface)
  useLayoutEffect(() => {
    latest.current = surface
  })
  useLayoutEffect(() => attachSurface(latest), [])
}

// The volume as the song has it, muted while the browser refuses it sound, and the listener's change of it. A refusal
// is the song's, never saved
export const usePlayerVolume = () => {
  const [saved, setSaved] = useAtom(playerVolumeAtom)
  const { refused } = usePlayback()
  useLayoutEffect(() => {
    syncVolume(saved)
  }, [saved])
  // Inside a press: ends the refusal, the volume as it was
  const allowSound = useCallback(() => {
    setVolume(saved)
  }, [saved])
  return {
    allowSound,
    refused,
    saved,
    setVolume: (next: PlayerVolume) => {
      setVolume(next)
      setSaved(next)
    },
    volume: refused ? { ...saved, muted: true } : saved,
  }
}

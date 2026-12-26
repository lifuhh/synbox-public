import { useAtomValue, useSetAtom } from 'jotai'
import { useEffect, useLayoutEffect, useState } from 'react'

import { playerSurfaceAtom, stageFullscreenAtom } from '@/context/atoms'

import {
  PHONE_QUERY,
  UPRIGHT_SETTLE_MS,
  useLandscapeHeld,
} from './use-landscape-lock'
import { PHONE_ON_ITS_SIDE, useMediaQuery } from './use-media-query'

// A phone on its side, as the stage follows it: at once when it turns on its side, but only once the screen has
// stayed upright (UPRIGHT_SETTLE_MS) when it turns back, so a phone set down on a dock doesn't swap the page twice
const useSettledShort = (short: boolean) => {
  const [settled, setSettled] = useState(short)
  if (short && !settled) {
    setSettled(true)
  }
  useEffect(() => {
    const settle = () => {
      const timer = setTimeout(() => {
        setSettled(false)
      }, UPRIGHT_SETTLE_MS)
      return () => {
        clearTimeout(timer)
      }
    }
    return short ? undefined : settle()
  }, [short])
  return settled
}

// The stage alone fills the screen in fullscreen (or iPhone's stand-in), on a phone on its side, and while Lock
// Landscape or a phone's Full Screen holds it on its side; otherwise the page is the watch page around it. A
// phone is in fullscreen only through that hold, so the watch page is back the moment the hold ends, not when
// the browser has finished leaving fullscreen. `hasStage`: the page has a stage, or its placeholder while what the
// video is isn't known yet; a video that doesn't play has none, and its page is an ordinary one.
// The page's placeholder (route-skeletons.tsx) and the page itself both take it from here, before paint, so the page
// taking over changes neither the layout nor the top bar
export const usePlayerSurface = (hasStage: boolean) => {
  const fullscreen = useAtomValue(stageFullscreenAtom)
  const phone = useMediaQuery(PHONE_QUERY)
  const onItsSide = useSettledShort(useMediaQuery(PHONE_ON_ITS_SIDE))
  const held = useLandscapeHeld()
  const surface =
    hasStage && ((fullscreen && !phone) || onItsSide || held)
      ? 'stage'
      : 'watch'
  const setSurface = useSetAtom(playerSurfaceAtom)
  useLayoutEffect(() => {
    setSurface(surface)
  }, [surface, setSurface])
  useLayoutEffect(
    () => () => {
      setSurface(null)
    },
    [setSurface]
  )
  return surface
}

// html[data-watch], what globals.css lays the watch page out by (the installed app's upright player has no top bar).
// Before paint, and given back when the page or its placeholder goes, whatever comes after it
export const useWatchMark = (watch: boolean) => {
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-watch', watch)
    return () => {
      delete document.documentElement.dataset.watch
    }
  }, [watch])
}

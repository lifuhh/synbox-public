import { useLayoutEffect, useState } from 'react'

import { cjkFonts, fontsAreIn } from '@/lib/cjk-fonts'

// The most a song's lyrics wait for their fonts. Then they show in the device's own, as other text does
const FONTS_WAIT_MS = 3000

// True once the fonts of the song's lyrics are in, so a line never wraps anew, and moves, just after it shows. Laying
// the lyrics out (unseen) is what starts their fonts, so the wait begins once they are (`laid`). It ends as the song
// begins, and stays over for that song
export const useFontsIn = (videoId: string, laid: boolean, begun: boolean) => {
  const [inFor, setInFor] = useState<string | null>(null)
  const fontsIn = inFor === videoId
  useLayoutEffect(() => {
    if (!laid || fontsIn) {
      return
    }
    let stopped = false
    const show = () => {
      if (!stopped) {
        setInFor(videoId)
      }
    }
    if (begun || fontsAreIn()) {
      show()
      return
    }
    const wait = async () => {
      await cjkFonts()
      // The stylesheet's fonts start with the next layout: this one
      document.body.getBoundingClientRect()
      await document.fonts.ready
      show()
    }
    void wait()
    const limit = setTimeout(show, FONTS_WAIT_MS)
    // oxlint-disable-next-line consistent-return -- the wait's cleanup; nothing to clean up without one
    return () => {
      stopped = true
      clearTimeout(limit)
    }
  }, [videoId, laid, begun, fontsIn])
  return fontsIn
}

import { useState } from 'react'
import type { ReactNode } from 'react'
import { useLocation } from 'react-router'

import { PageShown } from '@/lib/page-shown'

// The installed app's Home, kept once opened, as a phone's own tabs are: another page takes its place and coming back
// shows it as it was, scroll place included. The website builds Home with its route (app.tsx)
export const KeptHome = ({ children }: { children: ReactNode }) => {
  const home = useLocation().pathname === '/'
  const [opened, setOpened] = useState(home)
  if (home && !opened) {
    setOpened(true)
  }
  const [left, setLeft] = useState(false)
  if (opened && !home && !left) {
    setLeft(true)
  }
  return opened || home ? (
    <div
      data-kept-hidden={home ? undefined : ''}
      // Its lists have faded in once: shown again, their animations would start over (globals.css › appear)
      data-kept-left={left ? '' : undefined}
      // No scroll anchoring in it: when its layout comes back, WebKit anchors Home hundreds of pixels off, then a pixel
      // off once put back. A Safari without scroll anchoring ignores this
      className={`*:[overflow-anchor:none] ${home ? 'contents' : 'hidden'}`}>
      <PageShown value={home}>{children}</PageShown>
    </div>
  ) : null
}

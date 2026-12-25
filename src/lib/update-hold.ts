// What a page load would cut off. A new version of the app is swapped in by loading the page (pwa.ts), so whatever
// can't go on across a load adds itself here, once, where it lives, and pwa.ts asks before it loads
export interface UpdateHold {
  // Whether a load now would cut it off. `to`: the page being opened; null when the viewer asked for the page
  // showing to load again
  holds: (to: URL | null) => boolean
  // The page is about to load: keep what the next one goes on from
  leaving?: () => void
}

const list: UpdateHold[] = []

export const holdUpdate = (hold: UpdateHold) => {
  list.push(hold)
}

export const updateHeld = (to: URL | null) =>
  list.some((hold) => hold.holds(to))

export const leavePage = () => {
  for (const hold of list) {
    hold.leaving?.()
  }
}

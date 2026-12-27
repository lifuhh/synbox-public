// How one page change moves (app-router.tsx runs it, globals.css › html[data-nav] draws it):
// - `cut`: in the installed app, tab to tab, whichever page each is on: the new page is there whole in the next frame, as
//   a phone's own tabs change. A fade in would start from an empty screen
// - `swap`: in the installed app, the player to and from any page: the new page is there at once and fades in, live,
//   over 150ms. Neither is a view transition: one freezes the screen while it pictures the page, and takes every tap
//   until it is over
// - `fade`: a 150ms cross-fade. Any page change with a mouse, and in a browser anything to or from the player, whose
//   video is laid over the page by script and can't ride a sliding snapshot
// - `push` / `pop`: on a touch screen, a page deeper in slides in from the right over the one it came from, and
//   slides back off on the way out, as a phone's own apps do
// - `none`: nothing to animate, or something else already did
export type NavKind = 'none' | 'cut' | 'swap' | 'fade' | 'push' | 'pop'

const PLAYER = /^\/v\/[^/]+\/?$/u

// How deep a page sits under the tabs: the tab pages 0, pages opened from them 1, pages opened from those 2
const DEPTHS: [RegExp, number][] = [
  [/^\/(?:search|library|you)?\/?$/u, 0],
  [/^\/playlists\/[^/]+/u, 2],
  [/^\/v\/[^/]+\/versions/u, 2],
]
export const depthOf = (pathname: string) =>
  DEPTHS.find(([pattern]) => pattern.test(pathname))?.[1] ?? 1

export const isTabRoot = (pathname: string) => depthOf(pathname) === 0

export const navKind = ({
  from,
  to,
  replace,
  osAnimated,
  touch,
  installed,
  tabChange,
  reducedMotion,
}: {
  from: string
  to: string
  // The address was tidied in place (a redirect), not a page the viewer asked for
  replace: boolean
  // The browser drew the change itself: a swipe back on iOS, Android's predictive back, a trackpad swipe
  osAnimated: boolean
  touch: boolean
  // The installed app on a phone, whose tabs sit in the bar at its foot
  installed: boolean
  // The two pages belong to different tabs (page-tab.ts), so a page can be open in both
  tabChange: boolean
  reducedMotion: boolean
}): NavKind => {
  if ((from === to && !tabChange) || replace || osAnimated) {
    return 'none'
  }
  const fromPlayer = PLAYER.test(from)
  const toPlayer = PLAYER.test(to)
  // Song to song: the one player stays and swaps its song
  if (fromPlayer && toPlayer) {
    return 'none'
  }
  if (installed && (fromPlayer || toPlayer)) {
    return 'swap'
  }
  if (installed && tabChange) {
    return 'cut'
  }
  if (fromPlayer || toPlayer || !touch || reducedMotion) {
    return 'fade'
  }
  const change = depthOf(to) - depthOf(from)
  if (change === 0) {
    return 'fade'
  }
  return change > 0 ? 'push' : 'pop'
}

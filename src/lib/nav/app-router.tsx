import { startTransition, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import {
  UNSAFE_createBrowserHistory as createBrowserHistory,
  NavigationType,
  Router,
} from 'react-router'
import type { Location } from 'react-router'

import { pageScroller } from '@/lib/page-scroller'
import { isInstalledPhone, openOnNewVersion } from '@/lib/pwa'
import { reducedMotion } from '@/lib/reduced-motion'
import { startTransitionOf } from '@/lib/view-transition'

import { addressForLoad, openedByTab, rememberTab, tabOf } from './page-tab'
import { rememberScroll, restoreScroll, tabPlace } from './scroll-memory'
import { isTabRoot, navKind } from './transition-kind'
import type { NavKind } from './transition-kind'

interface Shown {
  action: NavigationType
  location: Location
}

// Whether the browser already animated the Back or Forward under way (a swipe from the screen's edge on iOS,
// Android's predictive back, a trackpad swipe). Read on the event before the router hears it: animating again
// would play the page change twice
// A browser that doesn't say (`hasUAVisualTransition` missing: null here) is taken to have drawn every Back on
// a touch screen that the app didn't ask for itself (appAskedAt): there that is the edge swipe
let osAnimated: boolean | null = false
window.addEventListener(
  'popstate',
  (event) => {
    const told: unknown = event.hasUAVisualTransition
    osAnimated = typeof told === 'boolean' ? told : null
  },
  { capture: true }
)
// When the app last moved through the history itself (a Back button of its own, navigate(-1))
const APP_ASK_WINDOW_MS = 1000
let appAskedAt = Number.NEGATIVE_INFINITY

// A page change that draws its own way there (the mini bar growing into the player, the player dragged down
// into it) asks for the next one to go unanimated here
const SKIP_WINDOW_MS = 1000
let skipUntil = 0
export const skipNextNavTransition = () => {
  skipUntil = performance.now() + SKIP_WINDOW_MS
}

// Another view transition (Lock Landscape's turn, Theater Mode) is drawing: a second one would cut it short
const otherTransitionRuns = () => {
  const { transition, theaterMove } = document.documentElement.dataset
  return transition !== undefined || theaterMove !== undefined
}

const kindOf = (from: Shown, to: Shown): NavKind => {
  const skipped = performance.now() < skipUntil
  skipUntil = 0
  const touch = matchMedia('(pointer: coarse)').matches
  const appAsked = performance.now() - appAskedAt < APP_ASK_WINDOW_MS
  const drawn =
    to.action === NavigationType.Pop && (osAnimated ?? (touch && !appAsked))
  osAnimated = false
  appAskedAt = Number.NEGATIVE_INFINITY
  if (skipped || otherTransitionRuns()) {
    return 'none'
  }
  const kind = navKind({
    from: from.location.pathname,
    installed: isInstalledPhone(),
    osAnimated: drawn,
    reducedMotion: reducedMotion(),
    replace: to.action === NavigationType.Replace,
    tabChange: tabOf(from.location) !== tabOf(to.location),
    to: to.location.pathname,
    touch,
  })
  return kind === 'cut' ||
    kind === 'swap' ||
    typeof document.startViewTransition === 'function'
    ? kind
    : 'none'
}

// React Router's BrowserRouter, with one addition: every page change passes through here, which decides how it
// moves (transition-kind.ts), runs it as a view transition (globals.css › html[data-nav]) and keeps each page's
// scroll place (scroll-memory.ts). Links and navigate() stay as they are
const history = createBrowserHistory({ v5Compat: true })
const go = history.go.bind(history)
history.go = (delta) => {
  appAskedAt = performance.now()
  go(delta)
}
const push = history.push.bind(history)
history.push = (to, state) => {
  if (!openOnNewVersion(addressForLoad(history.createHref(to), state))) {
    push(to, state)
  }
}

// Runs `commit` (the new page's render) inside a view transition of that kind. The attribute goes when it is
// done or failed, unless a later page change already took over
let running: ViewTransition | null = null
const moveTo = (
  kind: Exclude<NavKind, 'none' | 'cut' | 'swap'>,
  commit: () => void
) => {
  const root = document.documentElement
  root.dataset.nav = kind
  const transition = startTransitionOf(() => {
    flushSync(commit)
  })
  running = transition
  const settle = async () => {
    try {
      await transition.finished
    } finally {
      if (running === transition) {
        running = null
        delete root.dataset.nav
      }
    }
  }
  void settle()
}

// The player to and from a page in the installed app: the new page at once, under a page-coloured veil that fades off it
// (root-layout.tsx). One layer's opacity, so nothing of the page is drawn again for it, and taps go through
const SWAP_MS = 150
let veil: Animation | undefined
const swapTo = (commit: () => void) => {
  // A page still sliding is done with: its pictures would lie over this one
  running?.skipTransition()
  // Set before the page renders, which may ask for its end; its time starts with the next frame drawn
  veil = document
    .querySelector('[data-page-veil]')
    ?.animate({ opacity: [1, 0] }, { duration: SWAP_MS, easing: 'ease-out' })
  flushSync(commit)
}

// Tab to tab there: the new page, whole, in the next frame
const cutTo = (commit: () => void) => {
  // What an earlier change still draws over the page is done with
  running?.skipTransition()
  veil?.finish()
  flushSync(commit)
}

// Settles once the veil is off the page last opened that way. Not part of navSettled: the bars wait on that one, and
// here they come back at once
export const swapSettled = (): Promise<Animation> | undefined => veil?.finished

// Resolves once the page change being drawn is over; null when none is. Its snapshots are pictures laid over the
// live page, so anything that starts moving under them is seen twice, then jumps to the live one as they go
export const navSettled = (): Promise<void> | null => {
  const transition = running
  if (transition === null) {
    return null
  }
  const over = async () => {
    try {
      await transition.finished
    } catch {
      // The new page failed to render: the change is over all the same
    }
  }
  return over()
}

// One page of one tab, whatever its query: Privacy can be open in Home and in You, each at its own place
const samePage = (a: Location, b: Location) =>
  a.pathname === b.pathname && tabOf(a) === tabOf(b)

const AppRouter = ({ children }: { children: ReactNode }) => {
  const [shown, setShown] = useState<Shown>({
    action: history.action,
    location: history.location,
  })
  // The page last asked for, which a slow render may not show yet
  const asked = useRef(shown)

  useLayoutEffect(
    () =>
      history.listen(({ action, location }) => {
        const from = asked.current
        const to = { action, location }
        asked.current = to
        rememberTab(from.location, location, action)
        if (!samePage(from.location, location)) {
          rememberScroll(
            from.location.key,
            tabPlace(tabOf(from.location), from.location)
          )
        }
        const kind = kindOf(from, to)
        if (kind === 'none') {
          startTransition(() => {
            setShown(to)
          })
          return
        }
        // The page last asked for, not always `to`: a slide cut short by a tab still renders, after the tab's page
        const commit = () => {
          setShown(asked.current)
        }
        if (kind === 'cut') {
          cutTo(commit)
        } else if (kind === 'swap') {
          swapTo(commit)
        } else {
          moveTo(kind, commit)
        }
      }),
    []
  )

  // Back and Forward return to where the page was left; in the installed app a tab does too, as a phone's own
  // tabs keep their place. In a layout effect, so a transition's snapshot of the new page is taken there
  const previous = useRef(shown)
  useLayoutEffect(() => {
    const from = previous.current
    previous.current = shown
    const { location } = shown
    const { pathname, key } = location
    if (from === shown || samePage(from.location, location)) {
      return
    }
    if (from.location.pathname === pathname) {
      // Open in both tabs: the same box shows it, still at the other tab's place
      pageScroller()?.scrollTo({ behavior: 'instant', top: 0 })
    }
    if (shown.action === NavigationType.Pop) {
      restoreScroll(key)
    } else if (
      shown.action === NavigationType.Push &&
      isInstalledPhone() &&
      (isTabRoot(pathname) || openedByTab(location.state) !== undefined)
    ) {
      restoreScroll(tabPlace(tabOf(location), location))
    }
  }, [shown])

  return (
    <Router
      location={shown.location}
      navigationType={shown.action}
      navigator={history}>
      {children}
    </Router>
  )
}

export default AppRouter

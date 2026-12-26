import { useSyncExternalStore } from 'react'
import { registerSW } from 'virtual:pwa-register'

import { firstScreenIn } from '@/lib/first-screen'
import { holdUpdate, leavePage, updateHeld } from '@/lib/update-hold'

import { trackLater } from './usage-later'

// Chromium's install prompt event; not in the DOM typings
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const isInstallPrompt = (event: Event): event is BeforeInstallPromptEvent =>
  'prompt' in event && typeof event.prompt === 'function'

const standaloneQuery = window.matchMedia('(display-mode: standalone)')

export const isStandalone = () =>
  standaloneQuery.matches ||
  // iOS before display-mode support
  ('standalone' in navigator && navigator.standalone === true)

// The app opened from a phone's Home Screen gets its own navigation (tab bar, no website pitch): one flag on
// <html> that the installed: CSS variant and the tab bar both read. In development a localStorage switch
// (synboxInstalledPreview = 1) turns it on in a browser tab, since no browser emulates display-mode
export const isInstalledPhone = () =>
  (isStandalone() && window.matchMedia('(pointer: coarse)').matches) ||
  (import.meta.env.DEV &&
    localStorage.getItem('synboxInstalledPreview') === '1')
document.documentElement.toggleAttribute('data-installed', isInstalledPhone())

// How this browser can install the app: its own prompt (Chromium), already installed, or by steps in its own menus
// (or by opening another browser) shown in a guide (install-guide.ts)
export type InstallMethod =
  | { kind: 'prompt'; prompt: () => Promise<void> }
  | { kind: 'guide' }
  | { kind: 'installed' }

let deferredPrompt: BeforeInstallPromptEvent | null = null
const listeners = new Set<() => void>()
// Read once per change, so useSyncExternalStore sees a stable snapshot between them
let installMethod: InstallMethod = { kind: 'guide' }

const publish = (next: InstallMethod) => {
  installMethod = next
  for (const listener of listeners) {
    listener()
  }
}

const readInstallMethod = (): InstallMethod => {
  if (isStandalone()) {
    return { kind: 'installed' }
  }
  const event = deferredPrompt
  if (event) {
    const prompt = async () => {
      // A prompt can be shown once; Chromium fires a fresh event if it is dismissed
      deferredPrompt = null
      publish(readInstallMethod())
      trackLater({ name: 'install_prompt', props: { method: 'prompt' } })
      await event.prompt()
    }
    return { kind: 'prompt', prompt }
  }
  return { kind: 'guide' }
}
installMethod = readInstallMethod()

const refresh = () => {
  publish(readInstallMethod())
}

// Chromium fires this early, often before React mounts, so it is caught at module load
window.addEventListener('beforeinstallprompt', (event) => {
  if (isInstallPrompt(event)) {
    event.preventDefault()
    deferredPrompt = event
    refresh()
  }
})
window.addEventListener('appinstalled', () => {
  deferredPrompt = null
  refresh()
  trackLater({ name: 'installed' })
})
standaloneQuery.addEventListener('change', refresh)

const subscribeInstall = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useInstallMethod = () =>
  useSyncExternalStore(subscribeInstall, () => installMethod)

const subscribeOnline = (listener: () => void) => {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

export const useOnline = () =>
  useSyncExternalStore(subscribeOnline, () => navigator.onLine)

// Updates swap in without asking (below), so the first load on a new version says so once, whichever way it
// arrived: a page change, a reopen or a reload (AppNotices shows it). The build last seen is kept per browser; a
// first visit and a development build say nothing
const LAST_BUILD_KEY = 'synboxLastBuild'
let previousBuild: string | null = null
const isNewBuild = () => {
  try {
    const previous = localStorage.getItem(LAST_BUILD_KEY)
    previousBuild = previous
    localStorage.setItem(LAST_BUILD_KEY, __BUILD_ID__)
    return (
      previous !== null && previous !== __BUILD_ID__ && __BUILD_ID__ !== 'local'
    )
  } catch {
    // Storage blocked (a private window): no note
    return false
  }
}
export const appJustUpdated = isNewBuild()
// This browser ran Synbox before this page load (any version): What's New tells it what changed
// (lib/whats-new › whatsNewUnread); someone new isn't told
export const returningVisitor = previousBuild !== null

// Whether a later deploy replaced this page's build: its own entry script, deleted with the rest of the build, is
// asked for again past every cache. False when the answer never comes (offline, or the page is on its way out)
const buildGone = async () => {
  const entry = document.querySelector<HTMLScriptElement>(
    'script[type="module"][src]'
  )
  if (entry === null) {
    return false
  }
  try {
    const answer = await fetch(entry.src, { cache: 'no-store', method: 'HEAD' })
    return answer.status === 404
  } catch {
    return false
  }
}

// A page from one deploy asks for a part it hasn't loaded yet (a route opened for the first time) after a later
// deploy deleted it. Loading the page again gets the current deploy. Once a minute at most, so a part that is
// really missing shows its error instead of reloading forever.
// A part fails to load the same way when the page leaves while it is still coming in (Sign In on its way to
// Google, a link out, Back): the browser cancels it, and WebKit says so before any sign that the page is leaving.
// A reload then would cancel the way out, so the page reloads only once its build is known to be gone
const CHUNK_RELOAD_KEY = 'synboxChunkReload'
const CHUNK_RELOAD_MS = 60 * 1000
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0)
    if (Date.now() - last < CHUNK_RELOAD_MS) {
      return
    }
  } catch {
    return
  }
  event.preventDefault()
  void (async () => {
    if (await buildGone()) {
      sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
      leavePage()
      window.location.reload()
    }
  })()
})

// Earlier workers kept pages in this cache; nothing reads it any more
if ('caches' in window) {
  void caches.delete('pages')
}

// A new deploy is downloaded in the background and waits. It is swapped in only by the next in-app page
// change, which then loads the new page from the server as one ordinary page load. Never by reloading a page
// that is already showing on its own: that redraws it in front of the viewer and can cut off what they just did
// (a play press, a click). A tab that stays on one page keeps its version until it changes page, is reopened, or
// the viewer taps Home or the top bar at the top (applyWaitingUpdate, reloadPage). None of these cuts off a song or
// a generation (update-hold.ts): with music always on, the version goes in at the first page change after a pause,
// or when the app is next opened
const UPDATE_CHECK_MS = 60 * 60 * 1000
// The new version normally activates in well under a second; past this the page loads anyway
const ACTIVATE_TIMEOUT_MS = 3000

let updateReady = false
// The page to load once the new version is active, while it is being activated; the last one asked for wins
let leavingTo: string | null = null

// Activates the waiting version, then loads `href` on it. The plugin reloads on a controller change instead,
// which never comes for a page the old worker did not control (a hard reload while another tab is open)
const loadOnNewVersion = async (href: string) => {
  const under = leavingTo !== null
  leavingTo = href
  if (under) {
    return
  }
  let loaded = false
  const load = () => {
    if (!loaded) {
      loaded = true
      const to = leavingTo ?? href
      // This page stays up until the load lands, and for good if it never does. The next page change is asked about
      // afresh: it loads its own address instead, or opens in the app if something here can't be cut off by now
      leavingTo = null
      leavePage()
      window.location.assign(to)
    }
  }
  setTimeout(load, ACTIVATE_TIMEOUT_MS)
  // Asked here: a version already waiting at load reports itself before onRegisteredSW runs
  const registration = await navigator.serviceWorker.getRegistration()
  const waiting = registration?.waiting
  if (!waiting) {
    // Another tab activated it already
    load()
    return
  }
  waiting.addEventListener('statechange', () => {
    if (waiting.state === 'activated' || waiting.state === 'redundant') {
      load()
    }
  })
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage takes no origin
  waiting.postMessage({ type: 'SKIP_WAITING' })
}

// Someone moving around the lyrics pages is reading, maybe with no connection: a reload there would cut into
// that. The new version waits until they leave them, and until the phone is online
const LYRICS_PATH = /^\/(?:lyrics|library)(?:\/|$)/u
holdUpdate({
  holds: (to) =>
    to !== null &&
    (LYRICS_PATH.test(window.location.pathname) ||
      LYRICS_PATH.test(to.pathname)),
})

// Asked by the router before it opens another page (app-router.tsx). With a version waiting and nothing a load
// would cut off (update-hold.ts), that page change becomes a full load of the same address on the new version
// instead: true, and the router stays where it is. Replacements (tidying the current address) and the back button
// stay in-app
export const openOnNewVersion = (href: string) => {
  const to = new URL(href, window.location.href)
  if (
    leavingTo === null &&
    (!updateReady || !navigator.onLine || updateHeld(to))
  ) {
    return false
  }
  void loadOnNewVersion(to.href)
  return true
}

// A reload of a page on screen, asked for by the viewer (Home tapped at the top or twice). Loads the same
// address on the waiting version, under the same guards as a page change. False when nothing is waiting
export const applyWaitingUpdate = () =>
  leavingTo === null && openOnNewVersion(window.location.href)

// The top bar tapped at the top of a page: a fresh page, on the waiting version when there is one. Never while
// a song plays or generates, or offline, which a reload would cut off or strand. False when nothing loads
export const reloadPage = () => {
  if (applyWaitingUpdate()) {
    return true
  }
  if (leavingTo !== null || updateHeld(null) || !navigator.onLine) {
    return false
  }
  leavePage()
  window.location.reload()
  return true
}

// Registered once the first screen is in: a first visit's worker then downloads the whole app shell (about 1.9 MB)
// for offline use, which at `load` shared the connection with the first screen
const register = () =>
  registerSW({
    onNeedRefresh: () => {
      updateReady = true
    },
    onNeedReload: () => {
      // loadOnNewVersion loads the page once the new version is active
    },
    onRegisteredSW: (_url, registration) => {
      if (!registration) {
        return
      }
      // update() rejects with "newestWorker is null" when the browser has dropped the registration's worker
      // (iOS clears it for storage), and offline. Neither is news: the page loads from the network then, and
      // the next check tries again
      const check = async () => {
        if (
          registration.installing ??
          registration.waiting ??
          registration.active
        ) {
          try {
            await registration.update()
          } catch {
            // Checked again within the hour and on the next return
          }
        }
      }
      // An installed app is resumed rather than reloaded, so check whenever it comes back too
      setInterval(() => {
        void check()
      }, UPDATE_CHECK_MS)
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void check()
        }
      })
    },
  })
void (async () => {
  await firstScreenIn()
  register()
})()

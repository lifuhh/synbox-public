import * as Sentry from '@sentry/react'

import type { EarlyError } from '@/lib/error-reports'
import { firstScreenIn } from '@/lib/first-screen'
import { BE_ADDRESS, LOOKUP_ADDRESS } from '@/lib/synbox-flask/address'

// Without a DSN the SDK stays off. A build served on this machine has the live site's DSN and calls itself production, so
// the page's address decides: the live site and Netlify's previews are https, a local server isn't
const deployed = window.location.protocol === 'https:'
Sentry.init({
  dsn: deployed ? import.meta.env.VITE_SENTRY_DSN : undefined,
  environment: import.meta.env.MODE,
  // The browser's note that a resize callback resized something again; harmless, and what Netlify's
  // deploy bot reported on every deploy
  ignoreErrors: [/ResizeObserver loop/u],
  integrations: [
    // Sentry has no React Router 8 integration yet, so transactions are named by URL
    Sentry.browserTracingIntegration(),
  ],
  replaysOnErrorSampleRate: 1,
  // The free plan includes 50 replays a month; spend them on sessions that hit an error
  replaysSessionSampleRate: 0,
  tracePropagationTargets: [BE_ADDRESS, LOOKUP_ADDRESS],
  tracesSampleRate: 1,
})

const reportCaught = Sentry.reactErrorHandler(() => {
  // main.tsx logs it; a callback is what marks it handled
})
const reportUncaught = Sentry.reactErrorHandler()

// What src/lib/error-reports.ts hands over: React's errors always, the window's only from before Sentry was here
export const report = (early: EarlyError) => {
  if (early.from === 'react') {
    const handler = early.caught ? reportCaught : reportUncaught
    handler(early.error, early.info)
    return
  }
  Sentry.captureException(early.error, {
    mechanism: { handled: false, type: 'auto.browser.global_handlers' },
  })
}

// Replay is 120 KiB of the first bundle; Sentry's CDN serves it once the first screen is in instead. Its error
// replays then start recording a moment later, and an error before that has no replay
const addReplay = async () => {
  try {
    const replayIntegration =
      await Sentry.lazyLoadIntegration('replayIntegration')
    Sentry.addIntegration(
      replayIntegration({ blockAllMedia: true, maskAllText: true })
    )
  } catch (error) {
    console.warn('Sentry replay did not load', error)
  }
}

// Only synbox.io records replays. Netlify's bot opens every deploy's own URL, and its visits and local
// runs, not people, had used up the month's replays
if (
  Sentry.getClient()?.getDsn() !== undefined &&
  window.location.hostname === 'synbox.io'
) {
  void (async () => {
    await firstScreenIn()
    await addReplay()
  })()
}

import type { ErrorInfo } from 'react'

// Sentry (src/instrument.ts) is about 47 KB of the first load, and nothing on screen needs it, so it comes once the
// app has rendered. What goes wrong before then is kept here and handed over when it arrives; an error brings it at
// once
export type EarlyError =
  | { from: 'window'; error: unknown }
  | { from: 'react'; error: unknown; info: ErrorInfo; caught: boolean }

type Report = (item: EarlyError) => void

// An error thrown on every frame must not pile up while Sentry is on its way
const MAX_KEPT = 20
const kept: EarlyError[] = []
let report: Report | null = null
let loading = false

export const loadErrorReports = async () => {
  if (loading) {
    return
  }
  loading = true
  try {
    // Nothing when the page is leaving (src/lib/pwa.ts › vite:preloadError)
    const instrument: { report: Report } | undefined =
      await import('../instrument')
    if (instrument === undefined) {
      loading = false
      return
    }
    ;({ report } = instrument)
    for (const item of kept.splice(0)) {
      report(item)
    }
  } catch {
    // Offline or blocked: the next error tries again
    loading = false
  }
}

const send = (item: EarlyError) => {
  if (report !== null) {
    report(item)
    return
  }
  if (kept.length < MAX_KEPT) {
    kept.push(item)
  }
  void loadErrorReports()
}

export const reportReactError = (
  error: unknown,
  info: ErrorInfo,
  caught: boolean
) => {
  send({ caught, error, from: 'react', info })
}

// From the window, until Sentry is here: it listens for these itself from then on
export const keepWindowError = (error: unknown) => {
  if (report === null) {
    send({ error, from: 'window' })
  }
}

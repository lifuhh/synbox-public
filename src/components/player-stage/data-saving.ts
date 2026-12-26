import type { YTStateCode } from '@/lib/youtube/iframe-api'
import { YTState } from '@/lib/youtube/iframe-api'

// Whether data is short: Data Saver, a slow connection (Chromium reports both; Safari and
// Firefox nothing), or STALLS_TO_SAVE stalls this visit, each a wait of STALL_MS or more mid-song
const SLOW_NETWORKS = new Set(['slow-2g', '2g', '3g'])
const STALL_MS = 2000
const STALLS_TO_SAVE = 2
let stalls = 0
let bufferingSince = 0
let lastState: YTStateCode | null = null
// Every state YouTube reports, to count the stalls
export const noteState = (state: YTStateCode) => {
  const now = performance.now()
  if (state === YTState.Buffering && lastState === YTState.Playing) {
    bufferingSince = now
  } else if (state !== YTState.Buffering && bufferingSince > 0) {
    if (now - bufferingSince >= STALL_MS) {
      stalls += 1
    }
    bufferingSince = 0
  }
  lastState = state
}
export const savingData = () => {
  const connection: unknown = Reflect.get(navigator, 'connection')
  const saveData: unknown =
    connection instanceof EventTarget
      ? Reflect.get(connection, 'saveData')
      : undefined
  const effectiveType: unknown =
    connection instanceof EventTarget
      ? Reflect.get(connection, 'effectiveType')
      : undefined
  return (
    saveData === true ||
    (typeof effectiveType === 'string' && SLOW_NETWORKS.has(effectiveType)) ||
    stalls >= STALLS_TO_SAVE
  )
}

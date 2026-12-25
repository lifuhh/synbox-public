import { cjkFonts } from '@/lib/cjk-fonts'

// Background downloads (other pages' code, the gallery's fonts, the app shell's offline copy, error replays) wait
// for the first screen. Started on a timer instead, they shared a slow connection with the lists and pictures the
// visitor was waiting for: on slow 4G the gallery's fonts began with the first thumbnails, which then finished at a
// median of 17 s

// Not before this long after the page began loading, however fast the first screen came
const OPENING_MS = 4000
const POLL_MS = 500
// Stops asking after 30 s: something on screen that never finishes loading must not hold the rest back for good
const MAX_POLLS = 60
// Nor does a font stylesheet that neither arrives nor fails
const SHEET_MS = 10_000

const wait = async (ms: number) => {
  // oxlint-disable-next-line promise/avoid-new -- turns setTimeout into a promise
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

const pageLoaded = async () => {
  if (document.readyState === 'complete') {
    return
  }
  // oxlint-disable-next-line promise/avoid-new -- turns the load event into a promise
  await new Promise<void>((resolve) => {
    window.addEventListener(
      'load',
      () => {
        resolve()
      },
      { once: true }
    )
  })
}

// Whether a placeholder or a picture still loading is on screen. An IntersectionObserver, not their boxes: it
// leaves out what a scrolling list clips, whose lazy pictures never start
const loadingOnScreen = async () => {
  const loading = [
    ...document.querySelectorAll('[data-slot="skeleton"]'),
    ...[...document.querySelectorAll('img')].filter((image) => !image.complete),
  ]
  if (loading.length === 0) {
    return false
  }
  // oxlint-disable-next-line promise/avoid-new -- turns the observer's first report into a promise
  return await new Promise<boolean>((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect()
      resolve(entries.some((entry) => entry.isIntersecting))
    })
    for (const element of loading) {
      observer.observe(element)
    }
  })
}

// The app has drawn its page in place of index.html's static one. Until then nothing of the first screen exists to
// be waited for, and `load` can come first: the empty page read as a finished one, and everything started at `load`
const appDrawn = () => {
  const root = document.querySelector('#root')
  return (
    root !== null &&
    root.childElementCount > 0 &&
    root.querySelector('#static-home') === null
  )
}

// The fonts of the text on the page: they start once their stylesheet is in, and the gallery's batch of 70 files,
// started beside them, held the visible titles in the device's font until the whole batch was down (22 s on slow 4G)
const fontsLoading = () =>
  'fonts' in document && document.fonts.status === 'loading'

const settle = async () => {
  await pageLoaded()
  await Promise.race([cjkFonts(), wait(SHEET_MS)])
  await wait(Math.max(0, OPENING_MS - performance.now()))
  // Two looks in a row with nothing loading: between one list's placeholders leaving and its pictures starting,
  // a single look can find the screen idle
  let idle = 0
  for (let polls = 0; polls < MAX_POLLS; polls += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one look at a time, half a second apart
    const loading = fontsLoading() || (await loadingOnScreen())
    idle = appDrawn() && !loading ? idle + 1 : 0
    if (idle === 2) {
      return
    }
    // oxlint-disable-next-line no-await-in-loop
    await wait(POLL_MS)
  }
}

let settled: Promise<void> | undefined

// Resolves once the page has loaded and nothing on screen is still loading, its fonts included; at once on every later
// call
export const firstScreenIn = async () => {
  settled ??= settle()
  await settled
}

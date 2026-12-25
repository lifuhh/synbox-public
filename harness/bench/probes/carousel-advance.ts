// Home's Recommendations row moving, every frame: on by itself, and by a trackpad's swipe. One advance must be one motion: it starts, moves one
// slide in one direction and stops centred, with no pause and no second move after it. In November 2026 the advance
// used the browser's smooth scroll, which WebKit stopped about 48px short; the rest came as a second motion (a snap,
// then a corrective scroll). The audit before this one read only where the row came to rest, so it passed every
// split advance (2026-11-28-fix-carousel-one-motion).
//
// And focus moves with the row: on every frame each slide's brightness and size are what its distance from the
// centre calls for (full at the centre, side values a slide or more away, linear between). Until 2026-11-29 they
// flipped half way on their own 150ms timer, up to 0.42 of brightness behind the row.
//
// The swipe is made of synthetic wheel events (fingers speeding up, then falling momentum): how the row reads
// them, not how a browser scrolls.
//
// In the installed app's view (WebKit) it records advances after the page loads, then leaves Home and comes back
// (the row is built again, or shown again where Home is kept) and records more: the owner's report was "past first load".

import type { Page } from 'playwright'

import { open, PWA_PORTRAIT } from '../engines/browser'
import type { BenchContext, Sample } from '../types'

const LIMIT_MS = 90_000
// The row rests 6 s between advances (use-auto-advance.ts › REST_MS)
const ADVANCE_WAIT_MS = 12_000
// An advance is over once the row has not moved for this long
const DONE_STILL_MS = 600
// The old smooth-scroll advance split about 1 in 3 in this view (2026-11-28: 4 of 12): six advances catch that
// about 9 runs in 10
const ADVANCES_PER_VISIT = 3
// Frames in a row without movement that split a motion in two: about 50ms at 60Hz
const SPLIT_FRAMES = 3
// Movement below this between two frames is no movement
const MOVE_PX = 0.25
// A slide's brightness (0.4 to 1) or size (its out-of-focus size to 1) this far from what its place calls for is out
// of step with the row: the row is read in whole pixels, which is under 0.002 of either
const FOCUS_OFF = 0.02
// A slide's centre this far from the row's is off centre to the eye
const OFF_PX = 1

interface Frame {
  t: number
  x: number
  /** Nearest slide's centre minus the row's, in layout pixels */
  off: number
  /** How far any slide near the centre is, in brightness or size, from what its place calls for */
  focusOff: number
}

interface Advance {
  motions: number
  reversals: number
  /** How far the row moved, against one slide's pitch */
  travelPx: number
  pitchPx: number
  restOffPx: number
  /** Frames on which focus was out of step with the row, and the worst of them */
  focusOffFrames: number
  focusOffMax: number
}

// In the page: waits for the row to move, then records every frame until it has been still for doneStillMs. Null
// when no advance came
const recordAdvance = async ({
  advanceWaitMs,
  doneStillMs,
  movePx,
  swipe,
}: {
  advanceWaitMs: number
  doneStillMs: number
  movePx: number
  swipe: boolean
}): Promise<{ frames: Frame[]; pitch: number } | null> => {
  const track = document.querySelector<HTMLElement>('[data-bench="carousel"]')
  if (track === null) {
    return null
  }
  const slides = track.querySelectorAll<HTMLElement>(
    '[data-bench="carousel-slide"]'
  )
  const pitch =
    slides.length > 1 ? slides[1].offsetLeft - slides[0].offsetLeft : 0
  // An out-of-focus slide's drawn size against its laid-out one, read off a slide two or more from the centre before
  // the row moves: the app's own figure (globals.css › carousel-slide), so retuning it there changes nothing here
  const restMiddle = track.scrollLeft + track.clientWidth / 2
  const far = [...slides].find(
    (slide) =>
      Math.abs(slide.offsetLeft + slide.offsetWidth / 2 - restMiddle) >
      pitch * 2
  )
  const sideSize =
    far === undefined ? 1 : far.getBoundingClientRect().width / far.offsetWidth
  const sample = (t: number): Frame => {
    const middle = track.scrollLeft + track.clientWidth / 2
    let off = Number.POSITIVE_INFINITY
    let focusOff = 0
    for (const slide of slides) {
      const centre = slide.offsetLeft + slide.offsetWidth / 2 - middle
      if (Math.abs(centre) < Math.abs(off)) {
        off = centre
      }
      if (pitch > 0 && Math.abs(centre) < pitch * 1.5) {
        const focus = Math.max(0, 1 - Math.abs(centre) / pitch)
        const picture = slide.firstElementChild
        const light =
          picture === null ? 0 : Number(getComputedStyle(picture).opacity)
        const size = slide.getBoundingClientRect().width / slide.offsetWidth
        focusOff = Math.max(
          focusOff,
          Math.abs(light - (0.4 + 0.6 * focus)),
          Math.abs(size - (sideSize + (1 - sideSize) * focus))
        )
      }
    }
    return { focusOff, off, t, x: track.scrollLeft }
  }
  const from = track.scrollLeft
  const started = performance.now()
  // A trackpad's swipe: fingers speeding up, then the system's momentum dying away, an event every 8ms or so
  if (swipe) {
    const push = [1, 3, 7, 12, 17, 20]
    const momentum = Array.from({ length: 60 }, (_, at) =>
      Math.max(1, Math.round(20 * 0.94 ** (at + 1)))
    )
    const events = [...push, ...momentum]
    const send = () => {
      const deltaX = events.shift()
      if (deltaX !== undefined) {
        track.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX })
        )
        setTimeout(send, 8)
      }
    }
    send()
  }
  // oxlint-disable-next-line promise/avoid-new -- settles on frames: the first move, then the rest after it
  return await new Promise((resolve) => {
    const frames: Frame[] = []
    let lastMove = 0
    const tick = (t: number) => {
      const frame = sample(t)
      if (frames.length === 0) {
        if (Math.abs(frame.x - from) <= movePx) {
          if (t - started > advanceWaitMs) {
            resolve(null)
            return
          }
          requestAnimationFrame(tick)
          return
        }
        frames.push({ ...sample(t), x: from })
      }
      const previous = frames.at(-1)
      if (previous !== undefined && Math.abs(frame.x - previous.x) > movePx) {
        lastMove = t
      }
      frames.push(frame)
      if (t - lastMove > doneStillMs) {
        resolve({ frames, pitch })
        return
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

// Motions are runs of moving frames, split by SPLIT_FRAMES still ones; a reversal is a frame moving against the one
// before it
const judge = (frames: Frame[], pitch: number): Advance => {
  let motions = 0
  let still = SPLIT_FRAMES
  let reversals = 0
  let lastStep = 0
  for (let index = 1; index < frames.length; index += 1) {
    const step = frames[index].x - frames[index - 1].x
    if (Math.abs(step) > MOVE_PX) {
      if (still >= SPLIT_FRAMES) {
        motions += 1
      }
      if (lastStep !== 0 && Math.sign(step) !== Math.sign(lastStep)) {
        reversals += 1
      }
      lastStep = step
      still = 0
    } else {
      still += 1
    }
  }
  const [first] = frames
  const last = frames.at(-1) ?? first
  return {
    focusOffFrames: frames.filter((f) => f.focusOff > FOCUS_OFF).length,
    focusOffMax:
      Math.round(Math.max(...frames.map((f) => f.focusOff)) * 1000) / 1000,
    motions,
    pitchPx: pitch,
    restOffPx: Math.round(last.off * 10) / 10,
    reversals,
    travelPx: Math.round(Math.abs(last.x - first.x) * 10) / 10,
  }
}

interface Seen {
  visit: string
  swipe: boolean
  advance: Advance
}

// ADVANCES_PER_VISIT advances one after another, then a swipe, or why there was no sample
const recordVisit = async (
  page: Page,
  visit: string
): Promise<Seen[] | string> => {
  const seen: Seen[] = []
  for (let index = 0; index <= ADVANCES_PER_VISIT; index += 1) {
    const swipe = index === ADVANCES_PER_VISIT
    // oxlint-disable-next-line no-await-in-loop -- one advance after another
    const recorded = await page.evaluate(recordAdvance, {
      advanceWaitMs: ADVANCE_WAIT_MS,
      doneStillMs: DONE_STILL_MS,
      movePx: MOVE_PX,
      swipe,
    })
    if (recorded === null) {
      return `no sample: the row did not move within ${ADVANCE_WAIT_MS / 1000}s (${swipe ? 'a swipe, ' : ''}${visit})`
    }
    seen.push({
      advance: judge(recorded.frames, recorded.pitch),
      swipe,
      visit,
    })
  }
  return seen
}

const advances = async (
  origin: string
): Promise<{ samples: Sample[]; errors: string[] }> => {
  const { page, close } = await open(PWA_PORTRAIT.surface)
  try {
    await page.goto(`${origin}/`, { waitUntil: 'load' })
    await page.waitForSelector('[data-bench="carousel-slide"]')
    const afterLoad = await recordVisit(page, 'after load')
    if (typeof afterLoad === 'string') {
      return { errors: [afterLoad], samples: [] }
    }
    // Away to another page in the app and back: the row is gone, or hidden with a Home that is kept
    await page.evaluate(() => {
      history.pushState(null, '', '/about')
      dispatchEvent(new PopStateEvent('popstate'))
    })
    await page.waitForSelector('[data-bench="carousel"]', { state: 'hidden' })
    await page.goBack()
    await page.waitForSelector('[data-bench="carousel-slide"]')
    const afterBack = await recordVisit(page, 'after coming back')
    if (typeof afterBack === 'string') {
      return { errors: [afterBack], samples: [] }
    }
    const seen = [...afterLoad, ...afterBack]
    const all = seen.map(({ advance }) => advance)
    // A swipe may go on several slides: how far is the row's to choose
    const own = seen.filter(({ swipe }) => !swipe)
    return {
      errors: [],
      samples: [
        {
          notes: seen.map(
            ({ visit, swipe, advance }, index) =>
              `${swipe ? 'swipe' : 'advance'} ${index + 1} (${visit}): ${advance.motions} motion(s), ${advance.reversals} reversal(s), moved ${advance.travelPx}px of a ${advance.pitchPx}px slide, rests ${advance.restOffPx}px off centre, focus up to ${advance.focusOffMax} off the row on ${advance.focusOffFrames} frame(s)`
          ),
          values: {
            advances: own.length,
            focusOffMax: Math.max(...all.map((a) => a.focusOffMax)),
            focusOffRow: all.reduce((sum, a) => sum + a.focusOffFrames, 0),
            offMaxPx: Math.max(...all.map((a) => Math.abs(a.restOffPx))),
            restsOffSlide: all.filter((a) => Math.abs(a.restOffPx) > OFF_PX)
              .length,
            reversals: all.reduce((sum, a) => sum + a.reversals, 0),
            splitAdvances: all.filter((a) => a.motions !== 1).length,
            swipes: all.length - own.length,
            wrongTravel: own.filter(
              ({ advance }) =>
                Math.abs(advance.travelPx - advance.pitchPx) > OFF_PX
            ).length,
          },
        },
      ],
    }
  } finally {
    await close()
  }
}

export const carouselAdvanceAudit =
  () =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`carousel advance audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        advances(ctx.origin).catch((error: unknown) => ({
          errors: [
            (error instanceof Error ? error.message : String(error)).split(
              '\n'
            )[0],
          ],
          samples: [],
        })),
        stuck,
      ])
    } finally {
      clearTimeout(timer)
    }
  }

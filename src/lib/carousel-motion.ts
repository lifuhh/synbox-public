// Positions are in slides: 2.5 is halfway between the third and fourth slide of the whole row, clones
// included. A looping row repeats the list `copies` times and rests in the middle copy

// How far a release glides on, per px/ms of finger speed: iOS's normal scroll deceleration (0.998 per
// ms) comes to rest after v * 0.998 / 0.002 ms-px, so a flick travels as far as it would on the page
export const FINGER_GLIDE = 499
// The same for a trackpad, whose own momentum carries less far (read off a recording of macOS's)
export const TRACKPAD_GLIDE = 200
// Let go faster than this (slides per ms), the row always goes on to a slide ahead, never back
const FLICK = 0.0006
// A drag this far (in slides) commits to the next slide even when released slowly
const COMMIT_DRAG = 0.1
const GLIDE_MIN_MS = 360
const GLIDE_MAX_MS = 1000
// Buttons, keys and releases slower than SLOW_PX_PER_MS take this long; the row moving on by itself, longer
export const STEP_MS = 520
export const ADVANCE_MS = 650
const SLOW_PX_PER_MS = 0.3

// Copies so that at least `buffer` slides sit on each side of the middle copy
export const loopCopies = (count: number, buffer: number) =>
  count > 1 ? 2 * Math.ceil(buffer / count) + 1 : 1

// The same slide in the middle copy
export const homeIndex = (index: number, count: number, copies: number) => {
  const item = ((index % count) + count) % count
  return ((copies - 1) / 2) * count + item
}

// Where a released drag settles: the slide nearest to where its momentum would carry it. A slow drag
// still moves one slide once it passes COMMIT_DRAG; `momentum: false` (reduced motion) settles on the
// nearest slide or the next one only
export const releaseTarget = ({
  from,
  position,
  velocity,
  maxTravel,
  momentum,
  glide = FINGER_GLIDE,
}: {
  from: number
  position: number
  velocity: number
  maxTravel: number
  momentum: boolean
  glide?: number
}) => {
  const projected = momentum ? position + velocity * glide : position
  let target = Math.round(projected)
  const dragged = position - from
  if (Math.abs(velocity) >= FLICK && (target - position) * velocity <= 0) {
    target = velocity > 0 ? Math.floor(position) + 1 : Math.ceil(position) - 1
  } else if (target === from && Math.abs(dragged) >= COMMIT_DRAG) {
    target = from + Math.sign(dragged)
  }
  const travel = momentum ? maxTravel : 1
  return Math.min(from + travel, Math.max(from - travel, target))
}

/** A glide over `distance`: how long it takes, and the speed it starts at in distances per duration */
export interface Glide {
  distance: number
  duration: number
  launch: number
}

// The start speed below which the curve never passes its end and comes back; and the most it starts away from it
const LAUNCH_MAX = 2.5
const LAUNCH_MIN = -1.5
// A start at this speed slows evenly all the way: a release's glide is timed to it
const LAUNCH_EVEN = 2

/** The glide that carries on from this speed without a jolt and eases to a stop on the slide. From rest, or nearly
 *  (a button, a slow release), or turning back, it takes `restMs` */
export const planGlide = (
  distance: number,
  velocityPxPerMs: number,
  restMs = STEP_MS
): Glide => {
  const length = Math.abs(distance)
  const speed = velocityPxPerMs * Math.sign(distance)
  if (length === 0) {
    return { distance, duration: restMs, launch: 0 }
  }
  const duration =
    speed < SLOW_PX_PER_MS
      ? restMs
      : Math.min(
          GLIDE_MAX_MS,
          Math.max(GLIDE_MIN_MS, (LAUNCH_EVEN * length) / speed)
        )
  const launch = Math.max(
    LAUNCH_MIN,
    Math.min(LAUNCH_MAX, (speed * duration) / length)
  )
  return { distance, duration, launch }
}

/** How far a glide has gone at `t` (0 to 1): the quintic that starts at its launch speed and ends at rest, its
 *  acceleration 0 at both ends */
export const glideAt = ({ distance, launch }: Glide, t: number) =>
  distance *
  (launch * t +
    (10 - 6 * launch) * t ** 3 +
    (8 * launch - 15) * t ** 4 +
    (6 - 3 * launch) * t ** 5)

/** How much a slide is the one in focus, for a row at `position`: 1 centred, 0 a slide or more away */
export const focusOf = (index: number, position: number) =>
  Math.max(0, 1 - Math.abs(index - position))

// A trackpad's swipe arrives as wheel events with no word of when the fingers lift: the system's momentum just goes
// on sending smaller and smaller ones.
// A pause this long ends a swipe
export const SWIPE_PAUSE_MS = 120
// Events in a row no larger than the one before, below FALLEN of the largest: the fingers have lifted
const FALLING_EVENTS = 3
const FALLEN = 0.9
// After that, an event this much larger than the smallest since (times, and by px) is a new push
const PUSH_FACTOR = 1.5
const PUSH_PX = 6
const SPEED_EVENTS = 4

/** What a wheel event means to the row. `pass`: an up-or-down scroll, the page's. `follow`: move by it. `release`:
 *  move by it, then glide on from `velocity` (px/ms). `coast`: momentum after a release, which the glide stands for */
export type SwipeStep =
  | { kind: 'pass' }
  | { kind: 'follow'; fresh: boolean }
  | { kind: 'release'; velocity: number }
  | { kind: 'coast' }

/** Reads a trackpad's swipes out of its wheel events */
export const readSwipes = () => {
  let lastT = Number.NEGATIVE_INFINITY
  let sideways = false
  let released = false
  let peak = 0
  let floor = 0
  let falling = 0
  let samples: { t: number; dx: number }[] = []

  const begin = () => {
    released = false
    peak = 0
    falling = 0
    samples = []
  }

  const speed = () => {
    const recent = samples.slice(-SPEED_EVENTS)
    const ms = (recent.at(-1)?.t ?? 0) - recent[0].t
    const px = recent.slice(1).reduce((sum, { dx }) => sum + dx, 0)
    return ms > 0 ? px / ms : 0
  }

  return (t: number, dx: number, dy: number): SwipeStep => {
    const size = Math.abs(dx)
    let fresh = t - lastT > SWIPE_PAUSE_MS
    lastT = t
    if (fresh) {
      sideways = size > Math.abs(dy)
      begin()
    }
    if (!sideways) {
      return { kind: 'pass' }
    }
    if (released) {
      const turned = dx * (samples.at(-1)?.dx ?? 0) < 0
      const pushed =
        size > PUSH_PX && (turned || size > floor * PUSH_FACTOR + PUSH_PX)
      if (!pushed) {
        floor = Math.min(floor, size)
        return { kind: 'coast' }
      }
      begin()
      fresh = true
    }
    const previous = samples.at(-1)
    samples.push({ dx, t })
    peak = Math.max(peak, size)
    falling =
      previous !== undefined && size <= Math.abs(previous.dx) ? falling + 1 : 0
    const velocity = speed()
    if (
      falling >= FALLING_EVENTS &&
      size < peak * FALLEN &&
      Math.abs(velocity) >= SLOW_PX_PER_MS
    ) {
      released = true
      floor = size
      return { kind: 'release', velocity }
    }
    return { fresh, kind: 'follow' }
  }
}

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { mouseNotches } from '@/hooks/wheel-sideways'
import {
  ADVANCE_MS,
  focusOf,
  glideAt,
  homeIndex,
  planGlide,
  readSwipes,
  releaseTarget,
  STEP_MS,
  SWIPE_PAUSE_MS,
  TRACKPAD_GLIDE,
} from '@/lib/carousel-motion'
import type { Glide } from '@/lib/carousel-motion'
import { reducedMotion } from '@/lib/reduced-motion'

// A finger moving less than this is a tap, not a drag
const DRAG_SLOP_PX = 6
// Release speed is read over the finger's last VELOCITY_WINDOW_MS; a finger that stopped for
// STILL_MS before lifting releases at rest
const VELOCITY_WINDOW_MS = 100
const STILL_MS = 60
// A native scroll (keyboard focus moving along the row) has come to rest once no scroll event has fired for this long
const SETTLE_MS = 150

// Pixels in a wheel event's line, for a trackpad that reports lines
const LINE_PX = 33
// A frame that came later than this is the page stalling
const STALL_MS = 34
// Fractions of a notch that add up to one, give or take float noise
const WHOLE_NOTCH = 0.999

interface Gliding {
  fromX: number
  toX: number
  to: number
  // Let go by a hand (a flick, a trackpad's swipe), not a step of the row's own or of its arrows
  thrown: boolean
  path: Glide
  frame: number
}

interface Drag {
  // A touch's identifier for a finger (touch events), a pointer's id for a mouse or a pen
  id: number
  touch: boolean
  startX: number
  startY: number
  startScroll: number
  from: number
  // The slide a step was on its way to when this press stopped it
  heading: number | null
  dragging: boolean
  samples: { t: number; x: number }[]
}

const ARROWS: Partial<Record<string, 1 | -1>> = {
  ArrowLeft: -1,
  ArrowRight: 1,
}

// The browser's own drag of a thumbnail or a link would take the mouse away from the row
const onDragStart = (event: DragEvent) => {
  event.preventDefault()
}

// Drives a scroll-snap row whose slides repeat `copies` times, so it can run on forever both ways.
// The row rests in the middle copy: whenever it comes to rest elsewhere it jumps by whole copies, which
// shows the same slides, so the jump can't be seen.
// Touch, a mouse's drag and a trackpad's sideways swipe are driven here: iOS gives any scroller with snap points its
// fast deceleration, which stops a flick after about one slide; a mouse can't scroll a row by dragging at all; and
// a native trackpad swipe is two motions, its momentum and then a snap (recorded 2026-11-29: it nearly stopped 60px
// off centre, then was pulled in). A release glides about as far as its momentum would, in one motion that ends on a
// slide. A wheel going up or down stays native.
// How much a slide is in focus (its size, its brightness, its title's colour) is drawn from where the row is on
// every frame, as --focus, so it moves exactly with the row: never on a clock of its own.
// A finger is followed through touch events, not pointer events: iOS ends a finger's pointer events (pointercancel)
// once a scroller under it starts panning with the finger gone up or down at all, which a real swipe always has
// (WebKit › ScrollingTreeScrollingNodeDelegateIOS.mm and WKWebViewIOS.mm ›
// axesToPreventScrollingForPanGestureInScrollView), and the flick then lost its speed and moved one slide.
// A sideways drag also prevents its touchmoves' default, so iOS pans nothing under it where it still can
// oxlint-disable-next-line unicorn/prefer-number-coercion -- the value ends in px, which Number() rejects
const pixels = (value: string) => Number.parseFloat(value) || 0

const driveCarousel = (
  track: HTMLElement,
  count: number,
  copies: number,
  onSettle: (item: number) => void,
  onCentre: (item: number) => void
) => {
  const slides = [...track.children].filter(
    (slide) => slide instanceof HTMLElement
  )
  // The scroll position that centres slide 0, and the distance from one slide to the next
  let base = 0
  let pitch = 1
  // The row's own width when those were measured
  let measuredAt = 0
  // The slide last seen at the centre, so a resize keeps it there even if the browser re-snapped first
  let centred = homeIndex(0, count, copies)
  // Where the row was last put. The browser may keep scrollLeft to whole pixels
  let rowX = 0
  // The speed a glide last moved it at, px/ms, so one that takes over from it starts at that speed
  let glideSpeed = 0
  let glide: Gliding | null = null
  let drag: Drag | null = null
  let settleTimer = 0
  // A trackpad's swipe under way: the slide it began on
  let swipe: { from: number } | null = null
  let swipeTimer = 0
  let suppressClick = false
  let lastSettled = 0

  const item = (index: number) => ((index % count) + count) % count
  const xOf = (index: number) => base + index * pitch
  const position = () => (rowX - base) / pitch
  const nearest = () => (glide ? glide.to : Math.round(position()))

  // False while the row has no size (a Home that is hidden): what it last measured stays
  const measure = () => {
    if (slides.length === 0) {
      return false
    }
    // Read first, as it lays the row out. Before that WebKit can answer `auto` for a slide's width: taken as 0, it
    // opened the row on another song than its first
    const { clientWidth } = track
    // Laid-out sizes, not drawn boxes: an off-centre slide is scaled towards the centred one, which moves its
    // drawn box but not its place in the row
    const row = getComputedStyle(track)
    const width = pixels(getComputedStyle(slides[0]).width)
    if (clientWidth === 0 || width === 0) {
      return false
    }
    base = pixels(row.paddingLeft) + width / 2 - clientWidth / 2
    pitch = slides.length > 1 ? width + pixels(row.columnGap) : 1
    measuredAt = clientWidth
    return true
  }

  // What each slide shows now, so a frame writes only to the slides that change
  const shown = slides.map(() => ({ active: '', after: '', focus: '' }))
  const paint = () => {
    const at = position()
    centred = Math.round(at)
    onCentre(item(centred))
    for (const [index, slide] of slides.entries()) {
      const last = shown[index]
      const focus = focusOf(index, at).toFixed(4)
      const after = String(index > at)
      const active = String(index === centred)
      if (focus !== last.focus) {
        slide.style.setProperty('--focus', focus)
      }
      if (after !== last.after) {
        slide.dataset.after = after
      }
      if (active !== last.active) {
        slide.dataset.active = active
      }
      shown[index] = { active, after, focus }
    }
  }

  const snap = (on: boolean) => {
    track.style.scrollSnapType = on ? '' : 'none'
  }

  // Whether the browser keeps the row to whole pixels. WebKit does, by cutting the fraction off: a row moving on by
  // itself showed its last pixel 70ms after the rest (2026-11-29, the installed app's view), so it is rounded here
  let wholePixels = false
  // Whether the row has been put on a song: not before it has a size
  let placed = false
  const jump = (x: number) => {
    rowX = x
    track.scrollLeft = wholePixels ? Math.round(x) : x
    paint()
  }

  // Move the row by whole copies so it rests in the middle one. Only called while nothing native is
  // scrolling it: setting scrollLeft would stop a trackpad's momentum
  const recentre = () => {
    const index = nearest()
    const moved = homeIndex(index, count, copies) - index
    if (moved === 0) {
      return
    }
    jump(rowX + moved * pitch)
    if (glide) {
      glide.fromX += moved * pitch
      glide.toX += moved * pitch
      glide.to += moved
    }
  }

  // A row at rest moves to its middle copy and reports the slide it rests on
  const settle = () => {
    recentre()
    const now = item(Math.round(position()))
    if (now !== lastSettled) {
      lastSettled = now
      onSettle(now)
    }
  }

  const stopGlide = () => {
    if (glide) {
      cancelAnimationFrame(glide.frame)
      glide = null
    }
  }

  // `stepMs`: a step's length from rest; without it, the glide is a hand's throw
  const glideTo = (to: number, velocityPx: number, stepMs?: number) => {
    stopGlide()
    const toX = xOf(to)
    if (reducedMotion()) {
      jump(toX)
      snap(true)
      settle()
      return
    }
    snap(false)
    const current: Gliding = {
      frame: 0,
      fromX: rowX,
      path: planGlide(toX - rowX, velocityPx, stepMs ?? STEP_MS),
      thrown: stepMs === undefined,
      to,
      toX,
    }
    let lastFrame = performance.now()
    let elapsed = 0
    const tick = (now: number) => {
      const fromLast = rowX
      const frameMs = Math.max(0, now - lastFrame)
      lastFrame = now
      // After a stall the glide goes on from where it was: catching up showed as a jump
      elapsed += Math.min(frameMs, STALL_MS)
      const t = Math.min(1, elapsed / current.path.duration)
      if (t < 1) {
        jump(current.fromX + glideAt(current.path, t))
        glideSpeed = frameMs > 0 ? (rowX - fromLast) / frameMs : 0
        current.frame = requestAnimationFrame(tick)
        return
      }
      glide = null
      jump(current.toX)
      snap(true)
      settle()
    }
    glide = current
    current.frame = requestAnimationFrame(tick)
  }

  const step = (direction: 1 | -1, restMs = STEP_MS) => {
    if (!placed) {
      return
    }
    swipe = null
    recentre()
    // Pressed again during a glide, the row goes on from the speed it has
    glideTo(nearest() + direction, glide ? glideSpeed : 0, restMs)
  }

  // On by one, unless someone is moving the row: the arrows' glide, slower, one motion that ends on the slide.
  // Not the browser's smooth scroll: in this snapping row WebKit stopped it short and snapped the rest in a second
  // motion (2026-11-28, the installed app's view: 4 of 12 advances stopped 29px short)
  const advance = () => {
    if (drag || glide || swipe) {
      return
    }
    step(1, ADVANCE_MS)
  }

  const onScroll = () => {
    // In a turn the browser moves the row to where its song now is, and says so before the observer below has measured
    // the new size. Read with the old one, that place is another song's: a turn moved the row on by seven
    if (!placed || track.clientWidth !== measuredAt) {
      return
    }
    // Moved by the browser (keyboard focus), not from here. It may land anywhere, so the cards there are built before
    // this frame is drawn
    if (Math.abs(track.scrollLeft - rowX) >= 1) {
      rowX = track.scrollLeft
      flushSync(paint)
    }
    window.clearTimeout(settleTimer)
    if (!glide && !drag && !swipe) {
      settleTimer = window.setTimeout(settle, SETTLE_MS)
    }
  }

  const grab = (id: number, touch: boolean, x: number, y: number) => {
    if (drag) {
      return
    }
    suppressClick = false
    window.clearTimeout(settleTimer)
    // Catching the row someone threw only stops it. A step is nobody's throw: a tap on it is a tap on the song, so
    // the row stays where it is and the song under the press is still there when it lifts
    const heading = glide?.thrown === false ? glide.to : null
    const caught = swipe !== null || glide?.thrown === true
    swipe = null
    window.clearTimeout(swipeTimer)
    stopGlide()
    if (heading === null) {
      recentre()
    }
    drag = {
      dragging: caught,
      from: Math.round(position()),
      heading,
      id,
      samples: [],
      startScroll: rowX,
      startX: x,
      startY: y,
      touch,
    }
    if (caught) {
      snap(false)
    }
  }

  // A press that stopped a step and never dragged the row lets the step finish
  const finishStep = ({ heading }: Drag) => {
    if (heading !== null) {
      glideTo(heading, 0, STEP_MS)
    }
  }

  // The row under the drag; true while it is the row's (a drag that went up or down first is the page's scroll)
  const follow = (current: Drag, x: number, y: number, t: number) => {
    if (!current.dragging) {
      const dx = Math.abs(x - current.startX)
      const dy = Math.abs(y - current.startY)
      if (dx < DRAG_SLOP_PX && dy < DRAG_SLOP_PX) {
        return false
      }
      if (dy >= dx) {
        drag = null
        finishStep(current)
        return false
      }
      current.dragging = true
      current.startX = x
      current.startScroll = rowX
      snap(false)
    }
    jump(current.startScroll - (x - current.startX))
    current.samples.push({ t, x })
    while (
      current.samples.length > 2 &&
      t - current.samples[0].t > VELOCITY_WINDOW_MS
    ) {
      current.samples.shift()
    }
    return true
  }

  const release = (at: number, cancelled: boolean) => {
    if (!drag) {
      return
    }
    const released = drag
    const { dragging, from, samples } = released
    drag = null
    if (!dragging) {
      finishStep(released)
      return
    }
    suppressClick = true
    const [first] = samples
    const last = samples.at(-1)
    // px/ms in scroll direction: the finger moving left scrolls the row right
    const velocityPx =
      cancelled ||
      last === undefined ||
      last.t === first.t ||
      at - last.t > STILL_MS
        ? 0
        : -(last.x - first.x) / (last.t - first.t)
    const to = releaseTarget({
      from,
      maxTravel: Math.max(0, ((copies - 1) / 2) * count - 1),
      momentum: !reducedMotion(),
      position: position(),
      velocity: velocityPx / pitch,
    })
    glideTo(to, velocityPx)
  }

  const endSwipe = (velocityPx: number) => {
    window.clearTimeout(swipeTimer)
    if (!swipe) {
      return
    }
    const { from } = swipe
    swipe = null
    const to = releaseTarget({
      from,
      glide: TRACKPAD_GLIDE,
      maxTravel: Math.max(0, ((copies - 1) / 2) * count - 1),
      momentum: !reducedMotion(),
      position: position(),
      velocity: velocityPx / pitch,
    })
    glideTo(to, velocityPx)
  }

  const readSwipe = readSwipes()
  // Notches of a mouse's wheel turned sideways (Shift held) since the last step
  let notches = 0
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) {
      return
    }
    // deltaMode before any delta: Firefox reports a line-based wheel in pixels once a delta is read first
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : LINE_PX
    const dx = event.deltaX * unit
    const legacy = event as WheelEvent & { wheelDeltaX?: number }
    const turned = mouseNotches({
      deltaMode: event.deltaMode,
      deltaY: event.deltaX,
      wheelDeltaY: legacy.wheelDeltaX,
    })
    if (dx !== 0 && event.deltaY === 0 && turned > 0) {
      event.preventDefault()
      notches += turned
      if (notches >= WHOLE_NOTCH) {
        notches = 0
        step(dx > 0 ? 1 : -1)
      }
      return
    }
    const read = readSwipe(event.timeStamp, dx, event.deltaY * unit)
    if (read.kind === 'pass') {
      return
    }
    event.preventDefault()
    if (read.kind === 'coast' || drag) {
      return
    }
    if (swipe === null) {
      window.clearTimeout(settleTimer)
      stopGlide()
      recentre()
      snap(false)
      swipe = { from: Math.round(position()) }
    }
    jump(rowX + dx)
    window.clearTimeout(swipeTimer)
    if (read.kind === 'release') {
      endSwipe(read.velocity)
      return
    }
    swipeTimer = window.setTimeout(() => {
      endSwipe(0)
    }, SWIPE_PAUSE_MS)
  }

  // A mouse or a pen; a finger comes through the touch events below
  const ours = (event: PointerEvent) =>
    drag?.touch === false && drag.id === event.pointerId
  const onPointerDown = (event: PointerEvent) => {
    // A mouse drags with its main button only
    if (
      event.pointerType === 'touch' ||
      (event.pointerType === 'mouse' && event.button !== 0)
    ) {
      return
    }
    grab(event.pointerId, false, event.clientX, event.clientY)
  }
  const onPointerMove = (event: PointerEvent) => {
    const current = drag
    if (current === null || !ours(event)) {
      return
    }
    const began = current.dragging
    if (
      follow(current, event.clientX, event.clientY, event.timeStamp) &&
      !began &&
      event.pointerType === 'mouse'
    ) {
      // A mouse that leaves the row keeps dragging it, and selects no text on the way
      track.setPointerCapture(event.pointerId)
      getSelection()?.removeAllRanges()
    }
  }
  const onPointerUp = (event: PointerEvent) => {
    if (ours(event)) {
      release(event.timeStamp, false)
    }
  }
  const onPointerCancel = (event: PointerEvent) => {
    if (ours(event)) {
      release(event.timeStamp, true)
    }
  }

  const touchOf = (event: TouchEvent) =>
    drag?.touch === true
      ? [...event.changedTouches].find((touch) => touch.identifier === drag?.id)
      : undefined
  const onTouchStart = (event: TouchEvent) => {
    const [touch] = event.changedTouches
    if (event.touches.length === 1 && touch !== undefined) {
      grab(touch.identifier, true, touch.clientX, touch.clientY)
    }
  }
  const onTouchMove = (event: TouchEvent) => {
    const current = drag
    const touch = touchOf(event)
    if (
      current !== null &&
      touch !== undefined &&
      follow(current, touch.clientX, touch.clientY, event.timeStamp) &&
      event.cancelable
    ) {
      event.preventDefault()
    }
  }
  const onTouchEnd = (event: TouchEvent) => {
    if (touchOf(event) !== undefined) {
      release(event.timeStamp, event.type === 'touchcancel')
    }
  }

  // A drag that ends over a slide's link must not open it
  const onClick = (event: MouseEvent) => {
    if (suppressClick) {
      suppressClick = false
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return
    }
    const direction = ARROWS[event.key]
    if (direction) {
      event.preventDefault()
      step(direction)
    }
  }

  // On its first song once the row has a size, then the same slide centred when that changes (rotation, window resize)
  const place = () => {
    if (!measure()) {
      return
    }
    if (!placed) {
      placed = true
      snap(false)
      track.scrollLeft = Math.floor(track.scrollWidth / 2) + 0.75
      wholePixels = Number.isInteger(track.scrollLeft)
      snap(true)
    }
    const index = glide ? glide.to : centred
    stopGlide()
    swipe = null
    window.clearTimeout(swipeTimer)
    jump(xOf(index))
    snap(true)
  }
  const observer = new ResizeObserver(place)

  place()
  observer.observe(track)
  track.addEventListener('scroll', onScroll, { passive: true })
  // Not passive: a sideways swipe is taken from the browser. An up-or-down one is left to it at its first event,
  // after which the browser scrolls the page without waiting for this
  track.addEventListener('wheel', onWheel, { passive: false })
  track.addEventListener('pointerdown', onPointerDown)
  track.addEventListener('pointermove', onPointerMove)
  track.addEventListener('pointerup', onPointerUp)
  track.addEventListener('pointercancel', onPointerCancel)
  track.addEventListener('touchstart', onTouchStart, { passive: true })
  track.addEventListener('touchmove', onTouchMove, { passive: false })
  track.addEventListener('touchend', onTouchEnd)
  track.addEventListener('touchcancel', onTouchEnd)
  track.addEventListener('click', onClick, { capture: true })
  track.addEventListener('keydown', onKeyDown)
  track.addEventListener('dragstart', onDragStart)
  const stop = () => {
    stopGlide()
    window.clearTimeout(settleTimer)
    window.clearTimeout(swipeTimer)
    observer.disconnect()
    track.removeEventListener('scroll', onScroll)
    track.removeEventListener('wheel', onWheel)
    track.removeEventListener('pointerdown', onPointerDown)
    track.removeEventListener('pointermove', onPointerMove)
    track.removeEventListener('pointerup', onPointerUp)
    track.removeEventListener('pointercancel', onPointerCancel)
    track.removeEventListener('touchstart', onTouchStart)
    track.removeEventListener('touchmove', onTouchMove)
    track.removeEventListener('touchend', onTouchEnd)
    track.removeEventListener('touchcancel', onTouchEnd)
    track.removeEventListener('click', onClick, { capture: true })
    track.removeEventListener('keydown', onKeyDown)
    track.removeEventListener('dragstart', onDragStart)
  }
  return { advance, step, stop }
}

export const useLoopingCarousel = (
  track: HTMLElement | null,
  count: number,
  copies: number
) => {
  // The slide the row last came to rest on; null until it first moves, so nothing is announced on load
  const [settled, setSettled] = useState<number | null>(null)
  // The one nearest the centre now, on its way or at rest
  const [centred, setCentred] = useState(0)
  const stepRef = useRef<((direction: 1 | -1) => void) | null>(null)
  const advanceRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    const run = (row: HTMLElement) => {
      const carousel = driveCarousel(row, count, copies, setSettled, setCentred)
      stepRef.current = carousel.step
      advanceRef.current = carousel.advance
      return () => {
        stepRef.current = null
        advanceRef.current = null
        carousel.stop()
        // The next row stands on its first song and has not moved
        setSettled(null)
      }
    }
    return track && count > 0 ? run(track) : undefined
  }, [track, count, copies])

  const step = useCallback((direction: 1 | -1) => {
    stepRef.current?.(direction)
  }, [])

  const advance = useCallback(() => {
    advanceRef.current?.()
  }, [])

  return { advance, centred, settled, step }
}

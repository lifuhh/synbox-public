// Home's Recommendations row pressed while it moves, with real input: a mouse in desktop Chromium, a finger in the
// installed app (WebKit; its taps are the driver's own touches, its drags are touch events made in the page, as the
// driver has no moving finger there).
//
// The row moves for two reasons, and a tap means something else in each. Moving on by itself (every 6 s) or by its
// arrow buttons, nobody's hand is on it, and a tap on a song opens that song. Gliding on from the listener's own
// flick, a tap catches it, as on any phone list, and opens nothing.
//
// Counted:
// - tapsLost: a tap on a song while the row steps on didn't open that song (three steps, tapped early, half way and
//   late; on desktop also a click just after the Next button).
// - flickTapsOpen: a tap that caught the listener's own flick opened a song.
// - dragFaults: a drag begun while the row steps on didn't take the row along, or opened a song.
// - restsOffCentre: after any of these, or after a press that turned into the page's own scroll, the row came to
//   rest with no song within 1px of its middle.
//
// A drag is measured from where the row stood at the press, and the notes say when each press landed: under load one
// comes late, and the row's own step up to it counted against the hand (2026-12-26: 47px for 420).
//
// A press that landed on a row already at rest is tried again on the next step, then is no sample. A flick counts as
// caught only while the row stands between two songs: a tap just after it came to rest on one is a tap on that song,
// and opens it (2026-12-27: counted as a fault for 60ms after the last frame that moved).

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'

const LIMIT_MS = 120_000
// The row rests 6 s between steps (use-auto-advance.ts › REST_MS)
const STEP_WAIT_MS = 12_000
const TRIES = 3
// Into a step of 650ms (carousel-motion.ts › ADVANCE_MS); the press lands some 20ms later
const TAP_AT_MS = [40, 200, 380]
const DRAG_AT_MS = 150
const OFF_PX = 1
const STILL_MS = 400

export const ROW_TAP_FINDINGS = [
  'tapsLost',
  'flickTapsOpen',
  'dragFaults',
  'restsOffCentre',
] as const

interface Press {
  /** The song under the press, and whether the row was still moving then */
  song: string | null
  moving: boolean
  /** Since the row began to move, and where it stood */
  intoMs: number
  rowX: number
  /** From the row's middle to the nearest song's: a flick ends on one, so until then it still glides */
  offPx: number
}

declare global {
  interface Window {
    __rowTap?: { movedAt: number; press: Press | null; startedAt: number }
    __rowTapOff?: () => number
  }
}

const ROW = '[data-bench=carousel]'

// In the page: when the row last moved, read every frame, and what each press lands on
const watchRow = () => {
  // A row that moved this lately is moving
  const MOVING_MS = 60
  const seen: NonNullable<Window['__rowTap']> = {
    movedAt: 0,
    press: null,
    startedAt: 0,
  }
  window.__rowTap = seen
  let x: number | undefined
  const tick = () => {
    const row = document.querySelector('[data-bench=carousel]')
    if (row !== null) {
      if (x !== undefined && Math.abs(row.scrollLeft - x) > 0.25) {
        const now = performance.now()
        if (now - seen.movedAt > MOVING_MS) {
          seen.startedAt = now
        }
        seen.movedAt = now
      }
      x = row.scrollLeft
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
  const offMiddle = (row: Element) => {
    const middle = row.scrollLeft + row.clientWidth / 2
    return Math.min(
      ...[...row.children].map((slide) =>
        slide instanceof HTMLElement
          ? Math.abs(slide.offsetLeft + slide.offsetWidth / 2 - middle)
          : Number.POSITIVE_INFINITY
      )
    )
  }
  window.__rowTapOff = () => {
    const row = document.querySelector('[data-bench=carousel]')
    if (row === null) {
      throw new TypeError('no row')
    }
    return offMiddle(row)
  }
  const note = ({ target }: Event) => {
    const link =
      target instanceof Element
        ? target.closest('[data-bench=carousel-slide]')
        : null
    const now = performance.now()
    const row = document.querySelector('[data-bench=carousel]')
    seen.press = {
      intoMs: Math.round(now - seen.startedAt),
      moving: now - seen.movedAt < MOVING_MS,
      offPx: row === null ? 0 : offMiddle(row),
      rowX: row?.scrollLeft ?? 0,
      song: link?.getAttribute('href') ?? null,
    }
  }
  window.addEventListener('pointerdown', note, { capture: true })
  // A finger drawn by drawFinger brings no pointer event
  window.addEventListener(
    'touchstart',
    (event) => {
      if (!event.isTrusted) {
        note(event)
      }
    },
    { capture: true }
  )
}

const onHome = async (page: Page) => {
  await page.waitForSelector(`${ROW} [data-active=true]`)
}

const still = async (page: Page) => {
  await page.waitForFunction(
    (ms) => performance.now() - (window.__rowTap?.movedAt ?? 0) > ms,
    STILL_MS,
    { polling: 30, timeout: 5000 }
  )
}

/** Resolves as the row starts to step on by itself */
const stepStarts = async (page: Page) => {
  await still(page)
  const from = await page.evaluate(() => window.__rowTap?.movedAt ?? 0)
  await page.waitForFunction(
    (was) => (window.__rowTap?.movedAt ?? 0) > was,
    from,
    { polling: 'raf', timeout: STEP_WAIT_MS }
  )
}

/** The middle of the picture of the song nearest the row's own middle, now */
const songAt = async (page: Page) =>
  await page.evaluate((selector) => {
    const slide = document.querySelector(`${selector} [data-active=true]`)
    if (slide === null) {
      throw new Error('no song in the middle of the row')
    }
    const { left, top, width, height } = slide.getBoundingClientRect()
    return { x: left + width / 2, y: top + height / 3 }
  }, ROW)

const offCentre = async (page: Page) => {
  await still(page)
  return await page.evaluate(() => {
    if (window.__rowTapOff === undefined) {
      throw new TypeError('no row')
    }
    return window.__rowTapOff()
  })
}

/** A finger drawn over the row in `ms`, by `dx` and `dy`, from the middle; its lift is a flick's unless it rests */
const drawFinger = async (
  page: Page,
  path: { dx: number; dy: number; ms: number }
) => {
  await page.evaluate(
    async ({ selector, dx, dy, ms }) => {
      const slide = document.querySelector(`${selector} [data-active=true]`)
      if (slide === null) {
        throw new Error('no song in the middle of the row')
      }
      const box = slide.getBoundingClientRect()
      const from = { x: box.left + box.width / 2, y: box.top + box.height / 3 }
      const send = (type: string, part: number) => {
        const touch = {
          clientX: from.x + dx * part,
          clientY: from.y + dy * part,
          identifier: 9,
          target: slide,
        }
        // WebKit lets no page construct a Touch
        slide.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
            changedTouches: [touch],
            touches: type === 'touchend' ? [] : [touch],
          })
        )
      }
      send('touchstart', 0)
      const start = performance.now()
      let part = 0
      while (part < 1) {
        // oxlint-disable-next-line promise/avoid-new, no-await-in-loop -- one move a frame, as a finger's come
        await new Promise((resolve) => {
          requestAnimationFrame(resolve)
        })
        part = Math.min(1, (performance.now() - start) / ms)
        send('touchmove', part)
      }
      send('touchend', 1)
    },
    { selector: ROW, ...path }
  )
}

const run = async (origin: string, surface: Surface): Promise<Sample> => {
  const { page, close } = await open(surface)
  const finger = surface.kind === 'phone'
  const notes: string[] = []
  /** When each press on a stepping row landed, and when it was meant to: a loaded machine presses late */
  const landed: string[] = []
  const values = {
    dragFaults: 0,
    flickTapsOpen: 0,
    restsOffCentre: 0,
    tapsLost: 0,
  }
  const width = page.viewportSize()?.width ?? 0
  const reach = Math.min(width * 0.6, 420)

  const tap = async () => {
    const at = await songAt(page)
    await (finger
      ? page.touchscreen.tap(at.x, at.y)
      : page.mouse.click(at.x, at.y))
  }
  const drag = async (dx: number, ms: number) => {
    if (finger) {
      await drawFinger(page, { dx, dy: 0, ms })
      return
    }
    const at = await songAt(page)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    const steps = 6
    for (let step = 1; step <= steps; step += 1) {
      // oxlint-disable-next-line no-await-in-loop -- a hand moves over time
      await page.waitForTimeout(ms / steps)
      // oxlint-disable-next-line no-await-in-loop -- as above
      await page.mouse.move(at.x + (dx * step) / steps, at.y)
    }
    await page.mouse.up()
  }
  // A mouse resting on the row holds it still, so it waits elsewhere. In WebKit too: the driver's pointer stays where it
  // tapped, and enters the row as a mouse when Home comes back under it, which no finger does
  const away = async () => {
    await page.mouse.move(5, 5)
  }
  const press = async () => await page.evaluate(() => window.__rowTap?.press)
  const path = () => new URL(page.url()).pathname
  // Back on Home if a song opened, and whether the row came to rest on a song
  const rest = async (after: string) => {
    if (path() !== '/') {
      await page.goBack()
      await onHome(page)
    }
    await away()
    const off = await offCentre(page)
    if (off > OFF_PX) {
      values.restsOffCentre += 1
      notes.push(
        `restsOffCentre: ${Math.round(off)}px off the middle after ${after}`
      )
    }
  }
  // `act` while the row moves (`start` sets it going), again when it came too late
  const caught = async (
    what: string,
    start: () => Promise<void>,
    act: () => Promise<void>,
    inTime = ({ moving }: Press) => moving
  ): Promise<Press> => {
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one try after another
      await start()
      // oxlint-disable-next-line no-await-in-loop -- as above
      await act()
      // oxlint-disable-next-line no-await-in-loop -- as above
      const seen = await press()
      if (seen && inTime(seen) && seen.song !== null) {
        return seen
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await page.waitForTimeout(500)
      if (path() !== '/') {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await page.goBack()
        // oxlint-disable-next-line no-await-in-loop -- as above
        await onHome(page)
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await away()
    }
    throw new Error(`no sample: never pressed a moving row, ${what}`)
  }
  const tapOnStep = async (
    what: string,
    start: () => Promise<void>,
    afterMs: number
  ) => {
    const { intoMs, song } = await caught(what, start, async () => {
      await page.waitForTimeout(afterMs)
      await tap()
    })
    landed.push(`${intoMs} (${afterMs})`)
    await page.waitForTimeout(700)
    if (path() !== song) {
      values.tapsLost += 1
      notes.push(
        `tapsLost: ${what}, on ${song}, left the app on ${path() === '/' ? 'Home' : path()}`
      )
    }
    await rest(what)
  }

  try {
    await page.addInitScript(watchRow)
    await page.goto(`${origin}/`, { waitUntil: 'load' })
    await onHome(page)
    await away()

    for (const at of TAP_AT_MS) {
      // oxlint-disable-next-line no-await-in-loop -- one step after another
      await tapOnStep(
        `a tap ${at}ms into the row's own step`,
        async () => {
          await stepStarts(page)
        },
        at
      )
    }
    if (!finger) {
      await tapOnStep(
        'a click just after Next Recommendation',
        async () => {
          await still(page)
          await page
            .getByRole('button', { name: 'Next Recommendation' })
            .click()
        },
        80
      )
    }

    const flicked = 'a tap that caught a flick'
    const flick = await caught(
      flicked,
      async () => {
        await still(page)
        await drag(-reach, 90)
      },
      async () => {
        await page.waitForTimeout(80)
        await tap()
      },
      ({ moving, offPx }) => moving && offPx > OFF_PX
    )
    landed.push(
      `${flick.intoMs} (the flick, ${Math.round(flick.offPx)}px short)`
    )
    await page.waitForTimeout(700)
    if (path() !== '/') {
      values.flickTapsOpen += 1
      notes.push(`flickTapsOpen: ${flicked} opened ${path()}`)
    }
    await rest(flicked)

    // Against the step, so the row can only have gone this way by the hand
    const dragged = 'a drag begun while the row stepped on'
    let to = 0
    const { intoMs, rowX } = await caught(
      dragged,
      async () => {
        await stepStarts(page)
      },
      async () => {
        await page.waitForTimeout(DRAG_AT_MS)
        await drag(reach, 260)
        to = await page.evaluate(
          (selector) => document.querySelector(selector)?.scrollLeft ?? 0,
          ROW
        )
      }
    )
    landed.push(`${intoMs} (${DRAG_AT_MS})`)
    // From the press on: until it lands the row goes on stepping, the other way
    const moved = to - rowX
    await page.waitForTimeout(700)
    if (path() !== '/' || moved > -reach / 2) {
      values.dragFaults += 1
      notes.push(
        `dragFaults: ${dragged} moved it ${Math.round(moved)}px for a hand's ${Math.round(-reach)}px and left the app on ${path() === '/' ? 'Home' : path()}`
      )
    }
    await rest(dragged)

    // A finger that goes up or down scrolls the page; the row it stopped still has to come to rest on a song
    if (finger) {
      await stepStarts(page)
      await page.waitForTimeout(150)
      await drawFinger(page, { dx: 0, dy: -120, ms: 200 })
      await rest('a press that became the page’s scroll')
    }
    notes.push(
      `presses landed, ms into the row's move (meant to): ${landed.join(', ')}`
    )
    return { notes, values }
  } finally {
    await close()
  }
}

/** Home's row pressed while it moves: a tap opens the song unless it caught the listener's own flick */
export const rowTapAudit =
  (surface: Surface) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`row tap audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        run(ctx.origin, surface)
          .then((sample) => ({ errors: [], samples: [sample] }))
          .catch((error: unknown) => ({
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

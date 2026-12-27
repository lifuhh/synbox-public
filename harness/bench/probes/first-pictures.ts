// The first picture of Home's Recommendations row: whether the song the row opens on is the one whose picture is marked
// to come first, and what is asked for ahead of it. It is the largest thing on a first visit, and on a slow line a
// picture server sends the one marked first ahead of the others, whatever else the lists ask for.
//
// The probe answers no picture, so what has been asked for stands still while it looks. How long the picture takes
// moves with the line and its size (harness/slow-line.ts times it); these are counts, and repeat exactly.
//
// Two pages. On the second, a slide's width reads `auto` until the row has been laid out, as WebKit answers now and
// then by itself (2 of 16 loads in December 2026, 9 of 16 before that): a row that takes it for a width opens on
// another song, jumps, and the picture marked first is not the one on screen.
//
// A song can be in the row and in another of Home's lists, and that list may ask for its picture first: which list
// is in first varies from load to load (2 of 10 on a desktop with the row's answer held back 400ms, 2026-12-26). So
// `aheadOfLargest` leaves out the pictures another list had before the row came, also those it has dropped since: the
// gallery draws rows under a page that is still short, and drops them once the lists above it are in.
//
// Then the page is turned (on desktop, its window made smaller) and turned back: the row keeps its song.

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'

const LIMIT_MS = 90_000
const ROW_MS = 20_000
// The row's place and its first requests have settled within this, and it has not moved on by itself yet (6 s)
const SETTLED_MS = 1500
// Looked at later than this after its first card, the row may have moved on: the page is opened again, OPENINGS at most
const STILL_MS = 5500
const OPENINGS = 4
// A turn is drawn, and the row put on its song again, within this
const TURNED_MS = 400
// A window the row lays out smaller in, where a page has no other way up
const SMALLER = { height: 700, width: 900 }

const PICTURE = /^https:\/\/i\.ytimg\.com\//u

// In the page, before anything else
const widthAfterLayout = () => {
  const laidOut = new WeakSet<Element>()
  for (const size of ['clientWidth', 'scrollWidth'] as const) {
    const own = Object.getOwnPropertyDescriptor(Element.prototype, size)
    Object.defineProperty(Element.prototype, size, {
      configurable: true,
      get(this: Element): unknown {
        laidOut.add(this)
        return own?.get?.call(this)
      },
    })
  }
  const read = window.getComputedStyle.bind(window)
  window.getComputedStyle = (element, pseudo) => {
    const style = read(element, pseudo)
    const row = element.parentElement
    if (
      !(element instanceof HTMLElement) ||
      element.dataset.bench !== 'carousel-slide' ||
      row === null ||
      laidOut.has(row)
    ) {
      return style
    }
    return new Proxy(style, {
      get: (from, key) => {
        const value: unknown = Reflect.get(from, key, from)
        if (key === 'width') {
          return 'auto'
        }
        return typeof value === 'function'
          ? (...given: unknown[]): unknown => Reflect.apply(value, from, given)
          : value
      },
    })
  }
}

// In the page: the row's pictures by address, the one under its middle, and every picture another list had before it
const look = () => {
  const row = document.querySelector('[data-bench=carousel]')
  const view = row?.getBoundingClientRect()
  const middle = view === undefined ? 0 : view.left + view.width / 2
  const covers = [
    ...(row?.querySelectorAll<HTMLImageElement>(
      '[data-bench=carousel-cover]'
    ) ?? []),
  ]
  const centred = covers.find((cover) => {
    const box = (cover.parentElement ?? cover).getBoundingClientRect()
    return box.left < middle && box.right > middle
  })
  const onScreen = [...document.images].filter((image) => {
    const box = (image.parentElement ?? image).getBoundingClientRect()
    return (
      box.right > 0 &&
      box.left < innerWidth &&
      box.bottom > 0 &&
      box.top < innerHeight
    )
  })
  return {
    centred: centred?.src ?? null,
    elsewhere: performance
      .getEntriesByType('mark')
      .filter(({ name }) => name.startsWith('elsewhere '))
      .map(({ name }) => name.slice('elsewhere '.length)),
    marked: centred?.getAttribute('fetchpriority') === 'high',
    onScreen: onScreen.map((image) => image.src),
    row: covers.map((cover) => cover.src),
  }
}

// In the page, before its scripts: marks each picture another list has until the row's first is there, and then that
const watchLists = () => {
  const elsewhere = new Set<string>()
  const watcher = new MutationObserver(() => {
    for (const image of document.images) {
      if (image.closest('[data-bench=carousel]') !== null) {
        watcher.disconnect()
        performance.mark('row')
        return
      }
      if (!elsewhere.has(image.src)) {
        elsewhere.add(image.src)
        performance.mark(`elsewhere ${image.src}`)
      }
    }
  })
  watcher.observe(document, { childList: true, subtree: true })
}

// How many of a turn and the turn back leave the row on another song
const turnsAway = async (page: Page, surface: Surface) => {
  const upright = page.viewportSize()
  if (upright === null) {
    throw new Error('no sample: a page without a size')
  }
  // The row does not move on by itself meanwhile
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const turned =
    surface.kind === 'phone'
      ? { height: upright.width, width: upright.height }
      : SMALLER
  let away = 0
  for (const size of [turned, upright]) {
    /* oxlint-disable no-await-in-loop -- one turn after another */
    const before = await page.evaluate(look)
    await page.setViewportSize(size)
    await page.waitForTimeout(TURNED_MS)
    const after = await page.evaluate(look)
    /* oxlint-enable no-await-in-loop */
    away += before.centred === after.centred ? 0 : 1
  }
  return away
}

// Null where the machine looked too late to say (STILL_MS)
const visitOnce = async (origin: string, surface: Surface, early: boolean) => {
  // A route never sees what a service worker fetches
  const { context, page, close } = await open(surface, {
    serviceWorkers: 'block',
  })
  try {
    const asked: string[] = []
    await context.route(PICTURE, (route) => {
      asked.push(route.request().url())
    })
    await page.addInitScript(watchLists)
    if (early) {
      await page.addInitScript(widthAfterLayout)
    }
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
    // Not the recorder's mark for the row: it waits for a picture that is in
    await page.waitForSelector('[data-bench=carousel-cover]', {
      state: 'attached',
      timeout: ROW_MS,
    })
    await page.waitForTimeout(SETTLED_MS)
    const beside = [...asked]
    const { centred, elsewhere, marked, onScreen, row } =
      await page.evaluate(look)
    const since = await page.evaluate(
      () =>
        performance.now() -
        (performance.getEntriesByName('row')[0]?.startTime ?? 0)
    )
    if (since > STILL_MS) {
      return null
    }
    if (centred === null) {
      throw new Error('no sample: no recommendation under the row’s middle')
    }
    const at = beside.indexOf(centred)
    if (at === -1) {
      throw new Error('no sample: the centred picture was not asked for')
    }
    const ahead = beside.slice(0, at).filter((url) => row.includes(url))
    return {
      ahead: ahead.filter((url) => !elsewhere.includes(url)).length,
      beside: beside.length - 1,
      marked,
      offScreen: beside.filter((url) => !onScreen.includes(url)).length,
      shared: ahead.filter((url) => elsewhere.includes(url)).length,
      turnedAway: await turnsAway(page, surface),
    }
  } finally {
    await close()
  }
}

const visit = async (origin: string, surface: Surface, early: boolean) => {
  for (let opening = 0; opening < OPENINGS; opening += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one opening after the other
    const seen = await visitOnce(origin, surface, early)
    if (seen !== null) {
      return seen
    }
  }
  throw new Error(
    `machine stalled: the row was looked at over ${STILL_MS}ms after it came, on all ${OPENINGS} openings`
  )
}

const run = async (origin: string, surface: Surface): Promise<Sample> => {
  const [plain, early] = await Promise.all([
    visit(origin, surface, false),
    visit(origin, surface, true),
  ])
  const pages = [
    { name: 'as the browser answers', ...plain },
    { name: 'measured before its layout', ...early },
  ]
  return {
    notes: [
      `offScreenFirst: ${plain.offScreen} of the ${plain.beside} other pictures asked for beside the largest are off screen`,
      ...pages
        .filter(({ marked }) => !marked)
        .map(
          ({ name }) =>
            `wrongFirst: the row, ${name}, opened on a song whose picture is not the one marked to come first`
        ),
      ...pages
        .filter(({ ahead }) => ahead > 0)
        .map(
          ({ ahead, name }) =>
            `aheadOfLargest: ${ahead} of the row's pictures asked for before the one on screen, the row ${name}`
        ),
      ...pages
        .filter(({ shared }) => shared > 0)
        .map(
          ({ name, shared }) =>
            `not counted: ${shared} asked for earlier that another list had first, the row ${name}`
        ),
      ...pages
        .filter(({ turnedAway }) => turnedAway > 0)
        .map(
          ({ name, turnedAway }) =>
            `turnedAway: ${turnedAway} of 2 turns left the row on another song, the row ${name}`
        ),
    ],
    values: {
      aheadOfLargest: plain.ahead + early.ahead,
      offScreenFirst: plain.offScreen,
      turnedAway: plain.turnedAway + early.turnedAway,
      wrongFirst: pages.filter(({ marked }) => !marked).length,
    },
  }
}

/** Whether Home's row opens on the song whose picture comes first, and what is asked for ahead of it */
export const firstPicturesAudit =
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
            errors: [`first pictures audit stuck for ${LIMIT_MS / 1000}s`],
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

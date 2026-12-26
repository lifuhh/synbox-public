// The lyrics' saved place is the listener's: only their own move writes it (a drop, docking or undocking, a switch of
// the layout, Reset Positions). What a screen can fit is worked out from it and never saved. Karaoke Style, six cases:
// - docked, own: a saved place this screen can't draw as it is (the translation docked under rows at the foot; the
//   translation on its own over the rows). The song opens, the window resizes (a phone turns upright and back), the
//   text size changes and changes back, and on desktop the player goes full screen and back (docked, from Theater,
//   where that turns Karaoke Style off and on again). None may write a place (`placeWrites`), each way back must show
//   the rows where they were (`placesLost`), and the first frame that draws the lyrics has them where they stay
//   (`openMoves`);
// - own, too: the translation stands where a page opened at that window and size draws it, after each change and after
//   its way back (`translationLost`);
// - docked, too: on the largest size and back the rows' floor goes straight to its new place, never past either end
//   (`floorDetours`);
// - shared: a link with a style, opened by a viewer who docks the translation: nothing of it is saved;
// - moved: a rows' place that arrives from elsewhere takes them onto the translation on its own, nothing resized: it
//   ends clear of them or docked (`leftOver`);
// - squeezed: the largest size, the song's tallest rows under a translation of two rows, so there is no room beside
//   them and the translation on its own is drawn docked. The rows are put at each height of the stage in turn: every time
//   they and the translation come to rest, docked or not, and stay (`dockSwings`);
// - pressed: Translations hidden and shown, Karaoke Style off and on, twice each, by the player's own controls: the
//   saved place ends as it began (`roundTrips`), for rows moved off the foot and for rows nobody has moved.
// Each failure counts 1 and says what was written or how far it moved.
// The app lays a song out unseen until its fonts are in, for 3 s at most (src/hooks/use-fonts-in.ts). A busy machine can
// take longer to hand them over, and then the font rewraps lines already drawn, which says nothing of the app: such a
// visit is no sample and is opened again (`fontsLate`), OPENINGS times at most, then the audit fails without one.

import path from 'node:path'

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'
import {
  LAYOUT_PAGES,
  PLAYER_LINE_SEC,
  PLAYER_SONG,
  twoRowsHeld,
} from './layout'

/** About a minute alone; a machine with every audit slot taken needed over 150 s once */
const LIMIT_MS = 240_000
/** A place comes to rest: a 200ms ease, and what the app does after a resize. By the clock at least this long, and by the
 * page's own frames this many with nothing moving: a starved page took over a second for what takes 300ms */
const SETTLE_MS = 700
const REST_FRAMES = 30
/** Longest wait for that; then the place is read wherever it is */
const REST_LIMIT_MS = 15_000
/** Past this a move is a move; below it, subpixel rounding */
const MOVED_PX = 1
/** The same against another page: the search for the rows' size ends up to 2.5% apart by the size it started from
 * (stage-lyrics.tsx › fitSong), and the translation stands on top of the rows */
const FIT_PX = 4
/** How long the lyrics are watched from their first drawn frame, and from the last of their fonts if that comes later */
const OPEN_MS = 1000
/** The app waited for the fonts when it kept the lyrics unseen this long. Under its own 3 s, as a busy page sees them
 * laid out late; lyrics drawn sooner without their fonts are the app's fault, and judged */
const WAITED_MS = 2000
/** Times one visit is opened while its fonts come late */
const OPENINGS = 6

/** What holds a place, and the shared link's other fields, which a visit must not keep either */
const PLACE_KEYS = [
  'lyricsAnchor',
  'lyricsAnchorPortrait',
  'lyricsTranslationAnchor',
  'lyricsTranslationDocked',
  `lyricsStyle:${PLAYER_SONG}`,
]
const SIZE_KEY = 'lyricsFontSizeTwoLines'
const LARGEST = 'the largest size'

/** Inside the line with the song's tallest rows under a translation of two rows, 143.7 to 154.4 s */
const TIGHT_SEC = 144
/** The rows' places tried there, from the top down: low enough, docking lifts them */
const TIGHT_PLACES = ['0.3', '0.4', '0.5', '0.6', '0.7', '0.8', '0.9']
/** On desktop, a window as low as a phone on its side: a taller one always has room beside the rows, or under them */
const TIGHT_SIZE = { height: 390, width: 844 }
/** Writes of the docked mark one place may take: taken off to be measured, and set */
const DOCK_WRITES = 2

const KARAOKE = {
  lyricsShowTranslation: 'true',
  lyricsTwoLines: JSON.stringify({ default: true, theater: true }),
}
/** Theme, backdrop, size, anchor, portrait anchor, hue, Karaoke size (src/lib/lyrics-style.ts › encodeSharedStyle) */
const SHARED_STYLE = '3.sunset.shadow.80.100.0.20.110'

interface Opening {
  /** How far each went from where its first frame drew it, in px */
  rows: number
  translation: number
  /** The app waited for the fonts and showed the lyrics without them: how long it had waited, in ms */
  fontsLateAfter: number | null
  /** Watched long enough, or not worth watching */
  over: boolean
}
declare global {
  interface Window {
    __opening?: Opening
    __dockWrites?: number
  }
}

/**
 * Installed in every page: how far the rows' floor and the translation's place go from where their first frame drew
 * them. A place, not the text's edge: on a first visit a line can wrap into one row more until its font arrives, which
 * moves its edge and not its place (the top it hangs from docked, its centre on its own)
 */
const watchOpening = ({ forMs, waitedMs }: Record<string, number>) => {
  const read = {
    rows: () => {
      const row = document.querySelector(
        '[data-lyric-rows-area] [data-lyric-row]:nth-child(3)'
      )
      const floor = document.querySelector('[data-lyric-floor]')
      return row && floor
        ? { at: floor.getBoundingClientRect().bottom, text: row.textContent }
        : null
    },
    translation: () => {
      const line = document.querySelector(
        '[data-lyric-layer] p[data-bench][data-span]'
      )
      if (!line) {
        return null
      }
      const { bottom, top } = line.getBoundingClientRect()
      const docked = line.closest('[data-docked-slot]') !== null
      return { at: docked ? top : (top + bottom) / 2, text: line.textContent }
    },
  }
  const first: Partial<
    Record<keyof typeof read, { at: number; text: string | null }>
  > = {}
  const opening: Opening = {
    fontsLateAfter: null,
    over: false,
    rows: 0,
    translation: 0,
  }
  window.__opening = opening
  // The Japanese font's stylesheet comes on its own (src/lib/cjk-fonts.ts): before it, nothing says a font is missing
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
  const fontsIn = () =>
    document.fonts.status === 'loaded' &&
    [...document.fonts].some((face) => face.family.includes('Noto Sans JP'))
  let laid = 0
  let since = 0
  let quietSince = 0
  const look = () => {
    if (
      laid === 0 &&
      document.querySelector('[data-lyric-rows-area] [data-rows-home]')
    ) {
      laid = performance.now()
    }
    for (const key of ['rows', 'translation'] as const) {
      const now = read[key]()
      if (now !== null) {
        if (since === 0) {
          since = performance.now()
          const waited = since - laid
          opening.fontsLateAfter =
            waited >= waitedMs && !fontsIn() ? waited : null
        }
        const before = first[key]
        // The player's time passes through 0 as it begins, which can draw another line: judged from its own first frame
        if (before?.text === now.text) {
          opening[key] = Math.max(opening[key], Math.abs(now.at - before.at))
        } else {
          first[key] = now
        }
      }
    }
    if (since > 0 && (quietSince === 0 || !fontsIn())) {
      quietSince = performance.now()
    }
    opening.over =
      opening.fontsLateAfter !== null ||
      (since > 0 && performance.now() - quietSince >= forMs)
    if (!opening.over) {
      requestAnimationFrame(look)
    }
  }
  requestAnimationFrame(look)
}

/** Waits until the rows' floor and the translation have come to rest; false when they never did */
const rested = async (page: Page): Promise<boolean> =>
  await page.evaluate(
    async ({ frames, least, most }) => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const places = () =>
        [
          '[data-lyric-layer]',
          '[data-lyric-floor]',
          '[data-lyric-layer] p[data-bench][data-span]',
        ]
          .map((selector) => {
            const box = document
              .querySelector(selector)
              ?.getBoundingClientRect()
            return `${box?.top} ${box?.bottom}`
          })
          .join(',')
      const start = performance.now()
      let last = ''
      let still = 0
      // oxlint-disable-next-line promise/avoid-new -- settles on a frame
      await new Promise<void>((resolve) => {
        const look = () => {
          const now = places()
          still = now === last ? still + 1 : 0
          last = now
          const passed = performance.now() - start
          if ((still >= frames && passed >= least) || passed >= most) {
            resolve()
          } else {
            requestAnimationFrame(look)
          }
        }
        requestAnimationFrame(look)
      })
      return still >= frames
    },
    { frames: REST_FRAMES, least: SETTLE_MS, most: REST_LIMIT_MS }
  )

/** The player on a line of the song, Karaoke Style on and held still */
const openOnce = async (
  surface: Surface,
  url: string,
  { prefs, size }: Opened
) => {
  const player = LAYOUT_PAGES.find((p) => p.name === 'player')
  if (player === undefined) {
    throw new Error('no player page in LAYOUT_PAGES')
  }
  const opened = await open(surface)
  await opened.context.addInitScript((stored) => {
    for (const [key, value] of Object.entries(stored)) {
      localStorage.setItem(key, value)
    }
  }, prefs ?? {})
  await opened.context.addInitScript(watchOpening, {
    forMs: OPEN_MS,
    waitedMs: WAITED_MS,
  })
  try {
    if (size) {
      await opened.page.setViewportSize(size)
    }
    await opened.page.goto(url, { waitUntil: 'commit' })
    await player.ready(opened.page)
    await twoRowsHeld(opened.page)
    await opened.page.waitForFunction(() => window.__opening?.over)
  } catch (error) {
    await opened.close()
    throw error
  }
  return opened
}

/** That page with its fonts in when the lyrics showed. `again` is told of each one opened in vain */
const karaokePage = async (
  surface: Surface,
  url: string,
  as: Opened,
  again: (waitedMs: number) => void
) => {
  /* oxlint-disable eslint/no-await-in-loop -- one page at a time */
  for (let n = 0; n < OPENINGS; n += 1) {
    const opened = await openOnce(surface, url, as)
    const late = await opened.page.evaluate(
      () => window.__opening?.fontsLateAfter ?? null
    )
    if (late === null) {
      await rested(opened.page)
      return opened
    }
    await opened.close()
    again(late)
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new Error(
    `the lyrics' fonts came later than the app waits for them on all ${OPENINGS} openings of one visit: nothing to judge`
  )
}

const savedPlace = async (page: Page): Promise<Record<string, string | null>> =>
  await page.evaluate(
    (keys) =>
      Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])),
    PLACE_KEYS
  )

/** What `after` holds that `before` didn't */
const writes = (
  before: Record<string, string | null>,
  after: Record<string, string | null>
) =>
  Object.keys(after)
    .filter((key) => before[key] !== after[key])
    .map((key) => `${key} ${before[key]} -> ${after[key]}`)

/** The rows' floor, from the lyrics' own top */
const floorAt = async (page: Page): Promise<number | null> =>
  await page.evaluate(() => {
    const layer = document.querySelector('[data-lyric-layer]')
    const floor = document.querySelector('[data-lyric-floor]')
    return layer && floor
      ? floor.getBoundingClientRect().bottom - layer.getBoundingClientRect().top
      : null
  })

interface Place {
  docked: boolean
  /** From the lyrics' own top: where it hangs from docked, its centre on its own (watchOpening) */
  at: number
}
/** Where the translation stands */
const translationAt = async (page: Page): Promise<Place | null> =>
  await page.evaluate(() => {
    const layer = document.querySelector('[data-lyric-layer]')
    const line = layer?.querySelector('p[data-bench][data-span]')
    if (!(layer && line)) {
      return null
    }
    const { bottom, top } = line.getBoundingClientRect()
    const from = layer.getBoundingClientRect().top
    const docked = line.closest('[data-docked-slot]') !== null
    return { at: (docked ? top : (top + bottom) / 2) - from, docked }
  })

const samePlace = (a: Place | null, b: Place | null, within: number) =>
  a !== null &&
  b !== null &&
  a.docked === b.docked &&
  Math.abs(a.at - b.at) <= within

const placeText = (place: Place | null) =>
  place === null
    ? 'nowhere'
    : `${place.docked ? 'docked' : 'on its own'} at ${place.at.toFixed(1)}px`

/** A stored value as another tab sets it: the path of a value that arrives from elsewhere, and no menu to open */
const setElsewhere = async (page: Page, name: string, next: string | null) => {
  await page.evaluate(
    ({ key, value }) => {
      const oldValue = localStorage.getItem(key)
      if (value === null) {
        localStorage.removeItem(key)
      } else {
        localStorage.setItem(key, value)
      }
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          newValue: value,
          oldValue,
          storageArea: localStorage,
        })
      )
    },
    { key: name, value: next }
  )
}

/** What a page is opened with, besides its saved places */
interface Opened {
  prefs?: Record<string, string>
  size?: { width: number; height: number }
}

/** A change of the screen or the size, and its way back */
interface Change {
  name: string
  there: (page: Page) => Promise<void>
  back: (page: Page) => Promise<void>
  /** How a page opens there at once; none where it can't (full screen) or Karaoke Style is off there (upright) */
  opened?: Opened
}

/**
 * How far past its two ends the rows' floor goes on the way from one place to the next, in px. Read from each layout as
 * it is about to be painted (a ResizeObserver runs between layout and paint). The first layout at the new size is always
 * among them, and a floor sent past an end is there or eases on from there, so the count doesn't depend on speed
 */
const floorDetour = async (
  page: Page,
  change: (page: Page) => Promise<void>
): Promise<number> => {
  const watch = await page.evaluateHandle(() => {
    const places: number[] = []
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
    const read = () => {
      const layer = document.querySelector('[data-lyric-layer]')
      const floor = document.querySelector('[data-lyric-floor]')
      if (layer && floor) {
        places.push(
          floor.getBoundingClientRect().bottom -
            layer.getBoundingClientRect().top
        )
      }
    }
    read()
    const painted = new ResizeObserver(read)
    const area = document.querySelector('[data-lyric-rows-area]')
    // The floor's own box, the docked place and the spacer under them: a floor that moves resizes one of them
    for (const box of [
      ...(area?.querySelectorAll('[data-lyric-floor], [data-docked-slot]') ??
        []),
      area?.querySelector('.player-lyrics-overlay')?.nextElementSibling,
    ]) {
      if (box) {
        painted.observe(box)
      }
    }
    return {
      stop: () => {
        read()
        painted.disconnect()
        return places
      },
    }
  })
  await change(page)
  await rested(page)
  const places = await watch.evaluate((w) => w.stop())
  await watch.dispose()
  const ends = [places[0], places.at(-1) ?? places[0]]
  return Math.max(
    Math.min(...ends) - Math.min(...places),
    Math.max(...places) - Math.max(...ends)
  )
}

const fullScreen = async (page: Page, on: boolean) => {
  await page.keyboard.press('f')
  await page.waitForFunction(
    (full) => (document.fullscreenElement !== null) === full,
    on,
    { timeout: 5000 }
  )
}

const changesOn = (surface: Surface, page: Page): Change[] => {
  const size = page.viewportSize()
  if (size === null) {
    throw new Error('the page has no viewport size')
  }
  const { height, width } = size
  const smaller = { height: 700, width: 1100 }
  const changes: Change[] = [
    {
      back: async () => {
        await page.setViewportSize({ height, width })
      },
      name: surface.kind === 'desktop' ? 'a smaller window' : 'a turn upright',
      ...(surface.kind === 'desktop' && { opened: { size: smaller } }),
      there: async () => {
        await page.setViewportSize(
          surface.kind === 'desktop'
            ? smaller
            : { height: width, width: height }
        )
      },
    },
    {
      back: async () => {
        await setElsewhere(page, SIZE_KEY, null)
      },
      name: LARGEST,
      opened: { prefs: { [SIZE_KEY]: '1.1' } },
      there: async () => {
        await setElsewhere(page, SIZE_KEY, '1.1')
      },
    },
  ]
  if (surface.kind === 'desktop') {
    changes.push({
      back: async () => {
        await fullScreen(page, false)
      },
      name: 'full screen',
      there: async () => {
        await fullScreen(page, true)
      },
    })
  }
  return changes
}

/** Presses one of the player's own controls from inside the page: no pointer, so no hover to undo */
const press = async (page: Page, label: string) => {
  await page.evaluate((name) => {
    // A button by its label, a switch by the words it is labelled with
    const button = [
      ...document.querySelectorAll<HTMLElement>(
        'button[aria-label], [role=switch]'
      ),
    ].find((b) => (b.ariaLabel ?? b.firstElementChild?.textContent) === name)
    if (!button) {
      throw new Error(`no ${name} control on the player`)
    }
    button.click()
  }, label)
  await rested(page)
}

/** The rows' and the translation's own drawn lines, in the page; null where the translation is docked */
const overlapNow = async (page: Page): Promise<string | null> =>
  await page.evaluate(() => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
    const spanOf = (selector: string) => {
      const boxes = [...document.querySelectorAll(selector)]
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.height > 0)
      return {
        bottom: Math.round(Math.max(...boxes.map((box) => box.bottom))),
        top: Math.round(Math.min(...boxes.map((box) => box.top))),
      }
    }
    const rows = spanOf('[data-lyric-rows-area] [data-lyric-row] p')
    const own = spanOf('[data-lyric-translation] p')
    return own.top < rows.bottom && own.bottom > rows.top
      ? `the translation at ${own.top}-${own.bottom}px, the rows at ${rows.top}-${rows.bottom}px`
      : null
  })

/**
 * The rows moved onto the translation on its own by a place that arrives from elsewhere, nothing resized: what is still
 * over what once they rest, if anything
 */
const movedOver = async (
  visit: (prefs: Record<string, string>) => ReturnType<typeof karaokePage>
): Promise<string | null> => {
  const { page, close } = await visit({
    ...KARAOKE,
    lyricsAnchor: '1',
    lyricsTranslationAnchor: '0.3',
    lyricsTranslationDocked: 'false',
  })
  try {
    await setElsewhere(page, 'lyricsAnchor', '0.4')
    await rested(page)
    return await overlapNow(page)
  } finally {
    await close()
  }
}

/**
 * The first of the rows' places at which the translation, with no room beside them, never settles between docked and on
 * its own, if any. Judged by rest and by writes, not by time: an undock and a dock in one commit leave no trace in a frame
 */
const swingAt = async (
  visit: (prefs: Record<string, string>) => ReturnType<typeof karaokePage>
): Promise<{ note: string | null; docked: number }> => {
  const { page, close } = await visit({
    ...KARAOKE,
    [SIZE_KEY]: '1.1',
    lyricsAnchor: '0.2',
    lyricsTranslationAnchor: '0.5',
    lyricsTranslationDocked: 'false',
  })
  try {
    await page.evaluate(() => {
      window.__dockWrites = 0
      const area = document.querySelector('[data-lyric-rows-area]')
      if (area === null) {
        throw new Error('no rows on the player')
      }
      new MutationObserver((records) => {
        window.__dockWrites = (window.__dockWrites ?? 0) + records.length
      }).observe(area, { attributeFilter: ['data-docked'] })
    })
    let docked = 0
    let own = '0.5'
    for (const place of TIGHT_PLACES) {
      /* oxlint-disable eslint/no-await-in-loop -- one place at a time, on one page */
      await page.evaluate(() => {
        window.__dockWrites = 0
      })
      await setElsewhere(page, 'lyricsAnchor', place)
      // Another saved place of its own, so it is worked out from nothing, as in a song just opened: once docked, it stays
      // so while only the rows move
      own = own === '0.5' ? '0.52' : '0.5'
      await setElsewhere(page, 'lyricsTranslationAnchor', own)
      const still = await rested(page)
      const written = await page.evaluate(() => window.__dockWrites ?? 0)
      if (!still || written > DOCK_WRITES) {
        return {
          docked,
          note: `with the rows' place at ${place}, the translation was docked and taken off ${written} times${still ? '' : ', and never came to rest'}`,
        }
      }
      const at = await translationAt(page)
      docked += at?.docked === true ? 1 : 0
      /* oxlint-enable eslint/no-await-in-loop */
    }
    return { docked, note: null }
  } finally {
    await close()
  }
}

const placeAudit = async (
  surface: Surface,
  url: string,
  shot: string
): Promise<{ samples: Sample[]; errors: string[] }> => {
  const notes: string[] = []
  const values = {
    dockSwings: 0,
    floorDetours: 0,
    leftOver: 0,
    openMoves: 0,
    placeWrites: 0,
    placesLost: 0,
    roundTrips: 0,
    translationLost: 0,
  }
  const wrote = (
    kase: string,
    when: string,
    before: Record<string, string | null>,
    after: Record<string, string | null>
  ): boolean => {
    const found = writes(before, after)
    if (found.length > 0) {
      notes.push(`${kase}: ${when} saved ${found.join(', ')}`)
    }
    return found.length > 0
  }
  const at = `${url}?t=${PLAYER_LINE_SEC}`
  let fontsLate = 0
  const visit = async (
    kase: string,
    prefs: Record<string, string>,
    { from = at, size }: { from?: string; size?: Opened['size'] } = {}
  ) =>
    await karaokePage(surface, from, { prefs, size }, (waitedMs) => {
      fontsLate += 1
      notes.push(
        `${kase}: opened again, a font still to come ${(waitedMs / 1000).toFixed(1)}s after the lyrics were laid out`
      )
    })

  // The translation on its own is held to where a page opened that way draws it: this page before any change, or one
  // opened at the change. Docked it hangs from the rows' floor, which `placesLost` holds
  const translationJudge = async (
    page: Page,
    seeds: Record<string, string>
  ) => {
    const home = await translationAt(page)
    const openedAt = async (name: string, { prefs, size }: Opened) => {
      const { page: fresh, close } = await visit(
        `own, opened at ${name}`,
        { ...seeds, ...prefs },
        { size }
      )
      try {
        return await translationAt(fresh)
      } finally {
        await close()
      }
    }
    return async ({ name, opened }: Change, way: 'there' | 'back') => {
      if (way === 'there' && !opened) {
        return
      }
      const now = await translationAt(page)
      const wanted =
        way === 'there' && opened ? await openedAt(name, opened) : home
      if (!samePlace(now, wanted, way === 'there' ? FIT_PX : MOVED_PX)) {
        values.translationLost += 1
        notes.push(
          `own: ${way === 'there' ? 'at' : 'back from'} ${name}, the translation stood ${placeText(now)}; a page opened that way has it ${placeText(wanted)}`
        )
      }
    }
  }

  const judgeFloor = async (page: Page, changes: Change[]) => {
    const largest = changes.find((change) => change.name === LARGEST)
    for (const way of ['there', 'back'] as const) {
      const px = largest
        ? // oxlint-disable-next-line eslint/no-await-in-loop -- there, then back
          await floorDetour(page, largest[way])
        : 0
      if (px > MOVED_PX) {
        values.floorDetours += 1
        notes.push(
          `docked: ${way === 'there' ? 'to' : 'back from'} ${LARGEST}, the rows' floor went ${px.toFixed(1)}px past where it was and where it came to rest`
        )
      }
    }
  }

  const screens = async (kase: string, prefs: Record<string, string>) => {
    const seeds = { ...KARAOKE, ...prefs }
    const { page, close } = await visit(kase, seeds)
    try {
      const asked = Object.fromEntries(
        PLACE_KEYS.map((key) => [key, prefs[key] ?? null])
      )
      let saved = await savedPlace(page)
      if (wrote(kase, 'opening the song', asked, saved)) {
        values.placeWrites += 1
      }
      const opening = await page.evaluate(() => window.__opening)
      for (const what of ['rows', 'translation'] as const) {
        const px = opening?.[what] ?? 0
        if (px > MOVED_PX) {
          values.openMoves += 1
          notes.push(
            `${kase}: the ${what} moved ${px.toFixed(1)}px after their first frame`
          )
        }
      }
      if (kase === 'own') {
        await page.screenshot({ path: shot })
      }
      const changes = changesOn(surface, page)
      const judge =
        kase === 'own' ? await translationJudge(page, seeds) : undefined
      for (const change of changes) {
        /* oxlint-disable eslint/no-await-in-loop -- one change at a time, on one page */
        const before = await floorAt(page)
        const saves: boolean[] = []
        for (const way of ['there', 'back'] as const) {
          await change[way](page)
          await rested(page)
          const now = await savedPlace(page)
          saves.push(
            wrote(
              kase,
              `${change.name}${way === 'back' ? ', left again,' : ''}`,
              saved,
              now
            )
          )
          saved = now
          await judge?.(change, way)
        }
        // There and back count once: a correction made in steps lands on one way or on both, from run to run
        if (saves.includes(true)) {
          values.placeWrites += 1
        }
        const after = await floorAt(page)
        const lost =
          before === null || after === null
            ? Number.POSITIVE_INFINITY
            : Math.abs(after - before)
        if (lost > MOVED_PX) {
          values.placesLost += 1
          notes.push(
            `${kase}: back from ${change.name}, the rows' floor stood at ${after?.toFixed(1)}px, ${before?.toFixed(1)}px before`
          )
        }
        /* oxlint-enable eslint/no-await-in-loop */
      }
      if (kase === 'docked') {
        await judgeFloor(page, changes)
      }
    } finally {
      await close()
    }
  }

  await screens('docked', {
    lyricsAnchor: '0.97',
    lyricsTranslationDocked: 'true',
    // Desktop: Theater with Karaoke Style on in Theater only, so full screen turns it off by itself and back
    ...(surface.kind === 'desktop' && {
      lyricsTwoLines: JSON.stringify({ default: false, theater: true }),
      playerWatchLayout: JSON.stringify('theater'),
    }),
  })
  await screens('own', {
    lyricsAnchor: '0.9',
    lyricsTranslationAnchor: '0.9',
    lyricsTranslationDocked: 'false',
  })

  {
    const prefs = { lyricsTranslationDocked: 'true' }
    const { page, close } = await visit(
      'shared',
      { ...KARAOKE, ...prefs },
      { from: `${at}&style=${SHARED_STYLE}` }
    )
    try {
      const asked = Object.fromEntries(
        PLACE_KEYS.map((key) => [
          key,
          key in prefs ? prefs.lyricsTranslationDocked : null,
        ])
      )
      if (wrote('shared', 'opening the link', asked, await savedPlace(page))) {
        values.placeWrites += 1
      }
    } finally {
      await close()
    }
  }

  const over = await movedOver(async (prefs) => await visit('moved', prefs))
  if (over !== null) {
    values.leftOver = 1
    notes.push(`moved: the rows came to rest over the translation: ${over}`)
  }

  const swing = await swingAt(
    async (prefs) =>
      await visit('squeezed', prefs, {
        from: `${url}?t=${TIGHT_SEC}`,
        ...(surface.kind === 'desktop' && { size: TIGHT_SIZE }),
      })
  )
  if (swing.note !== null) {
    values.dockSwings = 1
    notes.push(`squeezed: ${swing.note}`)
  } else if (swing.docked === 0) {
    // Room beside the rows at every place: nothing was judged
    throw new Error(
      'squeezed: the translation on its own was never drawn docked'
    )
  }

  for (const anchor of ['0.5', null]) {
    /* oxlint-disable eslint/no-await-in-loop -- one page at a time */
    const kase = anchor === null ? 'pressed, never moved' : 'pressed'
    const { page, close } = await visit(kase, {
      ...KARAOKE,
      ...(anchor === null ? {} : { lyricsAnchor: anchor }),
    })
    try {
      let before = await savedPlace(page)
      await press(page, 'Lyrics Style')
      for (const control of ['Translations', 'Karaoke Style']) {
        for (let times = 0; times < 4; times += 1) {
          await press(page, control)
        }
        const after = await savedPlace(page)
        const found = writes(before, after)
        before = after
        if (found.length > 0) {
          values.roundTrips += 1
          notes.push(
            `${kase}: ${control} off and on twice left ${found.join(', ')}`
          )
        }
      }
    } finally {
      await close()
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }
  return { errors: [], samples: [{ notes, values: { ...values, fontsLate } }] }
}

/** Whether the lyrics' saved place stays the listener's in one view */
export const lyricPlaceAudit =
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
            errors: [`lyric place audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        placeAudit(
          surface,
          `${ctx.origin}/v/${PLAYER_SONG}`,
          path.join(ctx.artifactDir, 'screen.png')
        ).catch((error: unknown) => ({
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

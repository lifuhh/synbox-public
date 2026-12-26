// Home's two long lists, the Recommendations row (every song three times over, so it can loop) and the Top 100: how
// many elements Home is made of, and whether a card or a row is ever on screen without its picture and title.
//
// The two pull against each other. Everything that touches the whole page (Home built or shown again, a font that
// arrives) costs in proportion to what is built, so Home should build only what is near the screen; and a list that
// does that shows an empty card when it falls behind a fast hand. In December 2026 Home had 2,500 elements, 2,200 of
// them in these two lists.
//
// Each hand is as rough as the list meets: the row flicked again and again, the charts flung, their scroll bar thrown
// from end to end, focus moving from song to song, and Home come back to. The scroll is set in a task, as a browser
// does it before a frame, so the page hears of it before that frame is drawn. A picture still loading is not blank
// here: that is the network's.

import type { Page } from 'playwright'

import { mark, open } from '../engines/browser'
import type { BenchContext, Sample, Surface } from '../types'

const LIMIT_MS = 90_000

// In the page: every frame until `stop`, the cards and rows on screen without a picture or a title, by list
const watch = () => {
  const lists = [
    { item: '[data-bench=carousel-slide]', name: 'row' },
    { item: '[data-bench=charts-row]', name: 'charts' },
  ]
  const seen = { blank: {} as Record<string, number>, frames: 0, items: 0 }
  let on = true
  const tick = () => {
    if (!on) {
      return
    }
    seen.frames += 1
    for (const { item, name } of lists) {
      const items = document.querySelectorAll<HTMLElement>(item)
      let box = items[0]?.parentElement ?? null
      while (
        box !== null &&
        !['auto', 'scroll'].includes(getComputedStyle(box).overflowX)
      ) {
        box = box.parentElement
      }
      const view = box?.getBoundingClientRect()
      for (const one of view === undefined ? [] : items) {
        const at = one.getBoundingClientRect()
        const shown =
          view !== undefined &&
          at.width > 0 &&
          at.right > Math.max(view.left, 0) + 1 &&
          at.left < Math.min(view.right, innerWidth) - 1 &&
          at.bottom > Math.max(view.top, 0) + 1 &&
          at.top < Math.min(view.bottom, innerHeight) - 1
        if (shown) {
          seen.items += 1
          if (
            one.querySelector('img') === null ||
            (one.textContent ?? '').trim() === ''
          ) {
            seen.blank[name] = (seen.blank[name] ?? 0) + 1
          }
        }
      }
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  window.__homeLists = () => {
    on = false
    return seen
  }
}

declare global {
  interface Window {
    __homeLists?: () => {
      blank: Record<string, number>
      frames: number
      items: number
    }
  }
}

// The charts' own scroller, moved by `path` (0 to 1 of its length), one step a frame
const scrollCharts = async (page: Page, path: number[]) => {
  await page.evaluate(async (places) => {
    let box = document.querySelector('[data-bench=charts-row]')?.parentElement
    while (box && getComputedStyle(box).overflowY !== 'auto') {
      box = box.parentElement
    }
    if (!box) {
      throw new Error('the charts have no scroller')
    }
    for (const place of places) {
      // oxlint-disable-next-line promise/avoid-new, no-await-in-loop -- one place a frame
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          setTimeout(resolve, 0)
        })
      })
      box.scrollTop = place * (box.scrollHeight - box.clientHeight)
    }
  }, path)
}

const flickRow = async (page: Page, direction: 1 | -1) => {
  const box = await page.locator('[data-bench=carousel]').boundingBox()
  if (box === null) {
    throw new Error('no Recommendations row')
  }
  const y = box.y + box.height / 3
  const middle = box.x + box.width / 2
  const reach = Math.min(box.width * 0.4, 300)
  await page.mouse.move(middle + direction * reach, y)
  await page.mouse.down()
  await page.mouse.move(middle, y, { steps: 2 })
  await page.mouse.move(middle - direction * reach, y, { steps: 2 })
  await page.mouse.up()
}

// Song by song as a held Tab key goes, then to the last one (Shift+Tab into the list) and the first
const focusAlong = async (page: Page, selector: string, songs: number) => {
  await page.evaluate(
    async ({ from, much }) => {
      const links = [...document.querySelectorAll<HTMLElement>(from)]
      const path = [...links.slice(0, much), links.at(-1), links[0]]
      for (const link of path) {
        link?.focus()
        // oxlint-disable-next-line promise/avoid-new, no-await-in-loop -- as fast as a held key repeats
        await new Promise((resolve) => {
          setTimeout(resolve, 33)
        })
      }
    },
    { from: selector, much: songs }
  )
}

const run = async (origin: string, surface: Surface): Promise<Sample> => {
  const { page, close } = await open(surface)
  try {
    await page.goto(`${origin}/`, { waitUntil: 'load' })
    await mark(page, 'carousel-slide')
    await mark(page, 'charts-done')
    await mark(page, 'gallery-tile')
    await page.locator('[data-bench=charts]').scrollIntoViewIfNeeded()
    const within = async (selector: string) =>
      await page.locator(`${selector} *`).count()
    const elements = await within('[data-refresh-page]')

    const notes = [
      `elements: ${elements} in Home: the row ${await within('[data-bench=carousel]')}, the charts ${await within('[data-bench=charts]')}, the gallery ${await within('[data-bench=gallery]')}`,
    ]
    let blankSongs = 0
    let frames = 0
    const during = async (hand: string, move: () => Promise<void>) => {
      await page.evaluate(watch)
      await move()
      const seen = await page.evaluate(() => window.__homeLists?.())
      if (seen === undefined || seen.items === 0) {
        throw new Error(`no sample: no song on screen during ${hand}`)
      }
      frames += seen.frames
      for (const [list, songs] of Object.entries(seen.blank)) {
        blankSongs += songs
        notes.push(
          `blankSongs: ${songs} in ${list === 'row' ? 'the Recommendations row' : 'the charts'} over ${seen.frames} frames, ${hand}`
        )
      }
    }

    // 3 px a millisecond, as fast as a flick; then the scroll bar thrown about
    const fling = Array.from({ length: 90 }, (_, at) => at / 89)
    await during('the charts flung to their end and back', async () => {
      await scrollCharts(page, [...fling, ...fling.toReversed()])
    })
    await during('the charts’ scroll bar dragged', async () => {
      await scrollCharts(page, [0.2, 0.7, 1, 0.5, 0.05, 0.9, 0.3, 1, 0, 0.6, 0])
    })
    await during('focus moving down the charts', async () => {
      await focusAlong(page, '[data-bench=charts-row]', 40)
    })
    await page.locator('[data-bench=carousel]').scrollIntoViewIfNeeded()
    await during('the row flicked three times on, then back', async () => {
      for (const direction of [1, 1, 1, -1, -1] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one flick after another, each catching the last
        await flickRow(page, direction)
        // oxlint-disable-next-line no-await-in-loop -- as above
        await page.waitForTimeout(250)
      }
      await page.waitForTimeout(1200)
    })
    await during('focus moving along the row', async () => {
      await focusAlong(
        page,
        '[data-bench=carousel-slide]:not([aria-hidden])',
        20
      )
    })
    await page.evaluate(() => {
      history.pushState(null, '', '/about')
      dispatchEvent(new PopStateEvent('popstate'))
    })
    await page.waitForSelector('[data-bench=carousel]', { state: 'hidden' })
    await during('Home come back to', async () => {
      await page.goBack()
      await page.waitForSelector('[data-bench=charts-row]')
      await page.waitForTimeout(600)
    })
    return { notes, values: { blankSongs, elements, frames } }
  } finally {
    await close()
  }
}

/** Home's size, and songs on screen without their picture or title however fast the lists are moved */
export const homeListsAudit =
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
            errors: [`home lists audit stuck for ${LIMIT_MS / 1000}s`],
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

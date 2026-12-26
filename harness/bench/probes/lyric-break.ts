// Karaoke Style across a break in the singing, played against a stand-in for YouTube's player (engines/fake-youtube.ts:
// a headless browser can't hold the real one at a second of the song). The rows' size and places are read off an unseen
// copy of every line of the song; built anew as singing resumes, it holds the frame the first line should come in on
// (142ms in the installed app's view, 2026-12-26). Counted, not timed, so a busy machine can't fail it:
// - `rebuilds`: resumes, of two, after which that copy is a new element;
// - `leftInBreak`: breaks in which a lyric is still drawn, or its block still takes a press.

import type { Page } from 'playwright'

import { open } from '../engines/browser'
import { fakeYouTube } from '../engines/fake-youtube'
import type { BenchContext, Sample, Surface } from '../types'
import { PLAYER_SONG } from './layout'

/** The song's break, 85.2 to 95.7s: a second inside it, one just before it ends, and one in the line before it */
const IN_BREAK_SEC = 90
const RESUME_SEC = 95
const LINE_SEC = 80
/** The stand-in's songs are all this long (engines/fake-youtube.ts) */
const SONG_SEC = 200
const RESUMES = 2
const LIMIT_MS = 15_000

const seek = async (page: Page, sec: number) => {
  await page.evaluate((left) => {
    window.__yt.nearEnd(left)
  }, SONG_SEC - sec)
}
/** Waits until the rows show a line, or none */
const lineShown = async (page: Page, shown: boolean) => {
  await page
    .waitForFunction(
      (want) =>
        window.__yt.state()?.playing === true &&
        document.querySelectorAll('[data-lyric-row]').length > 0 === want,
      shown,
      { polling: 50, timeout: LIMIT_MS }
    )
    .catch(() => {
      throw new Error(
        `${shown ? 'a line' : 'the break'} never came within ${LIMIT_MS / 1000}s`
      )
    })
}

/** What of the lyrics is still on the stage: the lines drawn, and blocks that take a press */
const leftOnStage = async (page: Page): Promise<string[]> =>
  await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '[data-lyric-layer] p, [data-lyric-layer] [data-lyrics-style-toggle]'
      ),
    ]
      .filter(
        (element) =>
          element.checkVisibility({ visibilityProperty: true }) &&
          element.getBoundingClientRect().height > 0
      )
      .map((element) =>
        element.localName === 'p'
          ? 'a line drawn'
          : 'a block that takes a press'
      )
  )

/** Whether the unseen copy is the one marked before the break; marks it for the next */
const sameCopy = async (page: Page): Promise<boolean> =>
  await page.evaluate(() => {
    const copy = document.querySelector<HTMLElement>('[data-docked-reserve]')
    if (copy === null) {
      throw new Error('no unseen copy of the song under the rows')
    }
    const same = copy.dataset.benchSeen !== undefined
    copy.dataset.benchSeen = ''
    return same
  })

const breakAudit = async (
  surface: Surface,
  origin: string
): Promise<Sample> => {
  const notes: string[] = []
  const values = { leftInBreak: 0, rebuilds: 0 }
  const { context, page, close } = await open(surface)
  try {
    await fakeYouTube(page)
    await context.addInitScript(() => {
      localStorage.setItem('lyricsShowTranslation', 'true')
      localStorage.setItem(
        'lyricsTwoLines',
        JSON.stringify({ default: true, theater: true })
      )
    })
    await page.goto(`${origin}/v/${PLAYER_SONG}?t=${LINE_SEC}`, {
      waitUntil: 'commit',
    })
    await page.waitForFunction(() => window.__yt.state() !== null)
    await lineShown(page, true)
    await sameCopy(page)
    for (let at = 1; at <= RESUMES; at += 1) {
      /* oxlint-disable eslint/no-await-in-loop -- one break at a time, on one page */
      await seek(page, IN_BREAK_SEC)
      await lineShown(page, false)
      const left = await leftOnStage(page)
      if (left.length > 0) {
        values.leftInBreak += 1
        notes.push(`break ${at}: ${left.join(', ')}`)
      }
      await seek(page, RESUME_SEC)
      await lineShown(page, true)
      if (!(await sameCopy(page))) {
        values.rebuilds += 1
        notes.push(`resume ${at}: every line of the song was laid out anew`)
      }
      /* oxlint-enable eslint/no-await-in-loop */
    }
    return { notes, values }
  } finally {
    await close()
  }
}

/** Whether Karaoke Style's rows are kept, unseen, through a break in one view */
export const lyricBreakAudit =
  (surface: Surface) =>
  async (ctx: BenchContext): Promise<{ samples: Sample[]; errors: string[] }> =>
    await breakAudit(surface, ctx.origin)
      .then((sample) => ({ errors: [], samples: [sample] }))
      .catch((error: unknown) => ({
        errors: [
          (error instanceof Error ? error.message : String(error)).split(
            '\n'
          )[0],
        ],
        samples: [],
      }))

import { expect, test } from 'vite-plus/test'

import { measuredDrag } from './drag-perf'
import type { DragRecord } from './drag-perf'

const BUDGET = { blockedMs: 10, slowFrames: 8, workFits: 500 }
const MOVES = 120

// A drag of MOVES moves whose frames are `slow` gaps of 83ms among 60Hz ones; `stalled`: an idle watch saw a 120ms gap;
// `did`: what the main thread worked in each slow one, in ms on a fast and on a slow core, and in million instructions
const drag = (
  slow: number,
  stalled = false,
  did?: { fast: number; slow: number; work: number }
): DragRecord => ({
  frames: [
    ...Array.from({ length: slow }, () => ({
      gap: 83,
      ...(did && {
        cores: {
          fast: did.fast,
          fastInstructions: did.work * 1e6,
          slow: did.slow,
          slowInstructions: 0,
        },
      }),
    })),
    ...Array.from({ length: MOVES }, () => ({ gap: 16.7 })),
  ],
  idleGaps: [16.7, stalled ? 120 : 16.7],
  moves: MOVES,
})

const run = async (records: DragRecord[]) => {
  const queue = [...records]
  return await measuredDrag(
    // oxlint-disable-next-line typescript/require-await -- run() is async in the audit
    async () => queue.shift() ?? drag(0),
    BUDGET,
    [],
    'case'
  )
}

test('a drag over budget under load passes on an attempt within budget, and one over on every attempt fails', async () => {
  // 2026-11-27, desktop Chrome beside another session's test run: 10 slow frames, idle watches clean
  expect(await run([drag(10), drag(1)])).toMatchObject({
    redos: 1,
    slowFrames: 1,
    verdict: 'fine',
  })
  // The regression the audit was written for is slow on every attempt: the least blocked attempt is the verdict
  expect(await run([drag(57), drag(40), drag(50)])).toMatchObject({
    slowFrames: 40,
    verdict: 'over',
  })
  expect(await run([drag(57, true), drag(40, true), drag(50, true)])).toBe(null)
})

test("a drag is judged by the page's own work, and an undecided one is run again, never passed", async () => {
  // The thread waited for a processor: late on the wall, little work
  const waited = drag(57, false, { fast: 12, slow: 0, work: 160 })
  expect(await run([waited])).toMatchObject({
    lateFrames: 57,
    redos: 0,
    slowFrames: 0,
    verdict: 'fine',
  })
  // The page's own work: over at once, with no second attempt to pass on, whatever its instructions
  expect(
    await run([drag(57, false, { fast: 70, slow: 0, work: 900 }), drag(0)])
  ).toMatchObject({ redos: 0, slowFrames: 57, verdict: 'over' })
  // Slow cores: 475M instructions a move are known to fit the budget, 903M are not
  expect(
    await run([drag(57, false, { fast: 20, slow: 60, work: 1000 })])
  ).toMatchObject({ redos: 0, verdict: 'fine', work: 475 })
  expect(
    await run([drag(57, false, { fast: 20, slow: 60, work: 1900 }), drag(0)])
  ).toMatchObject({ redos: 0, verdict: 'over', work: 903 })
  // check-2026-12-26T10-34-49: 14% of its time on slow cores, no more work than ever, just over budget by its time
  expect(
    await run([drag(12, false, { fast: 60, slow: 10, work: 4000 })])
  ).toMatchObject({ verdict: 'fine' })
  // More work than that, and 18ms of it or 58
  const either = drag(57, false, { fast: 0, slow: 72, work: 1900 })
  expect(await run([either, waited])).toMatchObject({
    redos: 1,
    verdict: 'fine',
  })
  expect(await run([either, either, either])).toBe(null)
})

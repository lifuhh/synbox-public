// How long a page's main thread really worked, from the counters macOS keeps for every thread: its processor time on the
// fast (performance) cores and on the slow (efficiency) ones. A clock on the wall reads other jobs' load as the page's
// work twice over: the thread waits for a core, and the core it gets may be a slow one.

import type { CDPSession, Page } from 'playwright'

export interface Thread {
  pid: number
  tid: number
}

/** A thread's counters since it started, at `t` (ms since 1970) */
export interface ThreadSample {
  t: number
  /** Processor time in ms on the fast cores, and on the slow ones */
  fast: number
  slow: number
  fastInstructions: number
  slowInstructions: number
}

const MARK = 'thread-clock'

/** The page's main thread (Chromium): a short trace of one mark names it */
export const mainThreadOf = async (
  page: Page,
  cdp: CDPSession
): Promise<Thread | null> => {
  let thread: Thread | null = null
  const collect = ({ value }: { value: object[] }) => {
    for (const event of value) {
      if (
        'name' in event &&
        event.name === MARK &&
        'pid' in event &&
        typeof event.pid === 'number' &&
        'tid' in event &&
        typeof event.tid === 'number'
      ) {
        thread = { pid: event.pid, tid: event.tid }
      }
    }
  }
  cdp.on('Tracing.dataCollected', collect)
  await cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['blink.user_timing'] },
    transferMode: 'ReportEvents',
  })
  await page.evaluate((name) => performance.mark(name).name, MARK)
  // oxlint-disable-next-line promise/avoid-new -- the browser's one event as a promise
  const done = new Promise<void>((resolve) => {
    cdp.once('Tracing.tracingComplete', () => {
      resolve()
    })
  })
  await cdp.send('Tracing.end')
  await done
  cdp.off('Tracing.dataCollected', collect)
  return thread
}

export interface ThreadClock {
  /** The samples since the last read */
  read: () => Promise<ThreadSample[]>
  stop: () => void
}

/** Samples a thread's counters until stopped */
export const watchThread = (thread: Thread): ThreadClock => {
  const worker = new Worker(
    new URL('thread-clock-worker.ts', import.meta.url).href
  )
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- to a worker, which has no origin
  worker.postMessage(thread)
  return {
    read: async () =>
      // oxlint-disable-next-line promise/avoid-new -- the sampler's one answer
      await new Promise<ThreadSample[]>((resolve) => {
        worker.addEventListener(
          'message',
          ({ data }: MessageEvent<ThreadSample[]>) => {
            resolve(data)
          },
          { once: true }
        )
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- to a worker, which has no origin
        worker.postMessage(null)
      }),
    stop: () => {
      worker.terminate()
    },
  }
}

/** The counters at `t`, between the samples either side of it */
const countersAt = (
  samples: ThreadSample[],
  t: number
): ThreadSample | null => {
  const next = samples.findIndex((s) => s.t >= t)
  const after = samples[next]
  const before = samples[next - 1]
  if (after === undefined || before === undefined) {
    return null
  }
  const share = (t - before.t) / (after.t - before.t)
  const between = (
    key: 'fast' | 'fastInstructions' | 'slow' | 'slowInstructions'
  ) => before[key] + (after[key] - before[key]) * share
  return {
    fast: between('fast'),
    fastInstructions: between('fastInstructions'),
    slow: between('slow'),
    slowInstructions: between('slowInstructions'),
    t,
  }
}

/** What the thread did between two times (ms since 1970); null where the samples don't cover them */
export const workBetween = (
  samples: ThreadSample[],
  from: number,
  to: number
): Omit<ThreadSample, 't'> | null => {
  const a = countersAt(samples, from)
  const b = countersAt(samples, to)
  return a === null || b === null
    ? null
    : {
        fast: b.fast - a.fast,
        fastInstructions: b.fastInstructions - a.fastInstructions,
        slow: b.slow - a.slow,
        slowInstructions: b.slowInstructions - a.slowInstructions,
      }
}

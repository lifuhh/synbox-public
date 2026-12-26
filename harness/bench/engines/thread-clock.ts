// How long a page's main thread really worked, from the counters macOS keeps for every thread: its processor time on the
// fast (performance) cores and on the slow (efficiency) ones. A clock on the wall reads other jobs' load as the page's
// work twice over: the thread waits for a core, and the core it gets may be a slow one.

import { execFileSync } from 'node:child_process'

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

/** What a thread did between two times */
export type CoreTime = Omit<ThreadSample, 't'>

/** What a ms on a slow core is worth of one on a fast core (Apple M3 Pro, 2026-12-26): Home's own frames ran 3.0
 * million instructions a ms there against 11.5, 0.26; plain arithmetic, which waits for no memory, 0.65 to 0.78 */
const SLOW_LEAST = 0.25
const SLOW_MOST = 0.8

/**
 * What work done in `wall` ms would have taken on a fast core: a slow one does SLOW_LEAST to SLOW_MOST of a fast one's
 * work in the same time, by the kind of work. Without processor times all of `wall` is the page's
 */
export const workRange = (
  cores: Pick<CoreTime, 'fast' | 'slow'> | undefined,
  wall: number
): { least: number; most: number } => {
  const at = (slow: number) =>
    cores === undefined ? wall : Math.min(wall, cores.fast + cores.slow * slow)
  return { least: at(SLOW_LEAST), most: at(SLOW_MOST) }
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

/** Work the page is asked for, in steps of arithmetic, each at least one instruction, and the rounds it is asked in */
const STEPS = 5_000_000
const ROUNDS = [true, false, true, true, false, false, true, false]
/** A thread's quietest working round is this many times its busiest resting one */
const WORK_TO_REST = 3

/** A helper of the page's (its compiler) works in step with it, at a fraction of this share of its work */
const HELPER = 0.2

/**
 * The one thread that worked in the rounds the page was asked to and rested in the others, by its place in the list;
 * null when none did, or two did about as much
 */
export const threadInStep = (
  /** Each thread's instructions, round by round; null where it was gone */
  rounds: (number | null)[][],
  works: boolean[]
): number | null => {
  const inStep = rounds
    .map((done, i) => {
      const of = (worked: boolean) =>
        done.filter((_, round) => works[round] === worked).map((n) => n ?? 0)
      return { i, least: Math.min(...of(true)), most: Math.max(...of(false)) }
    })
    .filter((t) => t.least >= STEPS && t.least > WORK_TO_REST * t.most)
    .toSorted((x, y) => y.least - x.least)
  const [first, second] = inStep
  return first === undefined ||
    (second !== undefined && second.least > HELPER * first.least)
    ? null
    : first.i
}

/**
 * The page's main thread (WebKit, which has no trace to name it): the one thread of the machine's WebKit content
 * processes that works when the page is asked to and rests, for as long, when it isn't. Another session's page may be
 * busy throughout, or idle, but not in step
 */
export const mainThreadByWork = async (page: Page): Promise<Thread | null> => {
  const { readThread, threadsOf } = await import('./thread-counters')
  const threads = execFileSync('ps', ['-axo', 'pid=,comm='], {
    encoding: 'utf-8',
  })
    .split('\n')
    .filter((line) => line.includes('com.apple.WebKit.WebContent'))
    .flatMap((line) => threadsOf(Number(line.trim().split(' ')[0])))
  const read = () =>
    threads.map((thread) => {
      const now = readThread(thread)
      return now === null ? null : now.fastInstructions + now.slowInstructions
    })
  const rounds: (number | null)[][] = threads.map(() => [])
  let tookMs = 0
  for (const works of ROUNDS) {
    const before = read()
    const start = performance.now()
    if (works) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one round after the other
      await page.evaluate((steps) => {
        let x = 1
        for (let i = 0; i < steps; i += 1) {
          x = Math.trunc(Math.imul(x, 1_103_515_245) + 12_345)
        }
        return x
      }, STEPS)
      tookMs = performance.now() - start
    } else {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one round after the other
      await page.waitForTimeout(tookMs)
    }
    for (const [i, now] of read().entries()) {
      const from = before[i] ?? null
      rounds[i]?.push(now === null || from === null ? null : now - from)
    }
  }
  const found = threadInStep(rounds, ROUNDS)
  return found === null ? null : (threads[found] ?? null)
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
): CoreTime | null => {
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

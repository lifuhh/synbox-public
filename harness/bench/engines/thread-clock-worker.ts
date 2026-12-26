// thread-clock.ts's sampler, a thread of its own so that nothing the bench does delays a sample. Told `{ pid, tid }`,
// it reads that thread's counters every ms or so; told `null`, it posts the samples since it last did

import { dlopen, FFIType, ptr } from 'bun:ffi'

import type { Thread, ThreadSample } from './thread-clock'

/** proc_pidinfo's per-thread counters (macOS 13 on): five numbers for each kind of core, the fast one first */
const PROC_PIDTHREADCOUNTS = 34
/** Processor time comes in ticks of 125/3 ns (Apple silicon) */
const TICK_MS = 125 / 3 / 1e6

const { symbols } = dlopen('/usr/lib/libproc.dylib', {
  proc_pidinfo: {
    args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
})

// The number of kinds of core, then for each: instructions, cycles, user time, system time, energy
const counts = new BigUint64Array(11)
let samples: ThreadSample[] = []

const sample = ({ pid, tid }: Thread) => {
  const got = symbols.proc_pidinfo(
    pid,
    PROC_PIDTHREADCOUNTS,
    BigInt(tid),
    ptr(counts),
    counts.byteLength
  )
  if (got !== counts.byteLength) {
    return
  }
  const at = (i: number) => Number(counts[i] ?? 0n)
  samples.push({
    fast: (at(3) + at(4)) * TICK_MS,
    fastInstructions: at(1),
    slow: (at(8) + at(9)) * TICK_MS,
    slowInstructions: at(6),
    t: performance.timeOrigin + performance.now(),
  })
}

globalThis.addEventListener(
  'message',
  ({ data }: MessageEvent<Thread | null>) => {
    if (data === null) {
      postMessage(samples)
      samples = []
      return
    }
    setInterval(sample, 1, data)
  }
)

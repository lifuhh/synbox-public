// What macOS counts for every thread of the user's own processes, read through libproc. Bun only: thread-clock.ts, which
// the unit tests load outside Bun, imports it when it needs it

import { dlopen, FFIType, ptr } from 'bun:ffi'

import type { Thread, ThreadSample } from './thread-clock'

/** proc_pidinfo's per-thread counters (macOS 13 on): five numbers for each kind of core, the fast one first */
const PROC_PIDTHREADCOUNTS = 34
const PROC_PIDLISTTHREADIDS = 28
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
const ids = new BigUint64Array(512)

/** A thread's counters now; null once it is gone */
export const readThread = ({ pid, tid }: Thread): ThreadSample | null => {
  const got = symbols.proc_pidinfo(
    pid,
    PROC_PIDTHREADCOUNTS,
    BigInt(tid),
    ptr(counts),
    counts.byteLength
  )
  if (got !== counts.byteLength) {
    return null
  }
  const at = (i: number) => Number(counts[i] ?? 0n)
  return {
    fast: (at(3) + at(4)) * TICK_MS,
    fastInstructions: at(1),
    slow: (at(8) + at(9)) * TICK_MS,
    slowInstructions: at(6),
    t: performance.timeOrigin + performance.now(),
  }
}

export const threadsOf = (pid: number): Thread[] => {
  const got = symbols.proc_pidinfo(
    pid,
    PROC_PIDLISTTHREADIDS,
    0n,
    ptr(ids),
    ids.byteLength
  )
  return Array.from(ids.subarray(0, Math.max(0, got) / 8), (tid) => ({
    pid,
    tid: Number(tid),
  }))
}

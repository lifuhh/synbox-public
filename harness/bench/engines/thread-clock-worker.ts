// thread-clock.ts's sampler, a thread of its own so that nothing the bench does delays a sample. Told `{ pid, tid }`,
// it reads that thread's counters every ms or so; told `null`, it posts the samples since it last did

import type { Thread, ThreadSample } from './thread-clock'
import { readThread } from './thread-counters'

let samples: ThreadSample[] = []

const sample = (thread: Thread) => {
  const now = readThread(thread)
  if (now !== null) {
    samples.push(now)
  }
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

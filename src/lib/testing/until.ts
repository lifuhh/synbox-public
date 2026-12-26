// Under the 5 s a test may take, so that a wait that fails says what it waited for
const LIMIT_MS = 4000

// The real ones, whatever a test fakes later
const nextTurn = globalThis.setImmediate
const now = performance.now.bind(performance)

/**
 * Waits for what the code under test does by itself. Unlike `vi.waitFor` it gives a loaded machine more than a second,
 * and leaves a faked clock where it is
 */
export const until = async (check: () => void): Promise<void> => {
  const since = now()
  for (;;) {
    try {
      check()
      return
    } catch (error) {
      if (now() - since > LIMIT_MS) {
        throw error
      }
    }
    // oxlint-disable-next-line promise/avoid-new, no-await-in-loop -- one turn of the event loop between looks
    await new Promise((resolve) => {
      nextTurn(resolve)
    })
  }
}

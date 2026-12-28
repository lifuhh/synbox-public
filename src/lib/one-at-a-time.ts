// A sync that never runs twice at once: a call during a run makes it go round once more, and is answered with that last
// round. Null when it threw (offline, the Worker down): what it had to send waits for the next one
export const oneAtATime = <Arg, Result>(
  round: (arg: Arg) => Promise<Result>
) => {
  let running: Promise<Result | null> | null = null
  let again = false
  const run = async (arg: Arg) => {
    try {
      let result: Result
      do {
        again = false
        // oxlint-disable-next-line eslint/no-await-in-loop -- each round is for the account as it is now
        result = await round(arg)
      } while (again)
      return result
    } catch {
      return null
    } finally {
      running = null
    }
  }
  return async (arg: Arg) => {
    if (running === null) {
      running = run(arg)
    } else {
      again = true
    }
    return await running
  }
}

// What the test runner's output says failed. `check` prints the end of a failing step's output, which for the tests is
// the last failure alone: two others in the same run went unnamed

// oxlint-disable-next-line no-control-regex -- the runner colours its output
const COLOUR = /\u001B\[[\d;]*m/gu

/** Each failing test as `file > name`, with the first line of its error; a file that failed to load is there by itself */
export const failingTests = (output: string): string[] => {
  const lines = output.replaceAll(COLOUR, '').split('\n')
  const failures = lines.flatMap((line, at) => {
    const name = /^ ?FAIL {2}(?<name>\S.*)$/u.exec(line)?.groups?.name
    if (name === undefined) {
      return []
    }
    const error = lines[at + 1]?.trim() ?? ''
    return [error === '' ? name : `${name}\n  ${error}`]
  })
  return [...new Set(failures)]
}

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, test } from 'vite-plus/test'

import { changedAudits } from './suite-diff'

const real = readFileSync(path.join(import.meta.dirname, 'suite.ts'), 'utf-8')
/** `real` with one text swapped; an error when suite.ts no longer has it */
const swap = (from: string, to: string, text = real) => {
  if (!text.includes(from)) {
    throw new Error(`suite.ts no longer has: ${from}`)
  }
  return text.replace(from, to)
}
const probe = (name: string) => `harness/bench/probes/${name}.ts`
const changed = (after: string) => {
  expect(after).not.toBe(real)
  const found = changedAudits(real, after, [])
  return found === 'all' ? found : [...found].toSorted()
}

describe('which audits a change to suite.ts alters', () => {
  test('an audit added runs itself, not the ones already there', () => {
    const after = swap(
      "import { buildSize } from './probes/size'",
      "import { buildSize } from './probes/size'\nimport { newAudit } from './probes/new'",
      swap(
        'export const SUITE: Benchmark[] = [',
        "export const SUITE: Benchmark[] = [\n  { id: 'new', metrics: [count('x')], run: newAudit, scope: probe('new', ['/']) },"
      )
    )
    expect(changed(after)).toEqual([probe('new')])
  })

  test("a helper's change reaches every audit defined through it, and only those", () => {
    // PAGE_CHANGE: the shell the two page-change audits observe
    expect(
      changed(
        swap(
          "  'src/components/shared/route-arrival.tsx',\n",
          "  'src/components/shared/route-arrival.tsx',\n  'src/x.ts',\n"
        )
      )
    ).toEqual([probe('dock-nav'), probe('nav-motion')])
    // `count` makes the metrics of nearly all of them
    expect(
      changed(swap("  unit: 'count',", "  unit: 'ms',")).length
    ).toBeGreaterThan(20)
  })

  test('a metric no longer gated runs its audit', () => {
    expect(
      changed(swap("count('shadedControls')", "count('shadedControls', false)"))
    ).toEqual([probe('control-shade')])
  })

  test('code that runs on import, and a file that is new or broken, alter all of them', () => {
    expect(changed(`${real}\nSUITE.pop()\n`)).toBe('all')
    expect(changedAudits('', real, [])).toBe('all')
    expect(changedAudits(real, 'const = ', [])).toBe('all')
  })

  test('a probe no entry calls counts as changed', () => {
    expect(changedAudits(real, real, [probe('size')])).toEqual(new Set())
    expect(changedAudits(real, real, [probe('nowhere')])).toEqual(
      new Set([probe('nowhere')])
    )
  })
})

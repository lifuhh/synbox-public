import { expect, test } from 'vite-plus/test'

import { failingTests } from './test-report'

const OUTPUT = `
 ❯ src/lib/queue.test.ts (3 tests | 2 failed) 1204ms
     × keeps its order 1003ms

⎯⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/lib/broken.test.ts [ src/lib/broken.test.ts ]
Error: Cannot find module './gone'

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

\u001B[41m\u001B[1m FAIL \u001B[22m\u001B[49m src/lib/queue.test.ts\u001B[2m > \u001B[22mkeeps its order
\u001B[31m\u001B[1mAssertionError\u001B[22m: expected 2 to be 1\u001B[39m
 ❯ src/lib/queue.test.ts:12:5

 FAIL  src/lib/queue.test.ts > queue > a FAIL  in its own name
Error: Test timed out in 5000ms.

 Test Files  2 failed | 1 passed (3)
      Tests  2 failed | 9 passed (11)
`

test('every failure is named with its error, not only the last', () => {
  expect(failingTests(OUTPUT)).toEqual([
    "src/lib/broken.test.ts [ src/lib/broken.test.ts ]\n  Error: Cannot find module './gone'",
    'src/lib/queue.test.ts > keeps its order\n  AssertionError: expected 2 to be 1',
    'src/lib/queue.test.ts > queue > a FAIL  in its own name\n  Error: Test timed out in 5000ms.',
  ])
})

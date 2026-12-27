import { describe, expect, test } from 'vite-plus/test'

import { newestStanding, sameAnswers } from './passes'
import type { Result } from './passes'

const result = (
  audit: string,
  at: string,
  tree: string,
  status: Result['status'] = 'pass'
): Result => ({
  at,
  audit,
  branch: 'fix/x',
  detail: '',
  recordings: 'r',
  retried: false,
  setup: 's',
  sha: 'c',
  status,
  tree,
})
const ids = (found: Map<string, Result>) =>
  [...found].map(([id, r]) => `${id} ${r.status} ${r.tree}`)

describe('which result stands for a tree', () => {
  test('the newest whose tree the diff does not reach the audit from', () => {
    const results = [
      result('home', '2026-12-27T01', 'old'),
      result('home', '2026-12-27T02', 'near'),
      result('home', '2026-12-27T03', 'far'),
      result('player', '2026-12-27T03', 'far'),
      result('not-selected', '2026-12-27T03', 'near'),
    ]
    expect(
      ids(newestStanding(['home', 'player'], results, (r) => r.tree !== 'far'))
    ).toEqual(['home pass near'])
  })

  test('a failure since on a tree that is the same to the audit ends its pass; one elsewhere does not', () => {
    const results = [
      result('home', '2026-12-27T01', 'a'),
      result('home', '2026-12-27T02', 'b', 'fail'),
    ]
    expect(ids(newestStanding(['home'], results, () => true))).toEqual([
      'home fail b',
    ])
    expect(
      ids(newestStanding(['home'], results, (r) => r.tree === 'a'))
    ).toEqual(['home pass a'])
  })
})

test('an answer recorded since is no difference; one replaced or gone is', () => {
  const then = { 'fixtures/a.json': '1', 'fixtures/youtube/api': '2' }
  expect(sameAnswers(then, { ...then, 'fixtures/new.json': '3' })).toBe(true)
  expect(sameAnswers(then, { ...then, 'fixtures/youtube/api': '9' })).toBe(
    false
  )
  expect(sameAnswers(then, { 'fixtures/a.json': '1' })).toBe(false)
})

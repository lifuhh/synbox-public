import { describe, expect, test } from 'vite-plus/test'

import raw from './entries.json'
import {
  parseEntries,
  recentCount,
  reopenEntry,
  shipEntries,
  shipUnannounced,
  whatsNewUnread,
} from './model'

describe('recentCount', () => {
  const ids = ['d', 'c', 'b', 'a']
  test('the entries a listener missed go above the divider, at least the newest', () => {
    // Back after missing three releases
    expect(recentCount(ids, 'a')).toBe(3)
    // Read the newest already, or never opened the page
    expect(recentCount(ids, 'd')).toBe(1)
    expect(recentCount(ids, null)).toBe(1)
    // Their last read entry was since removed
    expect(recentCount(ids, 'gone')).toBe(1)
  })
})

describe('whatsNewUnread', () => {
  test('an account back on Synbox hears about the newest release once', () => {
    // A returning browser that never opened What's New
    expect(whatsNewUnread('b', null, true, true)).toBe(true)
    // An account that saw an older entry, on a browser new to Synbox
    expect(whatsNewUnread('b', 'a', false, true)).toBe(true)
    // Already seen
    expect(whatsNewUnread('b', 'b', true, true)).toBe(false)
  })

  test('a guest or someone new is not told what changed', () => {
    expect(whatsNewUnread('b', 'a', true, false)).toBe(false)
    expect(whatsNewUnread('b', null, false, true)).toBe(false)
  })
})

const entry = (id: string, date: string | null) => ({
  date,
  id,
  items: ['Bug fixes and performance improvements'],
  title: 'Fixes',
})

const long = (date: string | null) => ({
  ...entry('long', date),
  items: ['a', 'b', 'c', 'd', 'e', 'f'],
})

describe('reopenEntry', () => {
  const stamped = [entry('b', '2026-11-28'), entry('a', '2026-11-20')]
  test('an entry a stopped release dated ships on the day it goes live', () => {
    const [next] = shipEntries(
      reopenEntry(stamped, ['a'], '2026-11-29'),
      '2026-11-29'
    )
    expect(next).toMatchObject({ date: '2026-11-29', id: 'b' })
  })

  test('one listeners already have keeps its date', () => {
    expect(reopenEntry(stamped, ['b', 'a'], '2026-11-29')).toEqual(stamped)
  })
})

describe('parseEntries', () => {
  test('the shipped entries are well formed, newest first', () => {
    expect(parseEntries(raw).length).toBeGreaterThan(0)
  })

  test('an entry is a summary: a sixth line is refused, older entries keep theirs', () => {
    expect(() => parseEntries([long(null)])).toThrow(/5 at most/u)
    expect(() => parseEntries([long('2026-11-16')])).toThrow(/5 at most/u)
    expect(parseEntries([long('2026-10-30')])).toHaveLength(1)
  })

  test('the fixes line is there once a day, older days keep theirs', () => {
    expect(() =>
      parseEntries([entry('b', '2026-11-30'), entry('a', '2026-11-30')])
    ).toThrow(/once a day/u)
    expect(
      parseEntries([entry('b', '2026-12-01'), entry('a', '2026-11-30')])
    ).toHaveLength(2)
    expect(
      parseEntries([entry('b', '2026-11-27'), entry('a', '2026-11-27')])
    ).toHaveLength(2)
  })

  test('only the newest entry may wait for its ship date', () => {
    expect(() =>
      parseEntries([entry('b', '2026-11-12'), entry('a', null)])
    ).toThrow(/undated/u)
    expect(() =>
      parseEntries([entry('a', '2026-10-30'), entry('b', '2026-11-12')])
    ).toThrow(/newest first/u)
  })
})

const news = (items: string[]) => ({ ...entry('news', null), items })
const ids = (entries: { id: string }[]) => entries.map(({ id }) => id)

describe('shipEntries', () => {
  const today = '2026-11-30'

  test('the undated entry gets the ship date', () => {
    const shipped = shipEntries(
      [entry('b', null), entry('a', '2026-11-29')],
      today
    )
    expect(ids(shipped)).toEqual(['b', 'a'])
    expect(shipped[0].date).toBe(today)
  })

  test('a second fixes notice on one day is not published', () => {
    const shipped = shipEntries([entry('b', null), entry('a', today)], today)
    expect(ids(shipped)).toEqual(['a'])
  })

  test('news ships without the fixes line the day already has', () => {
    const [first] = shipEntries(
      [
        news(['Playback Speed', 'Bug fixes and performance improvements']),
        entry('a', today),
      ],
      today
    )
    expect(first.items).toEqual(['Playback Speed'])
  })

  test('news earlier in the day without the fixes line does not hold it back', () => {
    const shipped = shipEntries(
      [entry('b', null), { ...news(['Playback Speed']), date: today }],
      today
    )
    expect(ids(shipped)).toEqual(['b', 'news'])
  })
})

describe('shipUnannounced', () => {
  test('a fixes-only entry is dropped, and news is never thrown away', () => {
    expect(
      ids(shipUnannounced([entry('b', null), entry('a', '2026-11-29')]) ?? [])
    ).toEqual(['a'])
    expect(
      shipUnannounced([
        news(['Playback Speed', 'Bug fixes and performance improvements']),
        entry('a', '2026-11-29'),
      ])
    ).toBeNull()
  })
})

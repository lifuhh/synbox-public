// What's New: one entry per release that changed anything a listener sees, newest first, in entries.json. How to
// write one, and what never goes in it: docs/whats-new.md. Plain data and functions only: harness/release.ts reads
// this module too

import { z } from 'zod'

// The whole entry for a release that only fixed things and sped things up
export const BUG_FIXES = 'Bug fixes and performance improvements'

const text = z.string().trim().min(1)

// One release. `date` is the day it went live (YYYY-MM-DD); null for the entry the next release ships, which
// harness/release.ts stamps with the ship date
const entrySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/u)
    .nullable(),
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  items: z.array(text).min(1),
  title: text,
})
export type WhatsNewEntry = z.infer<typeof entrySchema>

// An entry is a summary a listener reads in one look, not a list of everything that merged: five lines at most.
// Entries from before the rule keep their length
export const MAX_ITEMS = 5
const MAX_ITEMS_SINCE = '2026-11-16'

// The fixes line is news once a day: releases on the same day share it. Entries from before the rule keep theirs
const ONE_FIXES_LINE_SINCE = '2026-11-29'

// The entries as written, checked once: unique ids, newest first, at most one undated (the one shipping next) and
// only at the top, no entry longer than a summary, and the fixes line once a day. Throws on a malformed file, so a bad entry fails the
// build's tests rather than the page
export const parseEntries = (raw: unknown): WhatsNewEntry[] => {
  const parsed = z.array(entrySchema).safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      'whats-new entries.json: every entry needs id, date, title and items'
    )
  }
  const entries = parsed.data
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('whats-new entries.json: ids must be unique')
  }
  const fixesDays = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    if (
      entry.date !== null &&
      entry.date >= ONE_FIXES_LINE_SINCE &&
      entry.items.includes(BUG_FIXES)
    ) {
      if (fixesDays.has(entry.date)) {
        throw new Error(
          `whats-new entries.json: "${BUG_FIXES}" is there twice for ${entry.date}; once a day (docs/whats-new.md)`
        )
      }
      fixesDays.add(entry.date)
    }
    if (
      (entry.date === null || entry.date >= MAX_ITEMS_SINCE) &&
      entry.items.length > MAX_ITEMS
    ) {
      throw new Error(
        `whats-new entries.json: "${entry.id}" has ${entry.items.length} lines; ${MAX_ITEMS} at most. Merge related lines and drop what a listener wouldn't miss (docs/whats-new.md)`
      )
    }
    if (entry.date === null && index !== 0) {
      throw new Error(
        'whats-new entries.json: only the newest entry may be undated'
      )
    }
    const next = entries[index + 1]
    if (
      entry.date !== null &&
      next !== undefined &&
      next.date !== null &&
      next.date > entry.date
    ) {
      throw new Error('whats-new entries.json: newest first')
    }
  }
  return entries
}

// The entries with the newest one undated again when a release dated it and stopped before it went live: `live` is
// the ids the site already has. One dated `today` stays, as it ships as it is
export const reopenEntry = (
  entries: readonly WhatsNewEntry[],
  live: readonly string[],
  today: string | null
): WhatsNewEntry[] => {
  const [next, ...shipped] = entries
  return next === undefined || next.date === today || live.includes(next.id)
    ? [...entries]
    : [{ ...next, date: null }, ...shipped]
}

// The entries as a release on `date` ships them: the undated one gets the date. When the day already has the fixes
// line, the undated entry drops its own, and an entry that was nothing else is dropped whole: listeners aren't told
// the same thing twice in a day
export const shipEntries = (
  entries: readonly WhatsNewEntry[],
  date: string
): WhatsNewEntry[] => {
  const [next, ...shipped] = entries
  if (next?.date !== null) {
    return [...entries]
  }
  const told = shipped.some(
    (entry) => entry.date === date && entry.items.includes(BUG_FIXES)
  )
  const items = told
    ? next.items.filter((item) => item !== BUG_FIXES)
    : next.items
  return items.length === 0 ? shipped : [{ ...next, date, items }, ...shipped]
}

// The entries as a release that tells listeners nothing ships them (harness/release.ts --no-whats-new, the owner's
// choice for a release of small fixes): an undated entry that is only the fixes line is dropped. Null when it
// holds news of its own, which such a release would throw away
export const shipUnannounced = (
  entries: readonly WhatsNewEntry[]
): WhatsNewEntry[] | null => {
  const [next, ...shipped] = entries
  if (next?.date !== null) {
    return [...entries]
  }
  return next.items.every((item) => item === BUG_FIXES) ? shipped : null
}

// Whether the newest entry is news: to an account back on Synbox, its session confirmed on this load, that hasn't
// seen it (a returning browser, or an account that saw an older entry). A guest or someone new isn't told what changed
export const whatsNewUnread = (
  latest: string | null,
  seen: string | null,
  returning: boolean,
  signedIn: boolean
) =>
  signedIn && latest !== null && latest !== seen && (seen !== null || returning)

// How many entries, newest first, the What's New page shows above Earlier Updates: those newer than the last one
// the listener had seen when they opened it (several, for someone back after a few releases), and at least the
// newest. An id no longer listed counts as nothing seen
export const recentCount = (ids: readonly string[], seen: string | null) =>
  Math.max(1, ids.indexOf(seen ?? ''))

// "12 Nov 2026"; an entry not yet shipped (a local or staging build) reads "Next Update"
export const entryDate = (date: string | null) =>
  date === null
    ? 'Next Update'
    : new Intl.DateTimeFormat('en-GB', {
        day: 'numeric',
        month: 'short',
        timeZone: 'UTC',
        year: 'numeric',
      }).format(new Date(`${date}T00:00:00Z`))

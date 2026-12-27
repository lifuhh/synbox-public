import { createJSONStorage } from 'jotai/utils'
import { z } from 'zod'

import { seenAccount } from '@/lib/account-state'
import { accountNow } from '@/lib/auth'

import type { LocalPref } from './model'
import { isSyncedKey } from './model'

// When each synced setting last changed on this device, so the newest change wins against the account's
const TIMES_KEY = 'prefsChangedAt'
const timesSchema = z.record(z.string(), z.number())

const readTimes = (): Record<string, number> => {
  try {
    const parsed = timesSchema.safeParse(
      JSON.parse(localStorage.getItem(TIMES_KEY) ?? '{}')
    )
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

const writeTimes = (times: Record<string, number>) => {
  try {
    localStorage.setItem(TIMES_KEY, JSON.stringify(times))
  } catch {
    // Storage full or blocked: the change still applies here, and syncs as untimed
  }
}

// The account whose settings this device last synced with, kept after its session ends: signing back in to it keeps
// what changed here meanwhile, and another account signing in drops what is that one's (claimPrefs)
const OWNER_KEY = 'prefsOwner'
// The settings changed here since then by anyone else: nobody signed in, or the next account
const OTHERS_KEY = 'prefsChangedByOthers'
const othersSchema = z.array(z.string())
// The three notes above say whose each setting is: they change with the settings, never on their own
export const isPrefsNote = (key: string) =>
  key === TIMES_KEY || key === OWNER_KEY || key === OTHERS_KEY

export const prefsOwner = () => {
  try {
    return localStorage.getItem(OWNER_KEY)
  } catch {
    return null
  }
}

const readOthers = (): string[] => {
  try {
    const parsed = othersSchema.safeParse(
      JSON.parse(localStorage.getItem(OTHERS_KEY) ?? '[]')
    )
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

const writeOthers = (keys: string[]) => {
  try {
    localStorage.setItem(OTHERS_KEY, JSON.stringify(keys))
  } catch {
    // Storage full or blocked: the change counts as the owner's, and is never sent to another account
  }
}

const setOwner = (userId: string) => {
  try {
    localStorage.setItem(OWNER_KEY, userId)
  } catch {
    // Storage full or blocked: the next claim notes it
  }
}

// Notes whether the owner made this change. An account known only by its cookie counts as the owner: a wrong guess
// then keeps a setting from the next account rather than hand it over
const noteWhoChanged = (key: string) => {
  const seen = seenAccount(accountNow())
  const owner = prefsOwner()
  if (owner === null) {
    // Its first sync hasn't got through yet; what it changes is its own all the same
    if (seen.state === 'user' && seen.me !== null) {
      setOwner(seen.me.user.id)
    }
    return
  }
  const byOwner = seen.state === 'user' && (seen.me?.user.id ?? owner) === owner
  const others = readOthers().filter((other) => other !== key)
  writeOthers(byOwner ? others : [...others, key])
}

export const forgetPrefTimes = () => {
  writeTimes({})
}

let onLocalChange: (() => void) | null = null
// sync.tsx sends changes a moment after they happen
export const listenForPrefChanges = (listener: () => void) => {
  onLocalChange = listener
  return () => {
    onLocalChange = null
  }
}

// Notes that a setting changed on this device now. Called by every write of a synced key
export const touchPref = (key: string) => {
  if (!isSyncedKey(key)) {
    return
  }
  writeTimes({ ...readTimes(), [key]: Date.now() })
  noteWhoChanged(key)
  onLocalChange?.()
}

// Atoms over a synced key hear the account's value land here
const listeners = new Map<string, Set<(value: unknown) => void>>()

// The shape atomWithStorage takes (jotai doesn't export its type)
interface SyncedStorage<Value> {
  getItem: (key: string, initialValue: Value) => Value
  setItem: (key: string, value: Value) => void
  removeItem: (key: string) => void
  subscribe: (
    key: string,
    callback: (value: Value) => void,
    initialValue: Value
  ) => () => void
}

// atomWithStorage's storage for a synced setting: local storage, as before, plus the change time and the
// account's values arriving while the app is open
export const syncedStorage = <Value>(): SyncedStorage<Value> => {
  const json = createJSONStorage<Value>(() => localStorage)
  return {
    getItem: json.getItem,
    removeItem: (key) => {
      json.removeItem(key)
      touchPref(key)
    },
    setItem: (key, value) => {
      json.setItem(key, value)
      touchPref(key)
    },
    subscribe: (key, callback, initialValue) => {
      const fromOtherTabs = json.subscribe?.(key, callback, initialValue)
      const fromAccount = (value: unknown) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, promise/prefer-await-to-callbacks -- the account holds what this key's atom wrote, and each atom parses what it reads; jotai's storage API is callback-based
        callback(value === undefined ? initialValue : (value as Value))
      }
      const keyed = listeners.get(key) ?? new Set()
      keyed.add(fromAccount)
      listeners.set(key, keyed)
      return () => {
        fromOtherTabs?.()
        keyed.delete(fromAccount)
      }
    },
  }
}

const parseStored = (raw: string | null): unknown => {
  if (raw === null) {
    return undefined
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

// Every synced setting this device has a value or a change time for
export const localPrefs = (): Record<string, LocalPref> => {
  const times = readTimes()
  const keys = new Set([
    ...Object.keys(localStorage).filter(isSyncedKey),
    ...Object.keys(times).filter(isSyncedKey),
  ])
  return Object.fromEntries(
    [...keys].map((key) => [
      key,
      { at: times[key], value: parseStored(localStorage.getItem(key)) },
    ])
  )
}

// Writes a value on this device (null: its default) and tells any atom over it
const writePref = (key: string, value: unknown) => {
  if (value === null) {
    localStorage.removeItem(key)
  } else {
    localStorage.setItem(key, JSON.stringify(value))
  }
  for (const listener of listeners.get(key) ?? []) {
    listener(value === null ? undefined : value)
  }
}

// Writes the account's newer value on this device, under the account's time
export const applyAccountPref = (key: string, value: unknown, at: number) => {
  try {
    writePref(key, value)
  } catch {
    return
  }
  writeTimes({ ...readTimes(), [key]: at })
}

// The owner's settings on this device: every one but what someone else changed since
export const ownersPrefs = () => {
  const others = new Set(readOthers())
  return Object.keys(localPrefs()).filter((key) => !others.has(key))
}

// Puts these settings back to their defaults and leaves the rest to whoever signs in next. Their times go too: a time
// with no value would still be sent, as a setting put back to its default
export const dropPrefs = (dropped: string[], reload: (key: string) => void) => {
  writeTimes(
    Object.fromEntries(
      Object.entries(readTimes()).filter(([key]) => !dropped.includes(key))
    )
  )
  for (const key of dropped) {
    writePref(key, null)
    reload(key)
  }
  localStorage.removeItem(OTHERS_KEY)
  localStorage.removeItem(OWNER_KEY)
}

// The settings on this device become `userId`'s. Of another account's, only what someone else changed since stays; the
// rest goes back to its default, so nothing of one account reaches another
export const claimPrefs = (userId: string, reload: (key: string) => void) => {
  const owner = prefsOwner()
  try {
    if (owner !== null && owner !== userId) {
      dropPrefs(ownersPrefs(), reload)
    }
    localStorage.removeItem(OTHERS_KEY)
    localStorage.setItem(OWNER_KEY, userId)
  } catch {
    // Storage blocked: nothing on this device to keep in step
  }
}

import { focusManager } from '@tanstack/react-query'
import { useAtomValue, useStore } from 'jotai'
import { useCallback, useEffect } from 'react'
import { z } from 'zod'

import {
  accountNow,
  confirmedUserId,
  recheckAccount,
  useSignedInId,
} from '@/lib/auth'
import { forgetMySongs } from '@/lib/offline/sync'

import type { Library, LibraryOp } from './model'
import { applyOp, claimLibrary } from './model'
import { libraryAtom, libraryOutboxAtom, libraryOwnerAtom } from './store'

// The Worker refuses more in one request (worker/src/library.ts › OPS_LIMIT)
const OPS_PER_REQUEST = 500
// Changes made in quick succession (a few bookmarks, a reorder) go in one request
const SEND_DELAY_MS = 1000

const songSchema = z.object({
  author: z.string(),
  thumbnailUrl: z.string(),
  title: z.string(),
  videoId: z.string(),
})

const librarySchema = z.object({
  bookmarks: z.array(songSchema),
  history: z.array(songSchema.extend({ playedAt: z.number() })),
  playlists: z.array(
    z.object({
      createdAt: z.number(),
      id: z.string(),
      name: z.string(),
      songs: z.array(songSchema),
      updatedAt: z.number(),
    })
  ),
})

const fetchLibrary = async (): Promise<Library> => {
  const response = await fetch('/api/me/library', {
    credentials: 'same-origin',
  })
  if (!response.ok) {
    throw new Error(`/api/me/library answered ${response.status}`)
  }
  const { bookmarks, history, playlists } = librarySchema.parse(
    await response.json()
  )
  return {
    bookmarks,
    history: history.map(({ playedAt, ...song }) => ({
      ...song,
      timestamp: playedAt,
    })),
    playlists,
  }
}

// false: the Worker refused these ops, as malformed (400) or past the account's limits (413), so sending them
// again can never work
const sendOps = async (ops: LibraryOp[]) => {
  const response = await fetch('/api/me/library', {
    body: JSON.stringify({ ops }),
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  })
  if (response.status === 400 || response.status === 413) {
    return false
  }
  if (!response.ok) {
    throw new Error(`/api/me/library answered ${response.status}`)
  }
  return true
}

type Store = ReturnType<typeof useStore>

let running = false
let again = false

// Sends the queued changes, then takes the account's library with any changes still queued applied on top.
// Nothing is sent or taken until /api/me says the session is the library's own account: the queue outlives an expired
// session, and the next one may be someone else's. Stops when the library changes hands meanwhile (Sign Out, or
// another account claiming it, in any tab): what is queued then is not what was sent
const syncRound = async (store: Store) => {
  const userId = await confirmedUserId()
  const owner = store.get(libraryOwnerAtom)
  if (owner === null || owner !== userId) {
    return
  }
  let pending = store.get(libraryOutboxAtom)
  while (pending.length > 0) {
    const batch = pending.slice(0, OPS_PER_REQUEST)
    // oxlint-disable-next-line eslint/no-await-in-loop -- in order, so a later change lands after an earlier one
    if (!(await sendOps(batch))) {
      console.warn('The account refused library changes', batch)
    }
    if (store.get(libraryOwnerAtom) !== owner) {
      return
    }
    // By what they are, not how many: another tab may have sent the same queue and taken them off already. Compared as
    // text, since a queue heard from another tab is a fresh copy
    const sent = new Set(batch.map((op) => JSON.stringify(op)))
    store.set(libraryOutboxAtom, (queued) =>
      queued.filter((op) => !sent.has(JSON.stringify(op)))
    )
    pending = store.get(libraryOutboxAtom)
  }
  let library = await fetchLibrary()
  if (store.get(libraryOwnerAtom) !== owner) {
    return
  }
  for (const op of store.get(libraryOutboxAtom)) {
    library = applyOp(library, op)
  }
  store.set(libraryAtom, library)
}

// One run at a time; a call during a run makes it go round once more. Also run by the Library page's refresh
export const syncLibrary = async (store: Store) => {
  if (running) {
    again = true
    return
  }
  running = true
  try {
    do {
      again = false
      // oxlint-disable-next-line eslint/no-await-in-loop -- each round is for the account as it is now
      await syncRound(store)
    } while (again)
  } catch {
    // Offline or the Worker is down: the queue keeps the changes for the next try
  }
  running = false
}

// Keeps this device's library and the signed-in account's in step (model.ts › claimLibrary: what signing in does to
// it). An expired session or a check that failed leaves it as it is; Sign Out empties it (sign-out.ts)
export const LibrarySync = () => {
  const store = useStore()
  const userId = useSignedInId()
  const outbox = useAtomValue(libraryOutboxAtom)
  const sync = useCallback(async () => {
    await syncLibrary(store)
  }, [store])

  useEffect(() => {
    if (userId === null) {
      return
    }
    const owner = store.get(libraryOwnerAtom)
    if (owner !== userId) {
      const claimed = claimLibrary(
        {
          library: store.get(libraryAtom),
          outbox: store.get(libraryOutboxAtom),
          owner,
        },
        userId,
        Date.now()
      )
      store.set(libraryAtom, claimed.library)
      store.set(libraryOutboxAtom, claimed.outbox)
      store.set(libraryOwnerAtom, claimed.owner)
      if (owner !== null) {
        forgetMySongs()
      }
    }
    void sync()
  }, [userId, store, sync])

  // The library changed hands in another tab (a sign-in or Sign Out there): this one asks who is signed in now
  useEffect(
    () =>
      store.sub(libraryOwnerAtom, () => {
        const account = accountNow()
        const id = account.state === 'user' ? account.me.user.id : null
        if (account.state !== 'unknown' && id !== store.get(libraryOwnerAtom)) {
          void recheckAccount()
        }
      }),
    [store]
  )

  useEffect(() => {
    const timer =
      outbox.length > 0
        ? setTimeout(() => {
            void sync()
          }, SEND_DELAY_MS)
        : undefined
    return () => {
      clearTimeout(timer)
    }
  }, [outbox, sync])

  // Changes made on another device show up when the app comes back to the front (React Query's focus signal,
  // src/lib/react-query/query-provider.tsx) or back online
  useEffect(() => {
    const stopFocus = focusManager.subscribe((focused) => {
      if (focused) {
        void sync()
      }
    })
    const onOnline = () => {
      void sync()
    }
    window.addEventListener('online', onOnline)
    return () => {
      stopFocus()
      window.removeEventListener('online', onOnline)
    }
  }, [sync])

  return null
}

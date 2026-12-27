import { useQuery } from '@tanstack/react-query'
import { useAtomValue } from 'jotai'
import { useEffect } from 'react'

import { useAccount } from '@/lib/auth'
import { libraryOwnerAtom } from '@/lib/library/store'
import { prefsOwner } from '@/lib/prefs/storage'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'

import type { Leaving } from './forget-account'

// Only a clear yes counts. No answer, an error or a Worker that doesn't know the question leaves everything as it is
const fetchDeleted = async (userId: string) => {
  try {
    const response = await fetch('/api/me/deleted', {
      body: JSON.stringify({ id: userId }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
    const body: unknown = response.ok ? await response.json() : null
    return (
      typeof body === 'object' &&
      body !== null &&
      'deleted' in body &&
      body.deleted === true
    )
  } catch {
    return false
  }
}

// The tabs of this browser: the one that learns it tells the others
const tabs =
  typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel('synbox-account-deleted')

const clear = async (userId: string) => {
  const { forgetThings, leavingWith } = await import('./forget-account')
  const leaving = leavingWith(userId)
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  tabs?.postMessage(leaving)
  await forgetThings(leaving)
}
const clearToo = async (leaving: Leaving) => {
  const { forgetThings } = await import('./forget-account')
  await forgetThings(leaving)
}

// Nobody is signed in and this device still holds an account's things. A session that ran out looks the same as an
// account that was deleted, so it asks which, on opening and on coming back to the app, a minute apart at least
export const DeletedAccount = () => {
  const { state } = useAccount()
  const libraryOwner = useAtomValue(libraryOwnerAtom)
  // Settings outlive Sign Out, the library doesn't
  const owner =
    state === 'expired' || state === 'guest'
      ? (libraryOwner ?? prefsOwner())
      : null
  const { data: deleted } = useQuery({
    enabled: owner !== null,
    queryFn: async () => owner !== null && (await fetchDeleted(owner)),
    queryKey: [QUERY_KEYS.GET_ACCOUNT_DELETED, owner],
    staleTime: 60_000,
  })

  useEffect(() => {
    if (deleted === true && owner !== null) {
      void clear(owner)
    }
  }, [deleted, owner])

  useEffect(() => {
    const listen = (event: MessageEvent<Leaving>) => {
      void clearToo(event.data)
    }
    tabs?.addEventListener('message', listen)
    return () => {
      tabs?.removeEventListener('message', listen)
    }
  }, [])

  return null
}

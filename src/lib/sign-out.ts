import { atom, getDefaultStore } from 'jotai'

import { toast } from '@/components/ui/use-toast'
import { reloadStoredStyleAtom } from '@/context/atoms'
import { seenAccount } from '@/lib/account-state'
import { accountNow, endSession } from '@/lib/auth'
import { getGenerationState } from '@/lib/generation/store'
import { libraryOutboxAtom } from '@/lib/library/store'
import { syncLibrary } from '@/lib/library/sync'
import { syncPrefs } from '@/lib/prefs/sync'

import { forgetInEveryTab, loadForgetting } from './forget-tabs'

// Whether the account has every change made on this device
const sendChanges = async () => {
  const store = getDefaultStore()
  const [, prefsSent] = await Promise.all([
    syncLibrary(store),
    syncPrefs((key) => {
      store.set(reloadStoredStyleAtom, key)
    }),
  ])
  return prefsSent === true && store.get(libraryOutboxAtom).length === 0
}

let refusal: ReturnType<typeof toast> | null = null
const refuse = (title: string, description: string) => {
  refusal = toast({ description, title, variant: 'destructive' })
}

// Songs past the first few (generation/store.ts › MAX_RUNNING) wait in this browser and were never asked of the server, so
// they go with the list. One already running is finished there
const tellUnstarted = (count: number) => {
  if (count > 0) {
    toast({
      description:
        count === 1 ? 'Sign in and add it again' : 'Sign in and add them again',
      // Until it is closed: nothing else says they are gone
      duration: Infinity,
      title:
        count === 1 ? '1 Song Didn’t Start' : `${count} Songs Didn’t Start`,
    })
  }
}

const waitingSongs = () =>
  getGenerationState().jobs.filter(
    ({ mirror, status }) => status.kind === 'waiting' && mirror !== true
  ).length

const leave = async () => {
  // Who the page shows, also where /api/me has not answered yet
  const shown = seenAccount(accountNow())
  if (shown.state !== 'user') {
    return
  }
  const sent = await sendChanges()
  // Asked anew by the send
  const account = accountNow()
  if (account.state === 'expired' || account.state === 'guest') {
    // The session had run out: what is unsent waits here for the account
    refuse(
      'Already Signed Out',
      'Your songs are still here. To clear them, sign in and sign out again'
    )
    return
  }
  if (
    account.state === 'user' &&
    shown.me !== null &&
    shown.me.user.id !== account.me.user.id
  ) {
    // Another tab signed in to another account: the press was not for that one
    refuse(
      'Account Changed',
      'You’re on another account now. To leave it, sign out again'
    )
    return
  }
  // What clears the device is at hand before the session ends, or it could end with everything still here
  if (
    account.state === 'unknown' ||
    !(sent && (await loadForgetting()) && (await endSession()))
  ) {
    refuse('Couldn’t Sign Out', 'Check your connection and try again')
    return
  }
  const waiting = waitingSongs()
  await forgetInEveryTab(account.me.user.id)
  tellUnstarted(waiting - waitingSongs())
}

// While a press is on its way: on a slow line the send takes seconds
export const signingOutAtom = atom(false)

// The one way an account's things leave this device by choice; a session that ends on its own keeps them. Nothing is
// cleared until the account has the changes made here and the server has ended the session
export const signOut = async () => {
  const store = getDefaultStore()
  if (store.get(signingOutAtom)) {
    return
  }
  store.set(signingOutAtom, true)
  // What the last press said no longer holds
  refusal?.dismiss()
  try {
    await leave()
  } finally {
    store.set(signingOutAtom, false)
  }
}

import { getDefaultStore } from 'jotai'

import { toast } from '@/components/ui/use-toast'
import { reloadStoredStyleAtom } from '@/context/atoms'
import { accountNow, endSession } from '@/lib/auth'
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

const leave = async () => {
  const account = accountNow()
  if (account.state !== 'user') {
    return
  }
  const sent = await sendChanges()
  if (accountNow().state !== 'user') {
    // The session had run out: what is unsent waits here for the account
    refuse(
      'Already Signed Out',
      'Your songs are still here. To clear them, sign in and sign out again'
    )
    return
  }
  // What clears the device is at hand before the session ends, or it could end with everything still here
  if (!(sent && (await loadForgetting()) && (await endSession()))) {
    refuse('Couldn’t Sign Out', 'Check your connection and try again')
    return
  }
  await forgetInEveryTab(account.me.user.id)
}

let leaving = false

// The one way an account's things leave this device by choice; a session that ends on its own keeps them. Nothing is
// cleared until the account has the changes made here and the server has ended the session
export const signOut = async () => {
  if (leaving) {
    return
  }
  leaving = true
  // What the last press said no longer holds
  refusal?.dismiss()
  try {
    await leave()
  } finally {
    leaving = false
  }
}

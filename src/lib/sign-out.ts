import { getDefaultStore } from 'jotai'

import { toast } from '@/components/ui/use-toast'
import { endSession, forgetAccount } from '@/lib/auth'
import { emptyLibrary } from '@/lib/library/model'
import {
  libraryAtom,
  libraryOutboxAtom,
  libraryOwnerAtom,
} from '@/lib/library/store'
import { forgetMySongs } from '@/lib/offline/sync'

// The one way an account's things leave this device by choice; a session that ends on its own keeps them. Nothing is
// cleared until the server has ended the session. Other open tabs hear it through storage (library/sync.tsx)
export const signOut = async () => {
  if (!(await endSession())) {
    toast({
      description: 'Check your connection and try again',
      title: 'Couldn’t Sign Out',
      variant: 'destructive',
    })
    return
  }
  await forgetAccount()
  const store = getDefaultStore()
  store.set(libraryAtom, emptyLibrary)
  store.set(libraryOutboxAtom, [])
  store.set(libraryOwnerAtom, null)
  forgetMySongs()
}

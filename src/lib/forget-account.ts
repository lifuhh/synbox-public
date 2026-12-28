import { promisifyRequest } from 'idb-keyval'
import { getDefaultStore } from 'jotai'

import { getPlayback } from '@/components/player-stage/playback-session'
import { reloadStoredStyleAtom } from '@/context/atoms'
import { seenAccount } from '@/lib/account-state'
import { accountNow, forgetAccount } from '@/lib/auth'
import { forgetGenerations } from '@/lib/generation/store'
import { libraryOwnerAtom } from '@/lib/library/store'
import { forgetPlace } from '@/lib/listening/song-hold'
import { forgetOfflineSongs } from '@/lib/offline/sync'
import { isSyncedKey } from '@/lib/prefs/model'
import {
  dropPrefs,
  isPrefsNote,
  ownersPrefs,
  prefsOwner,
} from '@/lib/prefs/storage'
import { forgetLastData, persistRule } from '@/lib/react-query/persist'
import { queryClient } from '@/lib/react-query/query-client'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'
import { resetStoredAtoms } from '@/lib/stored-atom'

// What an account leaves on this device, when it was deleted or signs out. Everything the app stores goes unless it is
// named here as the device's own, so a store added later goes too without anyone remembering this file

// How this device is set up, and what the app notes about itself. The settings that follow an account go through
// dropPrefs, which knows whose each is
const DEVICES_OWN = new Set([
  // Sound, layout, and how pictures are fitted
  'playerVolume',
  'playerWatchLayout',
  'playerVideoFit',
  'synbox:cover-fit',
  // The app's build, its one reload after a deploy, the tab that runs the songs being made
  'synboxLastBuild',
  'synboxChunkReload',
  'synbox:generation-leader',
  // Counts a guest's listens once (song-stats.ts): random, and never tied to an account
  'synboxDevice',
])
// The app itself and its fonts
const APPS_CACHES = /^(?:workbox-precache|google-fonts)/u
// The song in the mini bar and where it was: they stay while it plays
const SONG_KEYS = new Set(['listeningResume', 'listeningPlace'])
// Answers on screen that are the same for everyone, beside the lists kept between visits (persist.ts)
const PUBLIC_QUERIES = new Set<unknown>([
  QUERY_KEYS.GET_LYRICS_BY_SONG_ID,
  QUERY_KEYS.GET_LYRICS_VERSION,
  QUERY_KEYS.GET_KARAOKE_BY_ID,
  QUERY_KEYS.SEARCH_VIDEOS,
  QUERY_KEYS.SEARCH_LIBRARY,
  // Nobody is signed in, and whether the account was deleted: what brought us here
  QUERY_KEYS.GET_ME,
  QUERY_KEYS.GET_ACCOUNT_DELETED,
])

const emptyDatabase = async (name: string) => {
  const db = await promisifyRequest(indexedDB.open(name))
  const stores = [...db.objectStoreNames]
  if (stores.length > 0) {
    const transaction = db.transaction(stores, 'readwrite')
    for (const store of stores) {
      transaction.objectStore(store).clear()
    }
    await promisifyRequest(transaction)
  }
  db.close()
}

const emptyDatabases = async () => {
  const databases = await indexedDB.databases()
  await Promise.all(
    databases.map(async ({ name }) => {
      if (name !== undefined) {
        await emptyDatabase(name)
      }
    })
  )
}

const emptyCaches = async () => {
  const names = await caches.keys()
  await Promise.all(
    names
      .filter((name) => !APPS_CACHES.test(name))
      .map(async (name) => await caches.delete(name))
  )
}

// The account, and which of the things on this device are its: whether the library is, and everything else with it, and
// which settings (null when they aren't its). What a guest or another account has here since is not
export interface Leaving {
  account: string
  library: boolean
  prefs: string[] | null
}

export const leavingWith = (userId: string): Leaving => ({
  account: userId,
  library: getDefaultStore().get(libraryOwnerAtom) === userId,
  prefs: prefsOwner() === userId ? ownersPrefs() : null,
})

// Run in every open tab: each holds its own copy in memory, and its own session. The song playing goes on
export const forgetThings = async ({ account, library, prefs }: Leaving) => {
  const store = getDefaultStore()
  if (library) {
    forgetLastData()
    // First, while the library still names its owner: an app closed halfway asks again and finishes next time. What a
    // browser refuses to open holds up nothing else
    await Promise.allSettled([emptyDatabases(), emptyCaches()])
  }
  if (prefs !== null) {
    dropPrefs(prefs, (key) => {
      store.set(reloadStoredStyleAtom, key)
    })
  }
  if (!library) {
    // Someone else's library stays, but a page that shows the account must not go on showing it signed in
    const seen = seenAccount(accountNow())
    if (seen.state === 'user' && seen.me?.user.id === account) {
      await forgetAccount()
    }
    return
  }
  const { going } = getPlayback()
  const leaves = (key: string) =>
    !DEVICES_OWN.has(key) &&
    !isSyncedKey(key) &&
    !isPrefsNote(key) &&
    !(going && SONG_KEYS.has(key))
  resetStoredAtoms(leaves)
  forgetGenerations()
  if (!going) {
    forgetPlace()
  }
  for (const storage of [localStorage, sessionStorage]) {
    for (const key of Object.keys(storage).filter(leaves)) {
      storage.removeItem(key)
    }
  }
  await forgetAccount()
  queryClient.removeQueries({ type: 'inactive' })
  await Promise.allSettled([
    forgetOfflineSongs(),
    queryClient.resetQueries({
      predicate: ({ queryKey }) =>
        !PUBLIC_QUERIES.has(queryKey[0]) && persistRule(queryKey) === undefined,
    }),
  ])
}

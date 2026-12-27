import { CancelledError, queryOptions, useQuery } from '@tanstack/react-query'
import { adminClient, jwtClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import { getDefaultStore, useAtomValue } from 'jotai'
import { useMemo } from 'react'
import { z } from 'zod'

import { toast } from '@/components/ui/use-toast'
import { guestSongSpentAtom } from '@/lib/account-prompts'
import { DEVICE_HEADER, deviceTraits } from '@/lib/device-traits'
import { libraryOwnerAtom } from '@/lib/library/store'
import { queryClient } from '@/lib/react-query/query-client'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'
import { BE_ADDRESS, VIA_WORKER } from '@/lib/synbox-flask/address'

import { isSignedIn, resolveAccount, seenAccount } from './account-state'
import type { Account, DeviceMemory } from './account-state'

// Same origin: Netlify (and the dev server) pass /api/auth/* and /api/me to the auth Worker, so its
// session cookie is first-party on synbox.io
export const authClient = createAuthClient({
  plugins: [jwtClient(), adminClient()],
})

// Songs a day for an account with no override, as the copy states it; the Worker enforces it
// (worker/wrangler.jsonc › USER_DAILY_LIMIT), so the two change together
export const SONGS_A_DAY = 5

// The account's latest "can I add more songs a day" (worker/src/requests.ts); null when it never asked
const songRequestSchema = z.object({
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
  granted: z.number().nullable(),
  status: z.enum(['open', 'approved', 'declined']),
})

const quotaSchema = z.object({
  // Songs a day; null = no cap (admins)
  limit: z.number().nullable(),
  // Missing from a Worker older than the request feature
  request: songRequestSchema.nullable().optional(),
  // The account's next local midnight
  resetsAt: z.string(),
  used: z.number(),
})

const meSchema = z.object({
  quota: quotaSchema.optional(),
  // The zone the account's day follows; null until the app reports one
  timeZone: z.string().nullable().optional(),
  user: z
    .object({
      email: z.string(),
      id: z.string(),
      image: z.string().nullable(),
      name: z.string(),
      role: z.string(),
    })
    .nullable(),
})

export type Quota = z.infer<typeof quotaSchema>
export type SongRequest = z.infer<typeof songRequestSchema>
export type Me = z.infer<typeof meSchema>
export type SignedInMe = Me & { user: NonNullable<Me['user']> }

// This browser's last answer from /api/me while someone was signed in, or nothing for a guest. The page draws the
// account from it before /api/me answers (about a second into a phone's load) instead of a guest's page that
// then turns into theirs. Only the look: the server checks every request on its own
const LAST_ME_KEY = 'synboxLastMe'
// Held only the picture's URL, before the whole answer was kept (2026-10-29)
const OLD_LAST_ACCOUNT_KEY = 'synboxLastAccount'

const rememberedMe = (): SignedInMe | null => {
  try {
    const stored = localStorage.getItem(LAST_ME_KEY)
    const parsed =
      stored === null ? null : meSchema.safeParse(JSON.parse(stored))
    return parsed?.success === true && isSignedIn(parsed.data)
      ? parsed.data
      : null
  } catch {
    return null
  }
}

// Set by the auth Worker beside the session cookie, for as long, saying only that there is a session
// (worker/src/signed-in-hint.ts). It outlives the remembered answer: Safari clears a site's storage after 7 days
// without a visit but keeps the cookies the server set, and the first load after signing in has nothing remembered yet
const signedInHint = () => {
  try {
    return document.cookie.split('; ').includes('synbox_signed_in=1')
  } catch {
    return false
  }
}

const rememberAccount = (me: Me) => {
  try {
    localStorage.removeItem(OLD_LAST_ACCOUNT_KEY)
    if (me.user === null) {
      localStorage.removeItem(LAST_ME_KEY)
    } else {
      localStorage.setItem(LAST_ME_KEY, JSON.stringify(me))
    }
  } catch {
    // Storage blocked: the page waits for the answer instead
  }
}

const fetchMe = async ({ signal }: { signal: AbortSignal }): Promise<Me> => {
  const response = await fetch('/api/me', {
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) {
    throw new Error(`/api/me answered ${response.status}`)
  }
  const me = meSchema.parse(await response.json())
  rememberAccount(me)
  return me
}

const mySongsSchema = z.object({
  songs: z.array(z.object({ generatedAt: z.number(), videoId: z.string() })),
})

// The songs this account generated, newest first; empty for a guest
export const fetchMySongs = async () => {
  const response = await fetch('/api/me/songs', { credentials: 'same-origin' })
  if (!response.ok) {
    throw new Error(`/api/me/songs answered ${response.status}`)
  }
  return mySongsSchema.parse(await response.json()).songs
}

const ME_QUERY = queryOptions({
  queryFn: fetchMe,
  queryKey: [QUERY_KEYS.GET_ME],
  retry: 1,
  staleTime: 60_000,
})

const deviceMemory = (): DeviceMemory => ({
  hinted: signedInHint(),
  last: rememberedMe(),
  owner: getDefaultStore().get(libraryOwnerAtom),
})

// Who is on this device: the one answer every page reads (account-state.ts says what each state means). For what
// they may do, useAccess
export const useAccount = (): Account => {
  const { data } = useQuery(ME_QUERY)
  const owner = useAtomValue(libraryOwnerAtom)
  const memory = useMemo(() => deviceMemory(), [])
  return useMemo(
    () => resolveAccount(data, { ...memory, owner }),
    [data, memory, owner]
  )
}

// The same, for code outside React
export const accountNow = (): Account =>
  resolveAccount(queryClient.getQueryData(ME_QUERY.queryKey), deviceMemory())

// An account as far as this device knows, confirmed or not
export const hasAccount = () => seenAccount(accountNow()).state === 'user'

// The account's id once /api/me has confirmed it; null for anyone else and until then
export const useSignedInId = () => {
  const account = useAccount()
  return account.state === 'user' ? account.me.user.id : null
}

// Whose session it is, always asked anew (or taken from an ask already on its way): another tab may have signed in to
// another account since the last answer. Throws while there is no answer. For what must never reach another account
export const confirmedUserId = async (): Promise<string | null> => {
  try {
    const { user } = await queryClient.query({ ...ME_QUERY, staleTime: 0 })
    return user?.id ?? null
  } catch (error) {
    // A newer ask replaced the one this joined (recheckAccount): the answer is the newer one's
    if (error instanceof CancelledError && error.silent === true) {
      return await confirmedUserId()
    }
    throw error
  }
}

export const recheckAccount = async () => {
  await queryClient.invalidateQueries({ queryKey: ME_QUERY.queryKey })
}

// Whether this device's one free song is spent (worker/src/guest-song.ts, asked of the generation proxy); null when
// unknown (no answer), which counts as still there: the press finds out
const fetchGuestSongUsed = async () => {
  try {
    const response = await fetch(`${BE_ADDRESS}/guest-song`, {
      headers: { [DEVICE_HEADER]: deviceTraits() },
      method: 'POST',
    })
    const body: unknown = await response.json()
    return typeof body === 'object' &&
      body !== null &&
      'used' in body &&
      typeof body.used === 'boolean'
      ? body.used
      : null
  } catch {
    return null
  }
}

// Asked only where a guest is about to add a song or reads about it (the hero's link, the You page), not on every page.
// Never of a local backend called directly: it has no guest limit, and WebKit logs the refused cross-origin call as
// an error even though it is caught
export const useGuestSongUsed = (ask: boolean) =>
  useQuery({
    enabled: ask && VIA_WORKER,
    queryFn: fetchGuestSongUsed,
    queryKey: [QUERY_KEYS.GET_GUEST_SONG],
    staleTime: 5 * 60_000,
  }).data === true

// What the person on the page may do. Browsing is open to everyone; a guest adds one song, ever, and an account
// a few a day. `newSong` is false for a guest whose song this page saw go (useGuestSongUsed asks the device's), and
// for an account that added today's songs. An expired session may do what a guest may: the server sees no account.
// `ready` is false until the sign-in check answers; until then it is the last known account. `quota` is null while
// the account isn't known yet
export type Access =
  | { kind: 'guest'; newSong: boolean; admin: false; ready: boolean }
  | {
      kind: 'user'
      newSong: boolean
      admin: boolean
      quota: Quota | null
      ready: boolean
    }

export const useAccess = (): Access => {
  const account = useAccount()
  const spent = useAtomValue(guestSongSpentAtom)
  const seen = seenAccount(account)
  const ready = account.state !== 'unknown'
  if (seen.state !== 'user') {
    return { admin: false, kind: 'guest', newSong: !spent, ready }
  }
  const quota = seen.me?.quota ?? null
  return {
    admin: seen.me?.user.role === 'admin',
    kind: 'user',
    newSong: quota === null || quota.limit === null || quota.used < quota.limit,
    quota,
    ready,
  }
}

// Refusals that signing in would fix: the app opens the sign-in sheet for them (account-prompts.ts)
export const SIGN_IN_CODES = new Set(['sign_in_required', 'guest_song_used'])

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`

// When an account has added today's songs: what it did, and when more come. The day ends at the account's own
// midnight, so "midnight" is exact
export const songsDoneText = (quota: Quota) =>
  quota.limit === null || quota.limit === 0
    ? 'More at midnight'
    : `That’s ${plural(quota.limit, 'song', 'songs')} today. More at midnight`

// The quiet counter where songs are added (You page, account menu): "3 Songs Left Today", and once they're added,
// when more come rather than a zero
export const songsLeftText = (quota: Quota) => {
  if (quota.limit === null) {
    return 'Unlimited Songs'
  }
  const left = quota.limit - quota.used
  return left > 0
    ? `${plural(left, 'Song', 'Songs')} Left Today`
    : songsDoneText(quota)
}

// Where the account's latest request stands, for the You page; null when there's nothing to say
export const requestText = (request: SongRequest | null | undefined) => {
  if (request === null || request === undefined) {
    return null
  }
  if (request.status === 'open') {
    return 'Request sent. I’ll get back to you'
  }
  if (request.status === 'approved') {
    return request.granted === null
      ? null
      : `You now have ${plural(request.granted, 'song', 'songs')} a day`
  }
  return 'I couldn’t add more this time'
}

// Sends the browser's time zone when the account's day follows another one, so "midnight" is the listener's
export const syncTimeZone = async (me: SignedInMe) => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (zone === '' || me.timeZone === zone) {
    return false
  }
  const response = await fetch('/api/me/time-zone', {
    body: JSON.stringify({ timeZone: zone }),
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    method: 'PUT',
  })
  return response.ok
}

// "Can I add more songs a day?" with a short note; false when one is already waiting
export const sendSongRequest = async (note: string) => {
  const response = await fetch('/api/me/quota-request', {
    body: JSON.stringify({ note }),
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  })
  if (response.status === 409) {
    return false
  }
  if (!response.ok) {
    throw new Error(`/api/me/quota-request answered ${response.status}`)
  }
  return true
}

const signInFailed = () => {
  toast({
    description: 'Check your connection and try again',
    title: 'Couldn’t Sign In',
    variant: 'destructive',
  })
}

// On its way to Google the page leaves; a failure says so wherever Sign In was pressed. Null when it threw
export const signInWithGoogle = async () => {
  try {
    const result = await authClient.signIn.social({
      callbackURL: location.href,
      provider: 'google',
    })
    if (result.error !== null) {
      signInFailed()
    }
    return result
  } catch {
    signInFailed()
    return null
  }
}

// The JWT lasts 15 minutes; one is reused until a minute before it expires
let cachedToken: { token: string; expiresAt: number } | null = null

const expiryOf = (token: string) => {
  const payload: unknown = JSON.parse(
    atob(token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))
  )
  return typeof payload === 'object' &&
    payload !== null &&
    'exp' in payload &&
    typeof payload.exp === 'number'
    ? payload.exp * 1000
    : 0
}

// A short-lived JWT for the lyrics backend, or null for a guest. Never holds up a generation for long:
// without a token the backend answers with a sign-in prompt instead
export const backendToken = async (): Promise<string | null> => {
  if (cachedToken !== null && cachedToken.expiresAt - Date.now() > 60_000) {
    return cachedToken.token
  }
  try {
    const { data } = await authClient.token({
      fetchOptions: { signal: AbortSignal.timeout(5000) },
    })
    cachedToken =
      data === null
        ? null
        : { expiresAt: expiryOf(data.token), token: data.token }
    return cachedToken?.token ?? null
  } catch {
    return null
  }
}

// Asks the server to end the session; whether it did. Sign Out itself is sign-out.ts
export const endSession = async () => {
  try {
    const { error } = await authClient.signOut()
    return error === null
  } catch {
    return false
  }
}

// After the session ended by choice: nobody is signed in, without asking. A check still on its way is dropped, so its
// answer can't bring the account back
export const forgetAccount = async () => {
  await queryClient.cancelQueries({ queryKey: ME_QUERY.queryKey })
  const nobody: Me = { user: null }
  cachedToken = null
  rememberAccount(nobody)
  queryClient.setQueryData(ME_QUERY.queryKey, nobody)
}

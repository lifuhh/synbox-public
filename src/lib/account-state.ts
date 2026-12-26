import type { Me, SignedInMe } from './auth'

// Who the page draws. `me` is null for an account known only by its session cookie: no name, picture or quota yet
export type Seen =
  | { state: 'user'; me: SignedInMe | null }
  // Nobody is signed in, but this device still holds an account's library: its session ended on its own (only Sign
  // Out clears it). To the server a guest; the library and its unsent changes wait for that account
  | { state: 'expired' }
  | { state: 'guest' }

// Who is on this device. `unknown` until /api/me answers, for as long as that takes (offline, never): `last` is who
// it was, and nothing that needs a confirmed account may act on it
export type Account =
  | { state: 'unknown'; last: Seen }
  | { state: 'user'; me: SignedInMe }
  | { state: 'expired' }
  | { state: 'guest' }

export interface DeviceMemory {
  // The last account /api/me named, kept until it says nobody
  last: SignedInMe | null
  // The readable cookie the auth Worker sets beside the session's
  hinted: boolean
  // The account the library on this device belongs to
  owner: string | null
}

export const isSignedIn = (me: Me): me is SignedInMe => me.user !== null

const signedOut = (owner: string | null) =>
  owner === null
    ? ({ state: 'guest' } as const)
    : ({ state: 'expired' } as const)

const remembered = ({ last, hinted, owner }: DeviceMemory): Seen =>
  last !== null || hinted ? { me: last, state: 'user' } : signedOut(owner)

// The latest answer from /api/me (undefined: none yet, or it failed) and what this device remembers, as one value
export const resolveAccount = (
  answer: Me | undefined,
  device: DeviceMemory
): Account => {
  if (answer === undefined) {
    return { last: remembered(device), state: 'unknown' }
  }
  return isSignedIn(answer)
    ? { me: answer, state: 'user' }
    : signedOut(device.owner)
}

export const seenAccount = (account: Account): Seen =>
  account.state === 'unknown' ? account.last : account

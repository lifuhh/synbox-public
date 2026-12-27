import type { Leaving } from './forget-account'

// An account's things leave this device in every open tab: the one that clears tells the others. What goes is
// forget-account.ts, loaded only then

const tabs =
  typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel('synbox-forget-account')

export const loadForgetting = async () => {
  try {
    await import('./forget-account')
    return true
  } catch {
    return false
  }
}

export const forgetInEveryTab = async (userId: string) => {
  const { forgetThings, leavingWith } = await import('./forget-account')
  const leaving = leavingWith(userId)
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin
  tabs?.postMessage(leaving)
  await forgetThings(leaving)
}

const forgetToo = async (leaving: Leaving) => {
  const { forgetThings } = await import('./forget-account')
  await forgetThings(leaving)
}

const listen = (event: MessageEvent<Leaving>) => {
  void forgetToo(event.data)
}

// Hears the other tabs; returns the cleanup
export const listenForForgetting = () => {
  tabs?.addEventListener('message', listen)
  return () => {
    tabs?.removeEventListener('message', listen)
  }
}

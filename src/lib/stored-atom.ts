import { getDefaultStore } from 'jotai'
import { RESET, atomWithStorage as jotaiAtomWithStorage } from 'jotai/utils'

const resets = new Map<string, () => void>()

// Every atom kept in this browser's storage is made here, never with jotai's own, so that what leaves the device
// (forget-account.ts) leaves memory too: an atom nothing shows at that moment would write its old value back
export const atomWithStorage = <Value>(
  key: string,
  initialValue: Value,
  storage?: Parameters<typeof jotaiAtomWithStorage<Value>>[2],
  options?: { getOnInit?: boolean }
) => {
  const stored = jotaiAtomWithStorage<Value>(
    key,
    initialValue,
    storage,
    options
  )
  resets.set(key, () => {
    getDefaultStore().set(stored, RESET)
  })
  return stored
}

// Puts the atoms whose key `leaves` back to where a new device starts, and takes them out of storage
export const resetStoredAtoms = (leaves: (key: string) => boolean) => {
  for (const [key, reset] of resets) {
    if (leaves(key)) {
      reset()
    }
  }
}

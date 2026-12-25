import { expect, test } from 'vite-plus/test'

import type { DeviceMemory } from './account-state'
import { resolveAccount } from './account-state'
import type { SignedInMe } from './auth'

const account = (id: string): SignedInMe => ({
  user: { email: `${id}@example.com`, id, image: null, name: id, role: 'user' },
})
const mine = account('mine')
const fresh: DeviceMemory = { hinted: false, last: null, owner: null }
const nobody = { user: null }

test('until the check answers, the device draws who it last knew', () => {
  const last = (memory: Partial<DeviceMemory>) =>
    resolveAccount(undefined, { ...fresh, ...memory })

  expect(last({ last: mine, owner: 'mine' })).toEqual({
    last: { me: mine, state: 'user' },
    state: 'unknown',
  })
  // Storage cleared, the session cookie still there: an account, not known which
  expect(last({ hinted: true, owner: 'mine' })).toEqual({
    last: { me: null, state: 'user' },
    state: 'unknown',
  })
  // Told once that the session ended: it opens signed out, never flashing the account
  expect(last({ owner: 'mine' })).toEqual({
    last: { state: 'expired' },
    state: 'unknown',
  })
  expect(last({})).toEqual({ last: { state: 'guest' }, state: 'unknown' })
})

test('an answer wins over anything the device remembers', () => {
  const device = { hinted: true, last: mine, owner: 'mine' }
  const other = account('other')

  expect(resolveAccount(other, device)).toEqual({ me: other, state: 'user' })
  expect(resolveAccount(nobody, device)).toEqual({ state: 'expired' })
  expect(resolveAccount(nobody, { ...device, owner: null })).toEqual({
    state: 'guest',
  })
})

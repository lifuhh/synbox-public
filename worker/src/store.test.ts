import { expect, test } from 'bun:test'

import { store } from './store'
import { migratedD1 } from './test-d1'

// Files and rows are driven against the real runtime when the routes change; what must never regress unseen is
// who gets in
test('the song storage answers nobody without the token, and nobody at all while it is unset', async () => {
  const { db } = migratedD1()
  const ask = async (STORE_TOKEN: string | undefined, header?: string) => {
    const response = await store.request(
      '/rows/lyrics/6rG_irmOQsM',
      { headers: header === undefined ? {} : { Authorization: header } },
      { DB: db, STORE_TOKEN }
    )
    return response.status
  }
  expect(await ask('secret', 'Bearer secret')).toBe(404)
  expect(await ask('secret', 'Bearer wrong')).toBe(401)
  expect(await ask('secret')).toBe(401)
  expect(await ask(undefined, 'Bearer ')).toBe(401)
  expect(await ask('', 'Bearer ')).toBe(401)
})

import { expect, test } from 'bun:test'
import { timingSafeEqual } from 'node:crypto'

import worker from './index'
import {
  EXPIRE_DAYS,
  listReports,
  openReportOf,
  reopenReport,
  saveReport,
} from './reports'
import { migratedD1 } from './test-d1'

const BROWSER =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'

// The Worker as Cloudflare runs it: its fetch and scheduled handlers, over a migrated database
const TOKEN = 'fixer-test-token'
const DAY = 86_400_000

const setup = async () => {
  const { db } = migratedD1()
  await db
    .prepare(
      `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       values ('me', 'Me', 'me@x', 1, 0, 0)`
    )
    .run()
  const env = {
    ADMIN_EMAILS: '',
    BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
    BETTER_AUTH_URL: 'http://localhost:5173',
    DB: db,
    GOOGLE_CLIENT_ID: 'x',
    GOOGLE_CLIENT_SECRET: 'x',
    INTERNAL_SECRET: 'internal',
    NETWORK_DAILY_LIMIT: '30',
    REPORTS_FIXER_TOKEN: TOKEN,
    SITE_DAILY_LIMIT: '100',
    TRUSTED_ORIGINS: 'http://localhost:5173',
    USER_DAILY_LIMIT: '10',
    VALIDATION_GUEST_DAILY_LIMIT: '10',
    VALIDATION_NETWORK_DAILY_LIMIT: '150',
    VALIDATION_USER_DAILY_LIMIT: '1',
  }
  const waits: Promise<unknown>[] = []
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one method the handlers call
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      waits.push(promise)
    },
  } as unknown as ExecutionContext
  // A person's browser unless a test says otherwise: an empty user agent counts as automated (signals.ts)
  const call = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (!headers.has('user-agent')) {
      headers.set('user-agent', BROWSER)
    }
    return await worker.fetch(
      new Request(`http://localhost${path}`, { ...init, headers }),
      env,
      ctx
    )
  }
  const fixer = async (
    path: string,
    { body, auth = `Bearer ${TOKEN}` }: { body?: unknown; auth?: string } = {}
  ) =>
    await call(`/api/fixer${path}`, {
      body: body === undefined ? null : JSON.stringify(body),
      headers: { Authorization: auth, 'content-type': 'application/json' },
      method: body === undefined ? 'GET' : 'POST',
    })
  const status = async (...args: Parameters<typeof fixer>) => {
    const response = await fixer(...args)
    return response.status
  }
  // The fixer's open list, as rows
  const listed = async () => {
    const response = await fixer('/reports')
    const body: unknown = await response.json()
    const reports =
      typeof body === 'object' && body !== null && 'reports' in body
        ? body.reports
        : null
    return Array.isArray(reports)
      ? reports.filter(
          (row): row is Record<string, unknown> =>
            typeof row === 'object' && row !== null
        )
      : []
  }
  return { call, ctx, db, env, listed, status, waits }
}

const REPORT = {
  atSeconds: 61.2,
  build: null,
  message: 'Romaji is a line behind',
  version: 2,
  videoId: '6rG_irmOQsM',
}

test('a guest cannot report', async () => {
  const { call, db } = await setup()
  const response = await call('/api/reports', {
    body: JSON.stringify(REPORT),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  expect(response.status).toBe(401)
  expect(await listReports(db)).toEqual([])
})

test('a guest cannot send through the Contact form, and nothing is kept', async () => {
  const { call, db } = await setup()
  const response = await call('/api/contact', {
    body: JSON.stringify({
      message: 'Hello there',
      replyTo: 'someone@example.com',
      subject: 'Hi',
      website: '',
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  expect(response.status).toBe(401)
  const kept = await db
    .prepare('select count(*) as "n" from "contactMessage"')
    .first('n')
  expect(kept).toBe(0)
})

test('a guest has no open report to show, whatever the song', async () => {
  const { call } = await setup()
  const response = await call('/api/reports/mine?videoId=6rG_irmOQsM')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ report: null })
})

test('the fixer API refuses a missing, wrong or near-miss token, and any token when the secret is unset', async () => {
  const { env, status } = await setup()
  expect(await status('/reports', { auth: '' })).toBe(401)
  expect(await status('/reports', { auth: 'Bearer nope' })).toBe(401)
  expect(await status('/reports', { auth: `Bearer ${TOKEN}x` })).toBe(401)
  expect(await status('/reports', { auth: TOKEN })).toBe(401)
  expect(await status('/reports')).toBe(200)
  env.REPORTS_FIXER_TOKEN = ''
  expect(await status('/reports', { auth: 'Bearer ' })).toBe(401)
})

test('the fixer lists open reports oldest first, then resolves one and drops another', async () => {
  const { db, listed, status } = await setup()
  await saveReport(db, 'me', REPORT, '', 2000)
  await saveReport(db, 'me', { ...REPORT, videoId: 'Dta27KjGpJs' }, '', 1000)
  const open = await listed()
  expect(open.map((row) => row.videoId)).toEqual(['Dta27KjGpJs', '6rG_irmOQsM'])
  expect(Object.keys(open[0] ?? {}).toSorted()).toEqual([
    'atSeconds',
    'createdAt',
    'id',
    'message',
    'reviewAt',
    'version',
    'videoId',
  ])
  const [first, second] = open.map((row) => String(row.id))
  // A resolve must say which lyrics are live now
  expect(await status(`/reports/${first}/resolve`, { body: {} })).toBe(400)
  expect(
    await status(`/reports/${first}/resolve`, {
      body: { note: 'Re-timed', version: 3 },
    })
  ).toBe(204)
  expect(
    await status(`/reports/${second}/drop`, { body: { reason: 'whatever' } })
  ).toBe(400)
  expect(
    await status(`/reports/${second}/drop`, {
      body: { reason: 'nothing_found' },
    })
  ).toBe(204)
  expect(
    await status('/reports/no-such-id/drop', { body: { reason: 'duplicate' } })
  ).toBe(404)
  expect(await listed()).toEqual([])
  const rows = await listReports(db)
  expect(rows.find((row) => row.id === first)).toMatchObject({
    resolution: 'Re-timed',
    resolvedVersion: 3,
  })
  expect(rows.find((row) => row.id === second)).toMatchObject({
    dropReason: 'nothing_found',
    resolvedAt: null,
  })
})

test('the fixer hands a report it cannot fix to a human: still listed with reviewAt, still open, and plain open again on Reopen', async () => {
  const { db, listed, status } = await setup()
  await saveReport(db, 'me', REPORT, '', 1000)
  const [listedFirst] = await listed()
  const first = String(listedFirst?.id)
  expect(await status(`/reports/${first}/review`, { body: { note: 7 } })).toBe(
    400
  )
  expect(
    await status(`/reports/${first}/review`, {
      body: { note: 'Audit clean' },
    })
  ).toBe(204)
  // Listed still, marked, so the fixer can resolve it once a fix by hand goes live
  const marked = await listed()
  expect(marked.map((row) => row.id)).toEqual([first])
  expect(typeof marked[0]?.reviewAt).toBe('number')
  const [held] = await listReports(db)
  expect(held).toMatchObject({
    droppedAt: null,
    resolvedAt: null,
    reviewNote: 'Audit clean',
  })
  // Still the reporter's one open report on the song
  expect(await openReportOf(db, 'me', REPORT.videoId)).not.toBeNull()
  expect(await status('/reports/no-such-id/review', { body: {} })).toBe(404)
  // A closed report can't be handed over
  expect(
    await status(`/reports/${first}/resolve`, { body: { version: 3 } })
  ).toBe(204)
  expect(await status(`/reports/${first}/review`, { body: {} })).toBe(404)
  expect(await reopenReport(db, first)).toBe('reopened')
  const back = await listed()
  expect(back.map((row) => row.id)).toEqual([first])
  expect(back[0]?.reviewAt).toBeNull()
})

test('the daily cron expires reports open past 3 days', async () => {
  const { ctx, db, env, waits } = await setup()
  const now = Date.now()
  await saveReport(db, 'me', REPORT, '', now - EXPIRE_DAYS * DAY - 1)
  await saveReport(
    db,
    'me',
    { ...REPORT, videoId: 'Dta27KjGpJs' },
    '',
    now - 2 * DAY
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handler reads nothing from the controller
  const controller = { cron: '0 3 * * *' } as unknown as ScheduledController
  worker.scheduled(controller, env, ctx)
  await Promise.all(waits)
  const rows = await listReports(db)
  expect(rows.map((row) => row.dropReason)).toEqual([null, 'expired'])
})

// Workers' crypto.subtle has timingSafeEqual (the internal routes' secret check); Bun's doesn't
const bytes = (value: ArrayBuffer | ArrayBufferView) =>
  ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
Object.assign(crypto.subtle, {
  timingSafeEqual: (
    a: ArrayBuffer | ArrayBufferView,
    b: ArrayBuffer | ArrayBufferView
  ) => timingSafeEqual(bytes(a), bytes(b)),
})

test("the backend's song-check count needs the internal secret, counts an id once and refuses past the cap", async () => {
  const { call } = await setup()
  const count = async (body: unknown, auth = 'Bearer internal') => {
    const response = await call('/internal/validations', {
      body: JSON.stringify(body),
      headers: { Authorization: auth, 'content-type': 'application/json' },
      method: 'POST',
    })
    return [response.status, await response.json()]
  }
  const check = {
    id: 'c1',
    networkKey: 'n1',
    userId: 'me',
    videoId: 'abcdefghijk',
  }
  expect(await count(check, 'Bearer nope')).toEqual([
    403,
    { code: 'forbidden' },
  ])
  expect(await count({ ...check, videoId: '../x' })).toEqual([
    400,
    { code: 'bad_request' },
  ])
  expect(await count(check)).toEqual([201, { outcome: 'counted' }])
  expect(await count(check)).toEqual([200, { outcome: 'replay' }])
  expect(await count({ ...check, id: 'c2' })).toEqual([
    429,
    { code: 'validation_limit', outcome: 'validation_limit' },
  ])
})

test("a list's listens by id refuses a malformed id or more than the cap, and answers the ids asked", async () => {
  const { call } = await setup()
  const malformed = await call('/api/songs/listens?ids=not-an-id')
  expect(malformed.status).toBe(400)
  const many = Array.from(
    { length: 101 },
    (_, index) => `aaaaaaaa${index.toString().padStart(3, '0')}`
  ).join(',')
  const tooMany = await call(`/api/songs/listens?ids=${many}`)
  expect(tooMany.status).toBe(400)
  const response = await call('/api/songs/listens?ids=6rG_irmOQsM')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ listens: {} })
})

test('only a deleted account is said to be deleted, whoever asks', async () => {
  const { call, db } = await setup()
  const ask = async (id: unknown) => {
    const response = await call('/api/me/deleted', {
      body: JSON.stringify({ id }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    return response.ok ? await response.json() : response.status
  }
  const account = async () => {
    await db
      .prepare(
        `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         values ('gone', 'Gone', 'gone@x', 1, 0, 0)`
      )
      .run()
  }
  await account()
  expect(await ask('gone')).toEqual({ deleted: false })
  expect(await ask('nobody-ever')).toEqual({ deleted: false })
  expect(await ask(null)).toBe(400)
  await db.prepare(`delete from "user" where "id" = 'gone'`).run()
  expect(await ask('gone')).toEqual({ deleted: true })
  expect(await ask('me')).toEqual({ deleted: false })
  // Put back from a backup
  await account()
  expect(await ask('gone')).toEqual({ deleted: false })
})

import { Hono } from 'hono'
import type { Context } from 'hono'

import { bearerMatches } from './fixer'

// The backend's song storage: files in R2 (SONGS), rows in D1 (migrations/0034_songs.sql). The backend holds no
// Cloudflare key; it calls these routes with a bearer token, the Worker secret STORE_TOKEN, which it holds too
export interface StoreEnv {
  DB: D1Database
  SONGS?: R2Bucket
  STORE_TOKEN?: string
}

const BUCKETS = new Set(['lyrics', 'songs'])
const ID = /^[A-Za-z0-9][\w.-]{0,63}$/u
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const PAGE = 50

type Value = string | number | null
type Table = 'lyrics' | 'song_info'
const COLUMNS: Record<Table, readonly string[]> = {
  lyrics: [
    'full_lyrics',
    'plain_lyrics',
    'romaji',
    'eng_translation',
    'chi_translation',
    'labelled_full_lyrics',
    'active_version',
    'visit_count',
  ],
  song_info: ['title', 'author', 'thumbnailUrl', 'songTitle', 'songArtist'],
}
const isTable = (name: string): name is Table => Object.hasOwn(COLUMNS, name)

type Ctx = Context<{ Bindings: StoreEnv }>
const bad = (c: Ctx) => c.json({ code: 'bad_request' }, 400)
const missing = (c: Ctx) => c.json({ code: 'not_found' }, 404)
const exists = (c: Ctx) => c.json({ code: 'exists' }, 409)

export const store = new Hono<{ Bindings: StoreEnv }>()

store.use(async (c, next) => {
  if (
    !(await bearerMatches(c.req.header('Authorization'), c.env.STORE_TOKEN))
  ) {
    return c.json({ code: 'unauthorized' }, 401)
  }
  // oxlint-disable-next-line node/callback-return -- Hono's next() runs the route, which sets c.res
  await next()
  return c.res
})

// ---- Files ----

// R2's own upload date can't be set, and a file copied in keeps the date it was first written
const infoOf = (bucket: string, object: R2Object) => ({
  id: object.key.slice(bucket.length + 1),
  md5: object.checksums.toJSON().md5 ?? null,
  mime: object.httpMetadata?.contentType ?? 'application/octet-stream',
  size: object.size,
  updatedAt: object.customMetadata?.updatedAt ?? object.uploaded.toISOString(),
})

const fileOf = (c: Ctx) => {
  const bucket = c.req.param('bucket') ?? ''
  const id = c.req.param('id') ?? ''
  const files = c.env.SONGS
  return files !== undefined && BUCKETS.has(bucket) && ID.test(id)
    ? { bucket, files, key: `${bucket}/${id}` }
    : null
}

// Hono answers HEAD from this too
store.get('/files/:bucket/:id', async (c) => {
  const file = fileOf(c)
  if (file === null) {
    return bad(c)
  }
  const object = await file.files.get(file.key)
  if (object === null) {
    return missing(c)
  }
  const info = infoOf(file.bucket, object)
  return new Response(object.body, {
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': info.mime,
      'X-Store-Updated-At': info.updatedAt,
    },
  })
})

// Replaces the file; with If-None-Match: * only creates it, so of two writers of one name exactly one wins
store.put('/files/:bucket/:id', async (c) => {
  const file = fileOf(c)
  const updatedAt =
    c.req.header('X-Store-Updated-At') ?? new Date().toISOString()
  if (file === null || !ISO.test(updatedAt)) {
    return bad(c)
  }
  const body = await c.req.arrayBuffer()
  const object = await file.files.put(file.key, body, {
    customMetadata: { updatedAt },
    httpMetadata: {
      contentType: c.req.header('Content-Type') ?? 'application/octet-stream',
    },
    onlyIf:
      c.req.header('If-None-Match') === '*'
        ? { etagDoesNotMatch: '*' }
        : undefined,
  })
  return object === null ? exists(c) : c.json(infoOf(file.bucket, object))
})

store.delete('/files/:bucket/:id', async (c) => {
  const file = fileOf(c)
  if (file === null) {
    return bad(c)
  }
  await file.files.delete(file.key)
  return c.body(null, 204)
})

// A page can hold no file that ends in `suffix` and still have a next one
store.get('/files/:bucket', async (c) => {
  const bucket = c.req.param('bucket')
  const files = c.env.SONGS
  if (files === undefined || !BUCKETS.has(bucket)) {
    return bad(c)
  }
  const suffix = c.req.query('suffix') ?? ''
  const listed = await files.list({
    cursor: c.req.query('cursor'),
    include: ['customMetadata', 'httpMetadata'],
    prefix: `${bucket}/${c.req.query('prefix') ?? ''}`,
  })
  return c.json({
    cursor: listed.truncated ? listed.cursor : null,
    files: listed.objects
      .filter((object) => object.key.endsWith(suffix))
      .map((object) => infoOf(bucket, object)),
  })
})

// ---- Rows ----

const rowOf = (row: Record<string, unknown>) => {
  const { id, createdAt, updatedAt, ...data } = row
  return { createdAt, data, id, updatedAt }
}

const listOf = (columns: readonly string[]) =>
  columns.map((column) => `"${column}"`).join(', ')

const target = (c: Ctx) => {
  const table = c.req.param('table') ?? ''
  const id = c.req.param('id') ?? ''
  return isTable(table) && ID.test(id) ? { id, table } : null
}

const isValue = (value: unknown): value is Value =>
  value === null || typeof value === 'string' || typeof value === 'number'

// The columns and values of a body's `data`, or null when it names a column the table lacks
const valuesOf = (table: Table, data: unknown) => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null
  }
  const values: [string, Value][] = []
  for (const [column, value] of Object.entries(data)) {
    if (!COLUMNS[table].includes(column) || !isValue(value)) {
      return null
    }
    values.push([column, value])
  }
  return values.length === 0 ? null : values
}

const bodyOf = async (c: Ctx) =>
  await c.req.json<Record<string, unknown>>().catch(() => null)

const readRow = async (db: D1Database, table: Table, id: string) => {
  const row = await db
    .prepare(`select * from "${table}" where "id" = ?1`)
    .bind(id)
    .first()
  return row === null ? null : rowOf(row)
}

// New rows only: false when the id is taken
const insertRow = async (
  db: D1Database,
  { id, table }: { id: string; table: Table },
  values: [string, Value][],
  dates: { createdAt: string; updatedAt: string },
  replace: boolean
) => {
  const columns = ['id', ...values.map(([column]) => column)]
  const all = [...columns, 'createdAt', 'updatedAt']
  const places = all.map((_, index) => `?${index + 1}`).join(', ')
  const { meta } = await db
    .prepare(
      `insert ${replace ? 'or replace' : 'or ignore'} into "${table}" (${listOf(all)}) values (${places})`
    )
    .bind(
      id,
      ...values.map(([, value]) => value),
      dates.createdAt,
      dates.updatedAt
    )
    .run()
  return meta.changes > 0
}

// The required columns, which `or ignore` would drop a row for in silence
const isWhole = (table: Table, values: [string, Value][]) =>
  table !== 'song_info' ||
  ['title', 'author', 'thumbnailUrl'].every((column) =>
    values.some(([name, value]) => name === column && value !== null)
  )

store.get('/rows/:table/:id', async (c) => {
  const at = target(c)
  if (at === null) {
    return bad(c)
  }
  const row = await readRow(c.env.DB, at.table, at.id)
  return row === null ? missing(c) : c.json(row)
})

// The sort key of the last row of a page, then its id: rows written in the same millisecond keep their order
const splitCursor = (cursor: string) => {
  const at = cursor.indexOf('|')
  return at === -1
    ? null
    : { id: cursor.slice(at + 1), key: cursor.slice(0, at) }
}

const isIds = (ids: string[]) =>
  ids.length <= PAGE && ids.every((id) => ID.test(id))

// What a list asks for, or null when any of it is unreadable
const parseList = (table: Table, query: Record<string, string>) => {
  const { cursor, fields, ids, limit, order, since } = query
  const columns = fields === undefined ? COLUMNS[table] : fields.split(',')
  const size = Number(limit ?? PAGE)
  const after = cursor === undefined ? undefined : splitCursor(cursor)
  const wanted = ids?.split(',')
  const readable =
    columns.every((column) => COLUMNS[table].includes(column)) &&
    Number.isInteger(size) &&
    size >= 1 &&
    size <= PAGE &&
    (since === undefined || ISO.test(since)) &&
    (order === undefined || order === 'newest') &&
    (wanted === undefined || isIds(wanted))
  return readable && after !== null
    ? { after, columns, newest: order === 'newest', since, size, wanted }
    : null
}

// Rows by id (?ids=), changed since a date (?since=), newest first (?order=newest) or all of them; ?fields= limits
// the columns. The order is a stable key and the id, and the cursor is the last row's
store.get('/rows/:table', async (c) => {
  const table = c.req.param('table')
  const list = isTable(table) ? parseList(table, c.req.query()) : null
  if (list === null) {
    return bad(c)
  }
  const { after, columns, newest, since, size, wanted } = list
  const key = since === undefined ? 'createdAt' : 'updatedAt'
  const where: string[] = []
  const params: Value[] = []
  const bind = (value: Value) => `?${params.push(value)}`
  if (wanted !== undefined) {
    where.push(`"id" in (${wanted.map(bind).join(', ')})`)
  }
  if (since !== undefined) {
    where.push(`"updatedAt" >= ${bind(since)}`)
  }
  if (after !== undefined) {
    where.push(
      `("${key}", "id") ${newest ? '<' : '>'} (${bind(after.key)}, ${bind(after.id)})`
    )
  }
  const direction = newest ? 'desc' : 'asc'
  const { results } = await c.env.DB.prepare(
    `select ${listOf(['id', 'createdAt', 'updatedAt', ...columns])} from "${table}"
     ${where.length === 0 ? '' : `where ${where.join(' and ')}`}
     order by "${key}" ${direction}, "id" ${direction} limit ${bind(size)}`
  )
    .bind(...params)
    .all()
  const last = results.at(-1)
  return c.json({
    cursor:
      last !== undefined && results.length === size
        ? `${String(last[key])}|${String(last.id)}`
        : null,
    rows: results.map(rowOf),
  })
})

store.post('/rows/:table/:id', async (c) => {
  const at = target(c)
  const body = await bodyOf(c)
  const values = at === null ? null : valuesOf(at.table, body?.data)
  if (at === null || values === null || !isWhole(at.table, values)) {
    return bad(c)
  }
  const now = new Date().toISOString()
  const dates = { createdAt: now, updatedAt: now }
  return (await insertRow(c.env.DB, at, values, dates, false))
    ? c.json(await readRow(c.env.DB, at.table, at.id), 201)
    : exists(c)
})

// The whole row with its dates: what the copy from the old storage writes
store.put('/rows/:table/:id', async (c) => {
  const at = target(c)
  const body = await bodyOf(c)
  const values = at === null ? null : valuesOf(at.table, body?.data)
  const { createdAt, updatedAt } = body ?? {}
  if (
    at === null ||
    values === null ||
    !isWhole(at.table, values) ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string' ||
    !ISO.test(createdAt) ||
    !ISO.test(updatedAt)
  ) {
    return bad(c)
  }
  await insertRow(c.env.DB, at, values, { createdAt, updatedAt }, true)
  return c.json(await readRow(c.env.DB, at.table, at.id))
})

store.patch('/rows/:table/:id', async (c) => {
  const at = target(c)
  const body = await bodyOf(c)
  const values = at === null ? null : valuesOf(at.table, body?.data)
  if (at === null || values === null) {
    return bad(c)
  }
  const sets = values.map(([column], index) => `"${column}" = ?${index + 3}`)
  const { meta } = await c.env.DB.prepare(
    `update "${at.table}" set ${sets.join(', ')}, "updatedAt" = ?2 where "id" = ?1`
  )
    .bind(at.id, new Date().toISOString(), ...values.map(([, value]) => value))
    .run()
  return meta.changes > 0
    ? c.json(await readRow(c.env.DB, at.table, at.id))
    : missing(c)
})

store.delete('/rows/:table/:id', async (c) => {
  const at = target(c)
  if (at === null) {
    return bad(c)
  }
  await c.env.DB.prepare(`delete from "${at.table}" where "id" = ?1`)
    .bind(at.id)
    .run()
  return c.body(null, 204)
})

// What a signed-in listener's device shows and keeps when the sign-in check (/api/me) goes wrong. The device is one
// they used before: their account remembered, one bookmark in the library, and that bookmark not yet sent.
//
// - signedOutPages: /api/me fails (503). Home, Library and You, each watched for WATCH_MS: a page that offers Sign In or
//   loses the bell at any moment draws them as signed out.
// - lostSongs: /api/me says nobody is signed in (the session expired). The bookmark isn't on the Library page, or not
//   on the device.
// - lostChanges: the same account then signs in again, and the bookmark never reaches it.
// - leakedChanges: another account signs in instead, and the bookmark is sent to it or stays on the device. Its
//   sign-in check answers late (SLOW_ANSWER_MS), after the moment queued changes are sent.
// - leftByDeleted: /api/me says nobody because the account was deleted (/api/me/deleted says so, src/lib/deleted-account.tsx).
//   How many stores of the device still hold its things, of every kind the app keeps (storage, databases, caches), one
//   of them a store the app has no name for. The device's own volume must stay.
// - leftBySignOut: the same device, and the listener presses Sign Out: the stores that still hold the account's things.
//
// Each is a count, 0 when nothing is lost. A page whose sign-in check was never asked, or an expired session that
// shows no Sign In, measured nothing: an error, not a pass.

import type { Page } from 'playwright'

import type { OfflineSong } from '../../../src/lib/offline/song'
import { open } from '../engines/browser'
import type { View } from '../engines/browser'
import type { BenchContext, Sample } from '../types'
import { BENCH_ACCOUNT, signIn } from './lab-seeds'

const PAGES = ['/', '/library', '/you']
/** Past the check's own retry (a second later) and the redraw after it */
const WATCH_MS = 3000
/** Queued changes are sent a second after the page opens (src/lib/library/sync.tsx › SEND_DELAY_MS) */
const SLOW_ANSWER_MS = 2000
const LIMIT_MS = 60_000

export const ACCOUNT_STATE_FINDINGS = [
  'signedOutPages',
  'lostSongs',
  'lostChanges',
  'leakedChanges',
  'leftByDeleted',
  'leftBySignOut',
] as const

const SAVED = {
  author: 'YOASOBI',
  thumbnailUrl: 'https://i.ytimg.com/vi/ZRtdQ81jPUQ/hqdefault.jpg',
  title: 'Bench Saved Song',
  videoId: 'ZRtdQ81jPUQ',
}
const OTHER_ACCOUNT = {
  ...BENCH_ACCOUNT,
  user: { ...BENCH_ACCOUNT.user, id: 'bench-other', name: 'Bench Other' },
}

/** A song of the deleted account's, whose id is in every store that holds one */
const GONE = { ...SAVED, title: 'Bench Gone Song', videoId: 'benchGone01' }
/** The same song saved for offline. Whole, as the Library page reads all of it when it opens before the clearing:
 *  without lines the page broke down there, and nothing was cleared */
const GONE_OFFLINE = {
  ...GONE,
  generatedAt: 1,
  lines: [],
  thumbnail: null,
  timingPending: false,
  titleRomaji: '',
  updatedAt: 1,
  version: 4,
} satisfies OfflineSong
/** What the account left in each store that lasts between visits, beside what `device` puts there */
const LEFT = {
  laterStoreNobodyNamed: GONE,
  listeningQueue: [GONE],
  [`lyricsStyle:${GONE.videoId}`]: {
    style: { customHue: 20 },
    updatedAt: 1,
    v: 1,
  },
  lyricsTheme: 'sakura',
  offlineMine: [{ generatedAt: 1, videoId: GONE.videoId }],
  offlineSyncedAt: 1,
}
/** Its library, as the account has it and the device takes it over */
const GONE_LIBRARY = {
  bookmarks: [GONE],
  history: [{ ...GONE, playedAt: 1 }],
  playlists: [
    { createdAt: 1, id: 'gone', name: 'Gone', songs: [GONE], updatedAt: 1 },
  ],
}
const LEFT_IN_TAB = { listeningPlayed: [GONE], listeningResume: GONE }
/** Held before the deletion, or the visit measured nothing. The picture isn't asked for: the lab's WebKit
 *  no longer had it after the reload (2026-12-27), so only Chromium's says anything */
const KINDS = [
  ...Object.keys(LEFT),
  ...Object.keys(LEFT_IN_TAB),
  'favorites',
  'history',
  'playlists',
  'libraryOwner',
  'prefsOwner',
  'database synbox-offline',
]
const DEVICES_VOLUME = JSON.stringify({ level: 0.3, muted: true })

/** How /api/me answers: it fails, nobody is signed in, or an account */
type Answer =
  | { kind: 'fails' }
  | { kind: 'nobody'; deleted?: boolean }
  | {
      kind: 'account'
      me: typeof BENCH_ACCOUNT
      afterMs: number
      /** Empty unless given */
      library?: typeof GONE_LIBRARY
    }

const SIGNED_IN: Answer = {
  afterMs: 0,
  kind: 'account',
  library: GONE_LIBRARY,
  me: BENCH_ACCOUNT,
}

const device = async (view: View) => {
  const { page, close } = await open(view.surface, { serviceWorkers: 'block' })
  let answer: Answer = { kind: 'fails' }
  let asked = 0
  const sent: string[] = []
  await signIn(page)
  // As a Worker that keeps the ids of deleted accounts answers
  await page.route(/\/api\/me\/deleted$/u, async (route) => {
    await route.fulfill({
      json: { deleted: answer.kind === 'nobody' && answer.deleted === true },
    })
  })
  // The latest route answers first
  await page.route(/\/api\/me(?:\/library)?$/u, async (route) => {
    const request = route.request()
    const isLibrary = request.url().endsWith('/library')
    if (isLibrary && answer.kind === 'account') {
      if (request.method() === 'POST') {
        sent.push(request.postData() ?? '')
      } else if (answer.library !== undefined) {
        await route.fulfill({ json: answer.library })
        return
      }
      await route.fallback()
      return
    }
    if (isLibrary) {
      await route.fulfill({ json: { code: 'unauthorized' }, status: 401 })
      return
    }
    asked += 1
    if (answer.kind === 'fails') {
      await route.fulfill({ status: 503 })
    } else if (answer.kind === 'nobody') {
      await route.fulfill({ json: { user: null } })
    } else {
      const { afterMs, me } = answer
      await page.waitForTimeout(afterMs)
      await route.fulfill({ json: me })
    }
  })
  // Once per device: a reload keeps what the app made of it
  await page.addInitScript(
    ([me, song]) => {
      if (localStorage.getItem('benchDevice') !== null) {
        return
      }
      localStorage.setItem('benchDevice', '1')
      localStorage.setItem('synboxLastMe', JSON.stringify(me))
      localStorage.setItem('libraryOwner', JSON.stringify(me.user.id))
      localStorage.setItem('favorites', JSON.stringify([song]))
      localStorage.setItem(
        'libraryOutbox',
        JSON.stringify([
          { at: Date.now(), kind: 'bookmark', saved: true, song },
        ])
      )
    },
    [BENCH_ACCOUNT, SAVED] as const
  )
  return {
    asked: () => asked,
    close: async () => {
      // An answer still waiting its turn (afterMs) has no page to go to: uncaught, it ended the whole check
      await page.unrouteAll({ behavior: 'ignoreErrors' })
      await close()
    },
    page,
    sentSong: () => sent.some((body) => body.includes(SAVED.videoId)),
    setAnswer: (next: Answer) => {
      answer = next
    },
  }
}

const SIGN_IN = /^(?:Sign In|Continue With Google)$/u

const offersSignIn = async (page: Page) =>
  await page
    .getByRole('button', { name: SIGN_IN })
    .filter({ visible: true })
    .count()
    .then((n) => n > 0)

const keepsSong = async (page: Page) =>
  await page.evaluate(
    (videoId) => localStorage.getItem('favorites')?.includes(videoId) === true,
    SAVED.videoId
  )

/** Why the page drew a signed-in listener as signed out while the check failed; null when it never did */
const signedOutLook = async (
  view: View,
  origin: string,
  pathname: string
): Promise<string | null> => {
  const { asked, close, page } = await device(view)
  try {
    await page.goto(`${origin}${pathname}`, { waitUntil: 'load' })
    const from = Date.now()
    let look: string | null = null
    /* oxlint-disable eslint/no-await-in-loop -- one look after the other */
    while (look === null && Date.now() - from < WATCH_MS) {
      await page.waitForTimeout(100)
      if (await offersSignIn(page)) {
        look = `${pathname}: Sign In offered ${Date.now() - from}ms after load`
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
    if (asked() === 0) {
      throw new Error(`${pathname} never asked /api/me`)
    }
    if (
      look === null &&
      (await page.locator('[data-notifications]').count()) === 0
    ) {
      look = `${pathname}: no bell`
    }
    return look
  } finally {
    await close()
  }
}

/** The session expired; then the same account signs in again */
const expired = async (view: View, origin: string) => {
  const { close, page, sentSong, setAnswer } = await device(view)
  try {
    setAnswer({ kind: 'nobody' })
    await page.goto(`${origin}/library`, { waitUntil: 'load' })
    await page.waitForTimeout(WATCH_MS)
    if (!(await offersSignIn(page))) {
      throw new Error('an expired session offers no Sign In')
    }
    const shown =
      (await page.getByText(SAVED.title).filter({ visible: true }).count()) > 0
    const kept = await keepsSong(page)
    setAnswer({ afterMs: 0, kind: 'account', me: BENCH_ACCOUNT })
    await page.reload({ waitUntil: 'load' })
    await page.waitForTimeout(WATCH_MS)
    return { kept, sent: sentSong(), shown }
  } finally {
    await close()
  }
}

/** The session expired; then another account signs in on this device */
const replaced = async (view: View, origin: string) => {
  const { close, page, sentSong, setAnswer } = await device(view)
  try {
    setAnswer({ kind: 'nobody' })
    await page.goto(`${origin}/library`, { waitUntil: 'load' })
    await page.waitForTimeout(WATCH_MS)
    setAnswer({ afterMs: SLOW_ANSWER_MS, kind: 'account', me: OTHER_ACCOUNT })
    await page.reload({ waitUntil: 'load' })
    await page.waitForTimeout(SLOW_ANSWER_MS + WATCH_MS)
    return { kept: await keepsSong(page), sent: sentSong() }
  } finally {
    await close()
  }
}

/** Every store that still names the account or a song of its, or keeps a setting of its */
const stillHeld = async (page: Page) =>
  await page.evaluate(
    async ({ marks, settings }) => {
      const holds = (text: string) => marks.some((mark) => text.includes(mark))
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page, where nothing outside exists
      const answered = async <T>(request: IDBRequest<T>): Promise<T> =>
        // oxlint-disable-next-line promise/avoid-new -- IndexedDB reports through events
        await new Promise((resolve, reject) => {
          request.addEventListener('success', () => {
            resolve(request.result)
          })
          request.addEventListener('error', () => {
            reject(request.error ?? new Error('IndexedDB'))
          })
        })
      const kept = [localStorage, sessionStorage].flatMap((storage) =>
        Object.keys(storage).filter(
          (key) =>
            settings.includes(key) ||
            holds(`${key} ${storage.getItem(key) ?? ''}`)
        )
      )
      /* oxlint-disable eslint/no-await-in-loop -- a few small stores, one after another */
      for (const { name } of await indexedDB.databases()) {
        const db = await answered(indexedDB.open(name ?? ''))
        for (const store of db.objectStoreNames) {
          const rows = await answered(
            db.transaction(store).objectStore(store).getAll()
          )
          if (holds(JSON.stringify(rows))) {
            kept.push(`database ${name ?? ''}`)
          }
        }
        db.close()
      }
      for (const name of await caches.keys()) {
        const cache = await caches.open(name)
        const requests = await cache.keys()
        if (requests.some(({ url }) => holds(url))) {
          kept.push(`cache ${name}`)
        }
      }
      /* oxlint-enable eslint/no-await-in-loop */
      return kept
    },
    {
      marks: [GONE.videoId, SAVED.title, `"${BENCH_ACCOUNT.user.id}"`],
      settings: [
        'lyricsTheme',
        'offlineSyncedAt',
        'libraryOwner',
        'prefsOwner',
      ],
    }
  )

const holdsAll = async (page: Page) => {
  const seeded = await stillHeld(page)
  if (!KINDS.every((kind) => seeded.includes(kind))) {
    throw new Error(`only ${seeded.join(', ')} held before the account left`)
  }
}

/** Something of the account's in every store, its session ended */
const fill = async (
  { page, setAnswer }: { page: Page; setAnswer: (next: Answer) => void },
  origin: string
) => {
  setAnswer(SIGNED_IN)
  await page.goto(`${origin}/library`, { waitUntil: 'load' })
  // Its library is here, and its settings' first sync has noted whose they are
  await page.waitForFunction(
    (id) =>
      localStorage.getItem('prefsOwner') !== null &&
      localStorage.getItem('playlists')?.includes(id) === true,
    GONE.videoId
  )
  // Its session ends before the rest is put there: signed in, the app brings the offline songs in line with the
  // account's, and would take this one away
  setAnswer({ kind: 'nobody' })
  await page.reload({ waitUntil: 'load' })
  await page.evaluate(
    async ({ left, leftInTab, song, volume }) => {
      for (const [key, value] of Object.entries(left)) {
        localStorage.setItem(key, JSON.stringify(value))
      }
      for (const [key, value] of Object.entries(leftInTab)) {
        sessionStorage.setItem(key, JSON.stringify(value))
      }
      localStorage.setItem('playerVolume', volume)
      const avatars = await caches.open('avatars')
      await avatars.put(`/${song.videoId}`, new Response('a picture'))
      // oxlint-disable-next-line promise/avoid-new -- IndexedDB reports through events
      await new Promise((resolve, reject) => {
        const opening = indexedDB.open('synbox-offline')
        opening.addEventListener('upgradeneeded', () => {
          opening.result.createObjectStore('songs')
        })
        opening.addEventListener('error', reject)
        opening.addEventListener('success', () => {
          const saving = opening.result.transaction('songs', 'readwrite')
          saving.objectStore('songs').put(song, song.videoId)
          saving.addEventListener('error', reject)
          saving.addEventListener('complete', () => {
            opening.result.close()
            resolve(null)
          })
        })
      })
    },
    {
      left: LEFT,
      leftInTab: LEFT_IN_TAB,
      song: GONE_OFFLINE,
      volume: DEVICES_VOLUME,
    }
  )
  await holdsAll(page)
}

/** What is still held a moment after the account left */
const leftAfter = async (page: Page) => {
  await page.waitForTimeout(WATCH_MS)
  if (
    (await page.evaluate(() => localStorage.getItem('playerVolume'))) !==
    DEVICES_VOLUME
  ) {
    throw new Error('the device lost its own volume')
  }
  return await stillHeld(page)
}

/** The account was deleted: the stores that still hold its things once the device has been told */
const deleted = async (view: View, origin: string) => {
  const { close, page, setAnswer } = await device(view)
  try {
    await fill({ page, setAnswer }, origin)
    setAnswer({ deleted: true, kind: 'nobody' })
    await page.reload({ waitUntil: 'load' })
    return await leftAfter(page)
  } finally {
    await close()
  }
}

/** The listener is back, and signs out: the stores that still hold the account's things */
const signedOut = async (view: View, origin: string) => {
  const { close, page, setAnswer } = await device(view)
  try {
    await fill({ page, setAnswer }, origin)
    // Never answered: the offline sync waits for it, and leaves the songs put there alone
    await page.route(/\/api\/me\/songs$/u, async () => {
      await page.waitForTimeout(LIMIT_MS)
    })
    let ended = false
    await page.route(/\/api\/auth\/sign-out$/u, async (route) => {
      ended = true
      setAnswer({ kind: 'nobody' })
      await route.fulfill({ json: { success: true } })
    })
    setAnswer(SIGNED_IN)
    await page.goto(`${origin}/you`, { waitUntil: 'load' })
    const button = page.getByRole('button', { exact: true, name: 'Sign Out' })
    await button.waitFor()
    await holdsAll(page)
    await button.click()
    const left = await leftAfter(page)
    if (!ended) {
      throw new Error('Sign Out never ended the session')
    }
    return left
  } finally {
    await close()
  }
}

const run = async (view: View, origin: string): Promise<Sample> => {
  const [looks, own, other, left, leftOut] = await Promise.all([
    Promise.all(
      PAGES.map(async (pathname) => await signedOutLook(view, origin, pathname))
    ),
    expired(view, origin),
    replaced(view, origin),
    deleted(view, origin),
    signedOut(view, origin),
  ])
  const flips = looks.filter((look) => look !== null)
  const notes = flips.map((look) => `signedOutPages: ${look}`)
  if (!(own.shown && own.kept)) {
    notes.push(
      `lostSongs: session expired: the bookmark is ${own.shown ? '' : 'not '}on the Library page, ${own.kept ? '' : 'not '}on the device`
    )
  }
  if (!own.sent) {
    notes.push('lostChanges: the unsent bookmark never reached its account')
  }
  if (other.sent || other.kept) {
    notes.push(
      `leakedChanges: another account signed in: the bookmark was ${other.sent ? '' : 'not '}sent to it, ${other.kept ? 'still' : 'not'} on the device`
    )
  }
  if (left.length > 0) {
    notes.push(`leftByDeleted: the account was deleted: ${left.join(', ')}`)
  }
  if (leftOut.length > 0) {
    notes.push(`leftBySignOut: signed out: ${leftOut.join(', ')}`)
  }
  return {
    notes,
    values: {
      leakedChanges: other.sent || other.kept ? 1 : 0,
      leftByDeleted: left.length,
      leftBySignOut: leftOut.length,
      lostChanges: own.sent ? 0 : 1,
      lostSongs: own.shown && own.kept ? 0 : 1,
      signedOutPages: flips.length,
    },
  }
}

/** A signed-in device whose sign-in check fails, or finds the session expired */
export const accountStateAudit =
  (view: View) =>
  async (
    ctx: BenchContext
  ): Promise<{ samples: Sample[]; errors: string[] }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // oxlint-disable-next-line promise/avoid-new -- settles when the limit passes
    const stuck = new Promise<{ samples: Sample[]; errors: string[] }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            errors: [`account state audit stuck for ${LIMIT_MS / 1000}s`],
            samples: [],
          })
        }, LIMIT_MS)
      }
    )
    try {
      return await Promise.race([
        run(view, ctx.origin)
          .then((sample) => ({ errors: [], samples: [sample] }))
          .catch((error: unknown) => ({
            errors: [
              (error instanceof Error ? error.message : String(error)).split(
                '\n'
              )[0],
            ],
            samples: [],
          })),
        stuck,
      ])
    } finally {
      clearTimeout(timer)
    }
  }

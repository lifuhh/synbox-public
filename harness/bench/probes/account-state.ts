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
//
// Each is a count, 0 when nothing is lost. A page whose sign-in check was never asked, or an expired session that
// shows no Sign In, measured nothing: an error, not a pass.

import type { Page } from 'playwright'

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

/** How /api/me answers: it fails, nobody is signed in, or an account */
type Answer =
  | { kind: 'fails' }
  | { kind: 'nobody' }
  | { kind: 'account'; me: typeof BENCH_ACCOUNT; afterMs: number }

const device = async (view: View) => {
  const { page, close } = await open(view.surface, { serviceWorkers: 'block' })
  let answer: Answer = { kind: 'fails' }
  let asked = 0
  const sent: string[] = []
  await signIn(page)
  // The latest route answers first
  await page.route(/\/api\/me(?:\/library)?$/u, async (route) => {
    const request = route.request()
    const isLibrary = request.url().endsWith('/library')
    if (isLibrary && answer.kind === 'account') {
      if (request.method() === 'POST') {
        sent.push(request.postData() ?? '')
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

const run = async (view: View, origin: string): Promise<Sample> => {
  const [looks, own, other] = await Promise.all([
    Promise.all(
      PAGES.map(async (pathname) => await signedOutLook(view, origin, pathname))
    ),
    expired(view, origin),
    replaced(view, origin),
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
  return {
    notes,
    values: {
      leakedChanges: other.sent || other.kept ? 1 : 0,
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

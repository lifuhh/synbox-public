// Whether a video is a song in Synbox's library: its lyrics row exists, the backend's own test
// (synbox-transcribe-whisper › services/discovery/library.py). Listens and likes are kept only for library songs,
// so a YouTube id pasted into a /v/ link adds nothing

export interface LibraryEnv {
  DB: D1Database
}

// `unknown`: the database didn't answer. Callers refuse the write
export type Membership = 'in' | 'out' | 'unknown'

// A song's row under the current id encoding and under the one used before the 2026-10 migration
// (synbox-transcribe-whisper › services/song_store.py); the backend reads both
const ENCODED_START: Record<string, string> = { '-': 'yt_h', _: 'yt_u' }
export const lyricsRowIds = (videoId: string) => {
  const start = ENCODED_START[videoId.charAt(0)]
  const current = start === undefined ? videoId : `${start}${videoId.slice(1)}`
  const legacy =
    /^[a-zA-Z0-9_]{1,36}$/u.test(videoId) && !videoId.startsWith('_')
      ? videoId
      : `yt_${videoId.split('-').join('_')}`
  return [...new Set([current, legacy])]
}

// A library song stays one for a day; a miss is asked again after a minute, so a song that just finished
// generating starts counting soon
const IN_SECONDS = 86_400
const OUT_SECONDS = 60
const cacheKey = (videoId: string) =>
  new Request(`https://api.synbox.io/__library/${videoId}`)

const askLibrary = async (
  db: D1Database,
  videoId: string
): Promise<Membership> => {
  const ids = lyricsRowIds(videoId)
  const places = ids.map((_, index) => `?${index + 1}`).join(', ')
  try {
    const row = await db
      .prepare(`select 1 from "lyrics" where "id" in (${places}) limit 1`)
      .bind(...ids)
      .first()
    return row === null ? 'out' : 'in'
  } catch (error) {
    console.error('library check: the database did not answer', error)
    return 'unknown'
  }
}

export const libraryMembership = async (
  env: LibraryEnv,
  videoId: string,
  // The colo's cache on Cloudflare; none in tests
  cache: Cache | undefined = 'caches' in globalThis ? caches.default : undefined
): Promise<Membership> => {
  const cached = await cache?.match(cacheKey(videoId))
  if (cached !== undefined) {
    return (await cached.text()) === 'in' ? 'in' : 'out'
  }
  const membership = await askLibrary(env.DB, videoId)
  if (membership !== 'unknown') {
    await cache?.put(
      cacheKey(videoId),
      new Response(membership, {
        headers: {
          'Cache-Control': `max-age=${membership === 'in' ? IN_SECONDS : OUT_SECONDS}`,
        },
      })
    )
  }
  return membership
}

// The local dev and preview servers pass the Worker's song reads (worker/src/lyrics.ts) on to the live one: the songs
// are in its database, which a local server can't reach. Read-only, and counted as any visitor's are

const WORKER = 'https://api.synbox.io'
const PATHS = /^\/api\/(?:lyrics|lyrics-dates|karaoke|song-info)\b/u

export const handleLyrics = async (
  request: Request
): Promise<Response | null> => {
  const url = new URL(request.url)
  if (!PATHS.test(url.pathname)) {
    return null
  }
  const headers = new Headers({ Accept: 'application/json' })
  const device = request.headers.get('x-synbox-device')
  if (device !== null) {
    headers.set('X-Synbox-Device', device)
  }
  try {
    return await fetch(`${WORKER}${url.pathname}${url.search}`, { headers })
  } catch {
    return Response.json({ code: 'unreachable' }, { status: 502 })
  }
}

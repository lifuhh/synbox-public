import type { YTPlayer, YTStateCode } from '@/lib/youtube/iframe-api'
import { loadYouTubeIframeApi, YTState } from '@/lib/youtube/iframe-api'

import { noteState } from './data-saving'
import { videoHost } from './video-layer'

// One YouTube player for the whole visit. iOS lets a media element make sound only after a tap has
// reached that element, and YouTube keeps one <video> per player across cueVideoById: so the player
// outlives every song and page, and one unmute lasts the visit. An iframe reloads whenever it moves in
// the document, so it never moves: video-layer.ts lays it over whichever stage is showing

export interface EngineListener {
  onReady: (player: YTPlayer) => void
  onStateChange: (state: YTStateCode) => void
  onError: (code: number) => void
  onAutoplayBlocked: () => void
}

interface Song {
  videoId: string
  start: number
}

const PLAYER_VARS = {
  cc_load_policy: 0,
  controls: 0,
  disablekb: 1,
  enablejsapi: 1,
  fs: 0,
  hl: 'en',
  iv_load_policy: 3,
  playsinline: 1,
  rel: 0,
}

let player: YTPlayer | null = null
let listener: EngineListener | null = null
let song: Song | null = null
let building = false
// Bumped on every rebuild, so a replaced player's late callbacks are dropped
let generation = 0
// The listener's playback speed for the visit (setEngineRate). A rebuilt player starts at 1, and YouTube doesn't say
// whether a newly cued song keeps the speed, so every start of playback puts it back
let rate = 1
const keepRate = (target: YTPlayer) => {
  if (target.getPlaybackRate() !== rate) {
    target.setPlaybackRate(rate)
  }
}

const create = async () => {
  generation += 1
  const mine = generation
  building = true
  const YT = await loadYouTubeIframeApi().catch(() => null)
  if (mine !== generation) {
    return
  }
  if (YT === null || song === null) {
    building = false
    return
  }
  const target = document.createElement('div')
  videoHost().replaceChildren(target)
  const asked = song
  const { videoId, start } = asked
  const created = new YT.Player(target, {
    events: {
      onAutoplayBlocked: () => {
        if (mine === generation) {
          listener?.onAutoplayBlocked()
        }
      },
      onError: ({ data }) => {
        if (mine === generation) {
          listener?.onError(data)
        }
      },
      onReady: () => {
        if (mine !== generation) {
          return
        }
        building = false
        player = created
        keepRate(created)
        listener?.onReady(created)
        // The song asked for may have changed while the player was being built
        if (song !== null && song !== asked) {
          created.cueVideoById({
            startSeconds: song.start,
            videoId: song.videoId,
          })
        } else {
          listener?.onStateChange(YTState.Cued)
        }
      },
      onStateChange: ({ data }) => {
        noteState(data)
        if (data === YTState.Playing) {
          keepRate(created)
        }
        if (mine === generation) {
          listener?.onStateChange(data)
        }
      },
    },
    height: '100%',
    host: 'https://www.youtube-nocookie.com',
    playerVars: {
      ...PLAYER_VARS,
      origin: window.location.origin,
      start: Math.floor(start),
    },
    videoId,
    width: '100%',
  })
}

// What hears from the player: the playback session (playback-session.ts), for the whole visit
export const listenToEngine = (next: EngineListener) => {
  listener = next
}

// Cues a song, ready to play from `start`; the first one builds the player, and one asked for while it is being built
// is cued once it is ready
export const loadSong = (videoId: string, start: number) => {
  song = { start, videoId }
  if (player) {
    player.cueVideoById({ startSeconds: start, videoId })
  } else if (!building) {
    void create()
  }
}

// Plays every song this visit at `next` times its speed
export const setEngineRate = (next: number) => {
  rate = next
  if (player) {
    keepRate(player)
  }
}

// The speed the video plays at now, as YouTube reports it: what the lyrics' clocks run on, so they keep to the video
// even where YouTube refused a speed
export const engineRate = (): number => {
  const reported = player?.getPlaybackRate()
  return typeof reported === 'number' && reported > 0 ? reported : 1
}

// The speeds the playing video allows; empty until the player is ready
export const engineRates = (): number[] =>
  player?.getAvailablePlaybackRates() ?? []

// A last resort for an embed that stopped answering: a new player, so the next unmute is a new one too
export const rebuildEngine = (start: number) => {
  if (song === null) {
    return
  }
  song = { ...song, start }
  player?.destroy()
  player = null
  void create()
}

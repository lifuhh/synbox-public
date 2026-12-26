import {
  forgetPlace,
  holdUpdateForSong,
  keptRepeat,
  keptStart,
} from '@/lib/listening/song-hold'
import type { RepeatMode } from '@/lib/listening/song-hold'
import type { YTPlayer, YTStateCode } from '@/lib/youtube/iframe-api'
import { YTState } from '@/lib/youtube/iframe-api'

import { holdReading, NO_READING } from './player-reading'
import { clampSeek } from './seek-steps'
import { listenToEngine, loadSong, rebuildEngine } from './youtube-engine'
import type { YouTubeQuirks } from './youtube-quirks'
import { DEFAULT_YOUTUBE_QUIRKS } from './youtube-quirks'

// The one song playing, for the whole visit and outside any page: which song, what it is doing, its end, Repeat, its
// sound, and getting it going again when YouTube stops trying. The player page and the installed app's mini bar show
// it and send it commands (use-playback.ts); only this file talks to YouTube's player, which youtube-engine.ts builds

export type StagePhase =
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'starting' }
  // Unsettled while the cover is held after a resume (quirks.coverHoldMs)
  | { kind: 'playing'; settled: boolean }
  | { kind: 'buffering' }
  | { kind: 'paused' }
  | { kind: 'ended' }
  | { kind: 'error'; code: number }
  // Never got going, even on a player built again (STALL_MS): waits for Retry
  | { kind: 'stalled' }

export interface PlayerVolume {
  level: number
  muted: boolean
}

export interface Playback {
  videoId: string | null
  phase: StagePhase
  // Playing, or about to: the song asked for is on its way, or this one's end leads to another. False once nothing is
  // coming (paused, over, refused, stalled)
  going: boolean
  // The browser refused the song sound, so it plays muted until a press gives it (setVolume)
  refused: boolean
  // For this song only: another one starts without it
  repeat: RepeatMode
}

// What shows the song now: the player page's stage or the mini bar
export interface Surface {
  // Plays what comes after the song; undefined when nothing does
  onOver?: () => void
  onEvent?: (message: string) => void
  // Whether the song goes on once this is gone, for one that comes later
  keepsPlaying?: () => boolean
}

// How long after a song comes back from the mini bar a pause it didn't ask for is undone
const CARRIED_ON_MS = 1500

// A play YouTube has not answered at all by then: no buffering, no playing, no refusal
const START_CHECK_MS = 1500
// A song still loading, or buffering towards its first frame, this long has an embed that stopped trying (YouTube
// retries a dropped connection within seconds on its own): the player is built again once, then the song stops
// spinning and offers Retry
const STALL_MS = 10_000

// How long YouTube takes to report a mute or volume it was asked for
const VERIFY_MS = 500
// While a song plays the check also runs on its own, for any change no event announced (YouTube's own)
const VERIFY_EVERY_MS = 2000
// Re-applying the control's setting more often than this means YouTube won't take it; it is left to the next change
const VERIFY_TRIES = 3

// Past this a song sent back to its start is playing again: a player just sent back can say 0 for a moment, then the
// end once more
const RESTARTED_SEC = 1

// Repeat's order: off, over and over, one more time, off
const NEXT_REPEAT: Record<RepeatMode, RepeatMode> = {
  forever: 'once',
  off: 'forever',
  once: 'off',
}

// YouTube's own mute and volume against the control's, read back once YouTube has had time to apply a change.
// `mute`/`level`: sound the control doesn't show (or the wrong level), so the control's setting is applied again.
// `blocked`: silent while the control shows sound and the song plays, as when the browser kept it muted; the
// control then shows it muted, with Tap to Unmute. A paused song makes no sound, so a silent one waits for its play
export type VolumeDrift = 'none' | 'mute' | 'level' | 'blocked'
export const volumeDrift = (
  want: PlayerVolume,
  heard: { muted: boolean; volume: number },
  playing: boolean
): VolumeDrift => {
  if (heard.muted !== want.muted) {
    if (!heard.muted) {
      return 'mute'
    }
    return playing ? 'blocked' : 'none'
  }
  if (
    !want.muted &&
    Math.abs(heard.volume - Math.round(want.level * 100)) > 1
  ) {
    return 'level'
  }
  return 'none'
}

const nextPhase = (
  current: StagePhase,
  reported: YTStateCode,
  stopped: boolean
): StagePhase => {
  switch (reported) {
    case YTState.Playing: {
      // Resuming from a pause has no cover to hold
      const settled =
        current.kind === 'playing' ||
        current.kind === 'buffering' ||
        current.kind === 'paused'
      return { kind: 'playing', settled }
    }
    case YTState.Buffering: {
      return current.kind === 'ready' || current.kind === 'starting'
        ? { kind: 'starting' }
        : { kind: 'buffering' }
    }
    case YTState.Paused: {
      return stopped ? { kind: 'ended' } : { kind: 'paused' }
    }
    case YTState.Cued: {
      return { kind: 'ready' }
    }
    case YTState.Ended:
    case YTState.Unstarted: {
      return current
    }
    default: {
      return current
    }
  }
}

let state: Playback = {
  going: false,
  phase: { kind: 'loading' },
  refused: false,
  repeat: 'off',
  videoId: null,
}
const subscribers = new Set<() => void>()
const frameListeners = new Set<(time: number) => void>()

let surface: { readonly current: Surface } | null = null
let player: YTPlayer | null = null
let quirks: YouTubeQuirks = DEFAULT_YOUTUBE_QUIRKS
let volume: PlayerVolume = { level: 1, muted: false }
let reading = NO_READING

// A song was asked to play, or follows an end, though nothing plays yet (Playback.going). Showing one is not asking
let expected = false
// Asked to play while still loading: it does once it is cued
let wish: { muted: boolean } | null = null
let silentPlay = false
// The player is built again once per song
let rebuilt = false
// Repeat sent the song back to its start, and it hasn't got there
let restarting = false
// The end guard paused the song: it is over, not paused
let stoppedByGuard = false
// The song ended while nothing showed it (the mini bar handing it back to a page still loading)
let unheardEnd = false
let carriedOnUntil = 0
let verifyTries = 0

type Timer = ReturnType<typeof setTimeout> | undefined
let startCheck: Timer
let stallTimer: Timer
let settleTimer: Timer
let verifyTimer: Timer
let verifyEvery: ReturnType<typeof setInterval> | undefined
// The phase the timers run for (followPhase)
let followed: StagePhase['kind'] | null = null
let frame = 0

const log = (message: string) => {
  surface?.current.onEvent?.(message)
}

const isOneOf = (phase: StagePhase, ...kinds: StagePhase['kind'][]) =>
  kinds.includes(phase.kind)
const underWay = (phase: StagePhase) => isOneOf(phase, 'playing', 'buffering')

const read = () => {
  // Until the song asked for is cued, the player's clock is the one before's
  reading = holdReading(
    reading,
    player === null || state.phase.kind === 'loading'
      ? null
      : { duration: player.getDuration(), time: player.getCurrentTime() }
  )
  return reading
}

holdUpdateForSong(() => ({
  ...read(),
  going: state.going,
  repeat: state.repeat,
  videoId: state.videoId,
}))

const wantedVolume = (): PlayerVolume => ({
  level: volume.level,
  muted: volume.muted || state.refused,
})
const applyVolume = () => {
  const { level, muted } = wantedVolume()
  player?.setVolume(Math.round(level * 100))
  if (muted) {
    player?.mute()
  } else {
    player?.unMute()
  }
}

// Every change to what is shown goes through here
const update = (change: Partial<Omit<Playback, 'going'>> = {}) => {
  const phase = change.phase ?? state.phase
  const next: Playback = {
    ...state,
    ...change,
    going:
      isOneOf(phase, 'playing', 'buffering', 'starting') ||
      (expected && isOneOf(phase, 'loading', 'ready', 'ended')),
  }
  if (
    next.phase === state.phase &&
    next.going === state.going &&
    next.refused === state.refused &&
    next.repeat === state.repeat &&
    next.videoId === state.videoId
  ) {
    return
  }
  state = next
  for (const subscriber of subscribers) {
    subscriber()
  }
}

// The control must never show muted over a song that plays aloud, or the reverse: after every change and every start
// of playback, what YouTube reports is checked against it (volumeDrift)
const checkVolume = () => {
  if (player === null) {
    return
  }
  const drift = volumeDrift(
    wantedVolume(),
    { muted: player.isMuted(), volume: player.getVolume() },
    underWay(state.phase)
  )
  if (drift === 'none') {
    verifyTries = 0
    return
  }
  log(`volume drift: ${drift}`)
  if (drift === 'blocked') {
    update({ refused: true })
    return
  }
  verifyTries += 1
  if (verifyTries <= VERIFY_TRIES) {
    applyVolume()
    verifyTimer = setTimeout(checkVolume, VERIFY_MS)
  }
}
const verifyVolume = () => {
  clearTimeout(verifyTimer)
  verifyTimer = setTimeout(checkVolume, VERIFY_MS)
}

const dropCaptions = () => {
  if (quirks.unloadCaptions) {
    player?.unloadModule?.('captions')
    player?.unloadModule?.('cc')
  }
}

// A new player for the same song, from where it was, which plays once cued if `then` says so
const rebuild = (then: typeof wish) => {
  clearTimeout(startCheck)
  wish = then
  player = null
  followed = null
  update({ phase: { kind: 'loading' } })
  rebuildEngine(reading.time)
}

const handleStall = () => {
  const { kind } = state.phase
  if (rebuilt) {
    log(`stalled ${kind}`)
    wish = null
    expected = false
    update({ phase: { kind: 'stalled' } })
    return
  }
  rebuilt = true
  log(`stalled ${kind}, rebuilding`)
  // One still loading plays if it was asked to by then; the page asks once it is ready
  rebuild(kind === 'starting' ? { muted: silentPlay } : wish)
}

// What the song's end leads to: it starts again, it was already sent back and hasn't got there (seconds, on a slow
// connection), or it is over. Repeat Once is used up by the first answer
const atEnd = (): 'restart' | 'restarting' | 'over' => {
  if (restarting) {
    return 'restarting'
  }
  if (state.repeat === 'off') {
    return 'over'
  }
  restarting = true
  if (state.repeat === 'once') {
    update({ repeat: 'off' })
  }
  return 'restart'
}

// The song is over: whatever shows it plays the next one
const leadOn = () => {
  const over = surface?.current.onOver
  unheardEnd = surface === null
  expected = over !== undefined
  update({ phase: { kind: 'ended' } })
  over?.()
}
const finish = () => {
  if (state.phase.kind !== 'ended') {
    leadOn()
  }
}

// Once a frame while the song plays or something follows its clock
const clockRuns = () =>
  state.phase.kind === 'playing' || frameListeners.size > 0
const tick = () => {
  const { duration, time } = read()
  const guard = quirks.endGuardSec
  if (time < duration - guard) {
    if (time > RESTARTED_SEC) {
      restarting = false
    }
  } else if (guard > 0 && duration > 0 && state.phase.kind === 'playing') {
    const end = atEnd()
    if (end === 'restart') {
      log('end guard: repeat')
      player?.seekTo(0, true)
    } else if (end === 'over') {
      log('end guard: stop')
      stoppedByGuard = true
      player?.pauseVideo()
      finish()
    }
  }
  for (const listener of frameListeners) {
    listener(time)
  }
  frame = clockRuns() ? requestAnimationFrame(tick) : 0
}
const runClock = () => {
  if (frame === 0 && clockRuns()) {
    frame = requestAnimationFrame(tick)
  }
}

// The timers a phase runs on, while something shows the song
const followPhase = () => {
  if (state.phase.kind === followed) {
    return
  }
  followed = state.phase.kind
  clearTimeout(stallTimer)
  clearInterval(verifyEvery)
  if (surface !== null && state.videoId !== null) {
    if (isOneOf(state.phase, 'loading', 'starting')) {
      stallTimer = setTimeout(handleStall, STALL_MS)
    } else if (state.phase.kind === 'playing') {
      verifyEvery = setInterval(verifyVolume, VERIFY_EVERY_MS)
    }
  }
  runClock()
}
subscribers.add(followPhase)

// Asks YouTube to play. False for a song still loading, which plays once it is cued
const ask = (silent: boolean) => {
  expected = true
  const { kind } = state.phase
  if (kind === 'loading') {
    wish = { muted: silent }
    update()
    return false
  }
  if (silent) {
    player?.mute()
  }
  if (kind === 'ended') {
    player?.seekTo(0, true)
  }
  if (kind === 'ready') {
    update({ phase: { kind: 'starting' } })
  }
  silentPlay = silent
  player?.playVideo()
  clearTimeout(startCheck)
  return true
}

// Browsers allow a play without a gesture only when YouTube is muted before it is asked. One with no answer at all
// means the embed hangs (after another app's audio cut in)
const playMuted = () => {
  if (!ask(true)) {
    return
  }
  startCheck = setTimeout(() => {
    if (!rebuilt) {
      rebuilt = true
      log('start check: no answer, rebuilding')
      rebuild({ muted: true })
    }
  }, START_CHECK_MS)
}

// A song refused sound plays muted. One refused even muted (iOS Low Power Mode) waits for a tap
const refuse = () => {
  clearTimeout(startCheck)
  if (silentPlay) {
    expected = false
    update(state.phase.kind === 'starting' ? { phase: { kind: 'ready' } } : {})
    return
  }
  update({ refused: true })
  playMuted()
}

// A refused play usually comes with onAutoplayBlocked; one with no answer at all counts as refused
export const play = () => {
  if (ask(false)) {
    startCheck = setTimeout(() => {
      log('start check: no answer')
      refuse()
    }, START_CHECK_MS)
  }
}

export const pause = () => {
  clearTimeout(startCheck)
  carriedOnUntil = 0
  wish = null
  expected = false
  unheardEnd = false
  player?.pauseVideo()
  // One not under way yet: YouTube may have no pause to report
  update(state.phase.kind === 'starting' ? { phase: { kind: 'ready' } } : {})
}

// After a stall, a new player. After YouTube's error, the song once more on the one there is, which keeps the sound
// an iPhone gave it
export const retry = () => {
  log('retry')
  expected = true
  if (state.phase.kind === 'error' && state.videoId !== null) {
    wish = { muted: false }
    update({ phase: { kind: 'loading' } })
    loadSong(state.videoId, reading.time)
    return
  }
  rebuild({ muted: false })
}

export const togglePlay = () => {
  // 'starting' is not playing yet: a press there must (re)start playback, which also gives the browser the user
  // gesture an unmuted start needs
  if (underWay(state.phase)) {
    pause()
  } else if (isOneOf(state.phase, 'stalled', 'error')) {
    retry()
  } else {
    play()
  }
}

// Shows `videoId`, ready to play from `from`, or from where an app update left it (song-hold.ts). The song already here
// goes on as it is, where it is (back from the mini bar), unless it never got going, or a link asks for another time of
// one not played yet
export const openSong = (videoId: string, from = 0) => {
  const { phase } = state
  const start = from || keptStart(videoId)
  if (
    state.videoId === videoId &&
    !isOneOf(phase, 'error', 'stalled') &&
    (start === 0 ||
      start === reading.time ||
      !isOneOf(phase, 'loading', 'ready'))
  ) {
    // One YouTube pauses by itself straight away (WebKit stops a muted autoplay when the video moves to its stage)
    // plays on: the listener never asked for that pause
    carriedOnUntil =
      phase.kind === 'playing' ? performance.now() + CARRIED_ON_MS : 0
    return
  }
  clearTimeout(startCheck)
  // The one before led here, and its page plays it once it is ready
  expected &&= phase.kind === 'ended'
  wish = null
  rebuilt = false
  restarting = false
  stoppedByGuard = false
  unheardEnd = false
  carriedOnUntil = 0
  reading = { duration: 0, time: start }
  followed = null
  update({
    phase: { kind: 'loading' },
    repeat: state.videoId === videoId ? state.repeat : keptRepeat(videoId),
    videoId,
  })
  loadSong(videoId, start)
}

export const seek = (seconds: number) => {
  if (player === null) {
    return
  }
  stoppedByGuard = false
  player.seekTo(clampSeek(seconds, read().duration, quirks.endGuardSec), true)
  dropCaptions()
}

// The saved volume, as whatever shows the song has it. A refusal stands
export const syncVolume = (next: PlayerVolume) => {
  if (next.level === volume.level && next.muted === volume.muted) {
    return
  }
  volume = next
  applyVolume()
  verifyTries = 0
  verifyVolume()
}

// The listener's own volume, which ends a refusal. Called inside their press: the unmute, and a play YouTube passes
// straight to its <video>, reach the element while the browser still counts the press, which lets it make sound for
// the rest of the visit
export const setVolume = (next: PlayerVolume) => {
  const wasMuted = wantedVolume().muted
  volume = next
  update({ refused: false })
  applyVolume()
  if (wasMuted && !next.muted && underWay(state.phase)) {
    player?.playVideo()
  }
  verifyTries = 0
  verifyVolume()
}

export const cycleRepeat = () => {
  update({ repeat: NEXT_REPEAT[state.repeat] })
}

export const setQuirks = (next: YouTubeQuirks) => {
  if (quirks.unloadCaptions && !next.unloadCaptions) {
    player?.loadModule?.('captions')
  }
  quirks = next
  dropCaptions()
}

export const getTime = () => read().time
export const getDuration = () => read().duration
export const getPlayback = () => state

export const subscribePlayback = (subscriber: () => void) => {
  subscribers.add(subscriber)
  return () => {
    subscribers.delete(subscriber)
  }
}

export const subscribeFrame = (listener: (time: number) => void) => {
  frameListeners.add(listener)
  runClock()
  return () => {
    frameListeners.delete(listener)
  }
}

// An embed that couldn't load without a connection (still loading, or YouTube's error) is built again once the phone
// is back online; a player that loaded is left
const handleOnline = () => {
  if (isOneOf(state.phase, 'loading', 'error', 'stalled')) {
    rebuild(state.phase.kind === 'loading' ? wish : null)
  }
}

// The stage or the mini bar showing the song; a newer one takes its place. Leaving pauses the song, unless another
// one takes it in the same commit (the player page handing it to the mini bar) or the one leaving keeps it going (the
// mini bar handing it back to a page that comes once it has loaded)
export const attachSurface = (next: { readonly current: Surface }) => {
  surface = next
  followed = null
  followPhase()
  window.addEventListener('online', handleOnline)
  // Once React has committed: a page may open another song in the same commit, which is not over
  queueMicrotask(() => {
    if (unheardEnd && surface === next) {
      leadOn()
    }
  })
  return () => {
    if (surface !== next) {
      return
    }
    const keepPlaying = next.current.keepsPlaying?.() === true
    surface = null
    queueMicrotask(() => {
      if (surface !== null) {
        return
      }
      window.removeEventListener('online', handleOnline)
      followed = null
      followPhase()
      if (!keepPlaying) {
        pause()
      }
    })
  }
}

const STATE_NAMES: Record<YTStateCode, string> = {
  [YTState.Unstarted]: 'UNSTARTED',
  [YTState.Ended]: 'ENDED',
  [YTState.Playing]: 'PLAYING',
  [YTState.Paused]: 'PAUSED',
  [YTState.Buffering]: 'BUFFERING',
  [YTState.Cued]: 'CUED',
}

const handleState = (reported: YTStateCode) => {
  log(`state ${STATE_NAMES[reported] ?? reported}`)
  // Until the song asked for is cued, what YouTube reports is about the one before
  if (state.phase.kind === 'loading' && reported !== YTState.Cued) {
    return
  }
  if (reported === YTState.Paused && performance.now() < carriedOnUntil) {
    carriedOnUntil = 0
    player?.playVideo()
    return
  }
  // A tab in the background draws no frames, so the end guard misses the end and YouTube reports it
  if (reported === YTState.Ended) {
    if (atEnd() === 'over') {
      finish()
    } else {
      player?.seekTo(0, true)
      player?.playVideo()
    }
    return
  }
  if (reported === YTState.Buffering || reported === YTState.Playing) {
    clearTimeout(startCheck)
  }
  if (reported === YTState.Playing) {
    stoppedByGuard = false
    forgetPlace()
    verifyVolume()
    dropCaptions()
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      if (state.phase.kind === 'playing') {
        update({ phase: { kind: 'playing', settled: true } })
      }
    }, quirks.coverHoldMs)
  }
  update({ phase: nextPhase(state.phase, reported, stoppedByGuard) })
  if (reported === YTState.Cued && wish !== null) {
    const { muted } = wish
    wish = null
    if (muted) {
      playMuted()
    } else {
      play()
    }
  }
}

listenToEngine({
  onAutoplayBlocked: () => {
    log('autoplay blocked')
    refuse()
  },
  onError: (code) => {
    clearTimeout(startCheck)
    log(`error ${code}`)
    wish = null
    expected = false
    update({ phase: { code, kind: 'error' } })
  },
  onReady: (ready) => {
    player = ready
    applyVolume()
    verifyVolume()
    dropCaptions()
    log('ready')
  },
  onStateChange: handleState,
})

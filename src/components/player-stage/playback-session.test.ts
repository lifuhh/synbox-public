// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'

import type { YTPlayerOptions, YTStateCode } from '@/lib/youtube/iframe-api'
import { YTState } from '@/lib/youtube/iframe-api'

// YouTube's player as the page sees it: its state and clock are the last ones the embed reported, so after a cue it
// still answers for the song before until the embed reports the new one
class FakePlayer {
  static built: FakePlayer[] = []
  asked: string[] = []
  time = 0
  private muted = false
  private readonly events: YTPlayerOptions['events']
  constructor(_element: HTMLElement, options: YTPlayerOptions) {
    this.events = options.events
    FakePlayer.built.push(this)
  }
  report(state: YTStateCode) {
    this.events?.onStateChange?.({ data: state })
  }
  ready() {
    this.events?.onReady?.()
  }
  fail() {
    this.events?.onError?.({ data: 5 })
  }
  cueVideoById({ videoId }: { videoId: string }) {
    this.asked.push(`cue ${videoId}`)
  }
  playVideo() {
    this.asked.push('play')
  }
  pauseVideo() {
    this.asked.push('pause')
  }
  seekTo(seconds: number) {
    this.asked.push(`seek ${seconds}`)
  }
  mute() {
    this.muted = true
  }
  unMute() {
    this.muted = false
  }
  isMuted() {
    return this.muted
  }
  setVolume = vi.fn()
  destroy = vi.fn()
  getVolume = vi.fn(() => 100)
  getDuration = vi.fn(() => 200)
  getCurrentTime = () => this.time
  getPlaybackRate = vi.fn(() => 1)
}

let frames: (() => void)[] = []
const nextFrame = () => {
  const due = frames
  frames = []
  for (const frame of due) {
    frame()
  }
}

// The session is one for the visit, so every test gets a visit of its own
const visit = async () => {
  vi.resetModules()
  FakePlayer.built = []
  Reflect.set(window, 'YT', { Player: FakePlayer })
  const session = await import('./playback-session')
  const player = () => {
    const last = FakePlayer.built.at(-1)
    if (last === undefined) {
      throw new Error('no player was built')
    }
    return last
  }
  const started = async (videoId: string) => {
    session.openSong(videoId)
    session.play()
    await vi.advanceTimersByTimeAsync(1)
    player().ready()
    player().report(YTState.Playing)
    player().time = 5
    nextFrame()
  }
  const end = () => {
    player().time = 199.5
    nextFrame()
  }
  return {
    end,
    phase: () => session.getPlayback().phase.kind,
    player,
    session,
    started,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  frames = []
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('one end plays one next song, however long YouTube answers for the song before', async () => {
  const { end, phase, player, session, started } = await visit()
  const songs = ['b', 'c', 'd']
  session.attachSurface({
    current: {
      onOver: () => {
        session.openSong(songs.shift() ?? 'none')
        session.play()
      },
    },
  })
  await started('a')
  player().asked = []
  end()
  // The embed hasn't heard of the cue: it still plays the first song's end, then reports its pause
  nextFrame()
  nextFrame()
  player().report(YTState.Playing)
  player().report(YTState.Ended)
  player().report(YTState.Paused)
  nextFrame()
  expect(player().asked).toEqual(['pause', 'cue b'])
  expect(phase()).toBe('loading')
  expect(session.getTime()).toBe(0)
  expect(session.getPlayback().going).toBe(true)

  player().report(YTState.Cued)
  expect(player().asked.at(-1)).toBe('play')
  player().report(YTState.Playing)
  expect(session.getPlayback()).toMatchObject({
    phase: { kind: 'playing' },
    videoId: 'b',
  })
  expect(songs).toEqual(['c', 'd'])
})

test('Repeat goes on until it is turned off, and Repeat Once plays one more time', async () => {
  const { end, phase, player, session, started } = await visit()
  session.attachSurface({ current: {} })
  await started('a')
  session.cycleRepeat()
  for (let round = 0; round < 3; round += 1) {
    player().asked = []
    end()
    // However long the seek back takes, and though the player says 0 before the end once more, it isn't a second end
    end()
    player().time = 0
    nextFrame()
    end()
    expect(player().asked).toEqual(['seek 0'])
    player().time = 2
    nextFrame()
  }
  session.cycleRepeat()
  expect(session.getPlayback().repeat).toBe('once')
  end()
  expect(session.getPlayback().repeat).toBe('off')
  player().time = 2
  nextFrame()
  expect(phase()).toBe('playing')
  end()
  expect(phase()).toBe('ended')
  expect(session.getPlayback().going).toBe(false)
})

test('another song starts without Repeat, and coming back does not bring it back', async () => {
  const { session, started } = await visit()
  await started('a')
  session.cycleRepeat()
  session.openSong('b')
  expect(session.getPlayback().repeat).toBe('off')
  session.openSong('a')
  expect(session.getPlayback().repeat).toBe('off')
})

test('Repeat comes back with the song after an app update, and not with another song', async () => {
  const { player, session, started } = await visit()
  await started('a')
  session.cycleRepeat()
  player().time = 50
  const { leavePage } = await import('@/lib/update-hold')
  leavePage()
  const { session: updated } = await visit()
  updated.openSong('b')
  expect(updated.getPlayback().repeat).toBe('off')
  updated.openSong('a')
  expect(updated.getPlayback().repeat).toBe('forever')
})

test('a song that never starts is built again once, then waits for Retry', async () => {
  const { phase, player, session, started } = await visit()
  session.attachSurface({ current: {} })
  await started('a')
  session.openSong('b')
  session.play()
  player().report(YTState.Cued)
  player().report(YTState.Buffering)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(FakePlayer.built).toHaveLength(2)
  player().ready()
  expect(player().asked).toEqual(['play'])
  player().report(YTState.Buffering)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(phase()).toBe('stalled')
  expect(session.getPlayback().going).toBe(false)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(FakePlayer.built).toHaveLength(2)

  session.togglePlay()
  await vi.advanceTimersByTimeAsync(1)
  expect(FakePlayer.built).toHaveLength(3)
  player().ready()
  player().report(YTState.Playing)
  expect(phase()).toBe('playing')
})

test('a song that failed offline is built again once back online, and waits for Play', async () => {
  const { phase, player, session, started } = await visit()
  session.attachSurface({ current: {} })
  await started('a')
  player().fail()
  expect(phase()).toBe('error')
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(1)
  player().ready()
  expect(phase()).toBe('ready')
  expect(player().asked).toEqual([])
})

test('the song goes on from one surface to the next and pauses with the last', async () => {
  const { phase, player, session, started } = await visit()
  const leavePage = session.attachSurface({ current: {} })
  await started('a')
  player().asked = []
  leavePage()
  const leaveBar = session.attachSurface({ current: {} })
  await vi.advanceTimersByTimeAsync(1)
  session.openSong('a')
  expect(player().asked).toEqual([])
  expect(phase()).toBe('playing')
  leaveBar()
  await vi.advanceTimersByTimeAsync(1)
  expect(player().asked).toEqual(['pause'])
})

test('a song only shown is not on its way: over with nothing next, or opened without a play', async () => {
  const { end, phase, player, session, started } = await visit()
  session.attachSurface({ current: {} })
  await started('a')
  end()
  session.openSong('a')
  expect(phase()).toBe('ended')
  expect(session.getPlayback().going).toBe(false)

  session.play()
  player().report(YTState.Playing)
  session.openSong('b')
  expect(session.getPlayback().going).toBe(false)
  player().report(YTState.Cued)
  expect(phase()).toBe('ready')
  expect(session.getPlayback().going).toBe(false)
})

test('a song that follows an end is on its way until its page plays it', async () => {
  const { end, player, session, started } = await visit()
  session.attachSurface({
    current: {
      onOver: () => {
        session.openSong('b')
      },
    },
  })
  await started('a')
  end()
  expect(session.getPlayback().going).toBe(true)
  player().report(YTState.Cued)
  expect(session.getPlayback()).toMatchObject({
    going: true,
    phase: { kind: 'ready' },
    videoId: 'b',
  })
  session.pause()
  expect(session.getPlayback().going).toBe(false)
})

// The bar hands the song to a page still loading, and it ends before the page shows
const endsUnheard = async () => {
  const v = await visit()
  const leaveBar = v.session.attachSurface({
    current: { keepsPlaying: () => true },
  })
  await v.started('a')
  leaveBar()
  await vi.advanceTimersByTimeAsync(1)
  v.end()
  return v
}

test('a song that ends between two surfaces is followed once the next one shows', async () => {
  const { player, session } = await endsUnheard()
  const onOver = vi.fn<() => void>()
  session.attachSurface({ current: { onOver } })
  session.openSong('a')
  // Not inside the attach, which runs while React commits: the bar flushes a render of its own
  expect(onOver).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  // YouTube's own end, after the guard's stop
  player().report(YTState.Ended)
  expect(onOver).toHaveBeenCalledTimes(1)
  expect(session.getPlayback().going).toBe(true)
})

test('an end nothing heard does not skip another song opened since', async () => {
  const { session } = await endsUnheard()
  const onOver = vi.fn<() => void>()
  session.attachSurface({ current: { onOver } })
  session.openSong('b')
  await vi.advanceTimersByTimeAsync(1)
  expect(onOver).not.toHaveBeenCalled()
  expect(session.getPlayback().videoId).toBe('b')
})

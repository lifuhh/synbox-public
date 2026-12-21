// @vitest-environment happy-dom
import { expect, test } from 'vite-plus/test'

import type { YTPlayerOptions, YTStateCode } from '@/lib/youtube/iframe-api'
import { YTState } from '@/lib/youtube/iframe-api'

import { connectEngine, heldSong, loadSong } from './youtube-engine'

// YouTube's player as the page sees it: its state is the last one the embed reported, so after a cue it still
// answers for the song before until the embed reports the new one
class FakePlayer {
  static last: FakePlayer | null = null
  state: YTStateCode = YTState.Cued
  cued: string[] = []
  private readonly events: YTPlayerOptions['events']
  constructor(_element: HTMLElement, options: YTPlayerOptions) {
    this.events = options.events
    FakePlayer.last = this
  }
  report(state: YTStateCode) {
    this.state = state
    this.events?.onStateChange?.({ data: state })
  }
  ready() {
    this.events?.onReady?.()
  }
  cueVideoById({ videoId }: { videoId: string }) {
    this.cued.push(videoId)
  }
  getPlayerState() {
    return this.state
  }
  getPlaybackRate() {
    return 1
  }
  setPlaybackRate() {
    // Not read here
  }
  pauseVideo() {
    // Not read here
  }
}

test('a song asked for is not held until the player reports it cued', async () => {
  Reflect.set(window, 'YT', { Player: FakePlayer })
  connectEngine({
    onAutoplayBlocked: () => {
      // Not read here
    },
    onError: () => {
      // Not read here
    },
    onReady: () => {
      // Not read here
    },
    onStateChange: () => {
      // Not read here
    },
  })
  loadSong('aaaaaaaaaaa')
  await expect.poll(() => FakePlayer.last).not.toBeNull()
  const player = FakePlayer.last
  if (player === null) {
    throw new Error('no player was built')
  }
  player.ready()
  player.report(YTState.Playing)
  expect(heldSong()).toEqual({ state: YTState.Playing, videoId: 'aaaaaaaaaaa' })

  // The next song is asked for while the first still plays: the embed has not answered, so the player's state is
  // the first song's. Read as the second song's, the mini bar took it as already at its end and skipped on
  loadSong('bbbbbbbbbbb')
  expect(player.cued).toEqual(['bbbbbbbbbbb'])
  expect(heldSong()).toBeNull()

  player.report(YTState.Cued)
  expect(heldSong()).toBeNull()
  player.report(YTState.Playing)
  expect(heldSong()).toEqual({ state: YTState.Playing, videoId: 'bbbbbbbbbbb' })
  // Held under way, it is kept where it is: not cued again
  expect(loadSong('bbbbbbbbbbb')).toBe(YTState.Playing)
  expect(player.cued).toEqual(['bbbbbbbbbbb'])
})

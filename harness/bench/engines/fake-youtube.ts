// A stand-in for YouTube's iframe player, for audits of what the app does around a song: its end, a player that never
// starts, a lost connection. The real one can't be driven there: a headless browser stalls on the seek that would
// reach a song's end, and no switch makes an embed hang. It is installed before the app's code (an init script), and
// the app takes it in place of the iframe API (src/lib/youtube/iframe-api.ts asks for `window.YT` first).
//
// What it keeps of the real one, because the app's rules rest on it:
// - A command reaches the embed later and its answer comes back later still (LAG_MS each way), and every getter
//   answers from the embed's last report. After a cue it still tells the song before.
// - A cued song is silent until played, and playing starts with Buffering.
// - Its iframe reloads when it moves in the document (`loads`).
// - With `needsTap`, sound is refused until a press by the browser's own input (not a script's click) has reached this
//   player, and a new player has to be pressed again, as on an iPhone.

/* oxlint-disable unicorn/consistent-function-scoping, max-classes-per-file -- install() is serialised with toString() and injected into the page, so everything it uses lives inside it */

import type { Page } from 'playwright'

export interface FakePlan {
  /** Songs whose player buffers for good, on a rebuilt player too: an embed that stopped trying */
  stuck: string[]
  /** No connection: a play answers with an error */
  offline: boolean
  /** Sound is refused until a press by the browser's own input has reached the player */
  needsTap: boolean
}

export interface FakeEvent {
  /** performance.now() */
  at: number
  what: 'build' | 'destroy' | 'cue' | 'play' | 'pause' | 'restart' | 'seek'
  videoId: string
}

export interface FakeState {
  /** What the embed is doing now, not what it last told the page */
  videoId: string
  playing: boolean
  muted: boolean
  time: number
  /** Where in the song it last began to play: what a page that stalls right after can no longer read from `time` */
  began: number | null
  /** performance.now() as `time` was read: how far a song moved is judged by the page's own clock, never the harness's */
  at: number
  /** Players built so far, and times this one's iframe loaded: 1 unless it was moved in the document */
  builds: number
  loads: number
}

declare global {
  interface Window {
    __yt: {
      log: FakeEvent[]
      plan: FakePlan
      state: () => FakeState | null
      /** The playing song's clock put at `sec` seconds before its end */
      nearEnd: (sec: number) => void
    }
  }
}

const install = (given: FakePlan) => {
  const LAG_MS = 60
  const READY_MS = 200
  const START_MS = 200
  const TICK_MS = 100
  const LENGTH_SEC = 200
  const UNSTARTED = -1
  const ENDED = 0
  const PLAYING = 1
  const PAUSED = 2
  const BUFFERING = 3
  const CUED = 5
  // How long a press counts, about WebKit's
  const PRESS_MS = 1000

  interface Options {
    videoId: string
    playerVars?: { start?: number }
    events?: {
      onReady?: () => void
      onStateChange?: (event: { data: number }) => void
      onError?: (event: { data: number }) => void
      onAutoplayBlocked?: () => void
    }
  }

  // The browser's own answer (navigator.userActivation) is no use here: Playwright runs every evaluate() as a press
  let pressedAt = Number.NEGATIVE_INFINITY
  const notePress = (event: Event) => {
    if (event.isTrusted) {
      pressedAt = performance.now()
    }
  }
  for (const type of ['touchend', 'mouseup', 'keydown']) {
    window.addEventListener(type, notePress, { capture: true })
  }
  const pressed = () => performance.now() - pressedAt < PRESS_MS

  const log: FakeEvent[] = []
  let builds = 0
  let latest: Player | null = null

  class Player {
    videoId: string
    loads = 0
    // The embed
    state = UNSTARTED
    muted = false
    began: number | null = null
    private volume = 100
    private rate = 1
    private readonly rates = [0.5, 1, 1.5, 2]
    private at = 0
    private since = 0
    private tapped = false
    private starting: ReturnType<typeof setTimeout> | undefined
    private gone = false
    // What the page was last told
    private told = {
      duration: 0,
      muted: false,
      rate: 1,
      state: UNSTARTED,
      time: 0,
      volume: 100,
    }
    private readonly frame = document.createElement('iframe')
    private readonly events: Options['events']
    private readonly ticking: ReturnType<typeof setInterval>

    constructor(element: HTMLElement, options: Options) {
      this.videoId = options.videoId
      this.events = options.events
      this.at = options.playerVars?.start ?? 0
      this.frame.addEventListener('load', () => {
        this.loads += 1
      })
      this.frame.style.cssText = 'width:100%;height:100%;border:0'
      element.replaceWith(this.frame)
      builds += 1
      // oxlint-disable-next-line typescript/no-this-alias, unicorn/no-this-assignment -- the newest player is the one the probe reads
      latest = this
      this.note('build')
      setTimeout(() => {
        if (!this.gone) {
          this.state = CUED
          this.tell()
          this.events?.onReady?.()
        }
      }, READY_MS)
      this.ticking = setInterval(() => {
        if (this.state !== PLAYING) {
          return
        }
        if (this.time() >= LENGTH_SEC) {
          this.move(LENGTH_SEC)
          this.report(ENDED)
        } else {
          this.tell()
        }
      }, TICK_MS)
    }

    private note(what: FakeEvent['what']) {
      log.push({ at: performance.now(), videoId: this.videoId, what })
    }
    time() {
      return this.state === PLAYING
        ? this.at + ((performance.now() - this.since) / 1000) * this.rate
        : this.at
    }
    move(sec: number) {
      this.at = sec
      this.since = performance.now()
    }
    private tell() {
      this.told = {
        duration: this.state === UNSTARTED ? 0 : LENGTH_SEC,
        muted: this.muted,
        rate: this.rate,
        state: this.state,
        time: this.time(),
        volume: this.volume,
      }
    }
    // The embed's side of a command, and the page hearing of a change
    private send(act: () => void) {
      setTimeout(() => {
        if (!this.gone) {
          act()
        }
      }, LAG_MS)
    }
    private report(state: number) {
      this.at = this.time()
      this.since = performance.now()
      this.state = state
      if (state === PLAYING) {
        this.began = this.at
      }
      this.send(() => {
        this.tell()
        this.events?.onStateChange?.({ data: state })
      })
    }
    private stopStarting() {
      clearTimeout(this.starting)
      this.starting = undefined
    }

    playVideo() {
      const tap = pressed()
      this.send(() => {
        this.tapped ||= tap
        if (this.state === PLAYING) {
          return
        }
        this.note('play')
        if (window.__yt.plan.offline) {
          this.state = UNSTARTED
          this.send(() => this.events?.onError?.({ data: 5 }))
          return
        }
        if (window.__yt.plan.needsTap && !this.tapped && !this.muted) {
          this.send(() => this.events?.onAutoplayBlocked?.())
          return
        }
        this.stopStarting()
        this.report(BUFFERING)
        if (!window.__yt.plan.stuck.includes(this.videoId)) {
          this.starting = setTimeout(() => {
            this.report(PLAYING)
          }, START_MS)
        }
      })
    }
    pauseVideo() {
      this.send(() => {
        if (this.state === PLAYING || this.state === BUFFERING) {
          this.note('pause')
          this.stopStarting()
          this.report(PAUSED)
        }
      })
    }
    seekTo(sec: number) {
      this.send(() => {
        this.note(sec === 0 ? 'restart' : 'seek')
        this.move(sec)
        if (this.state === ENDED) {
          this.state = PAUSED
        }
        this.send(() => {
          this.tell()
        })
      })
    }
    cueVideoById({
      videoId,
      startSeconds = 0,
    }: {
      videoId: string
      startSeconds?: number
    }) {
      this.send(() => {
        this.stopStarting()
        this.videoId = videoId
        this.note('cue')
        this.state = CUED
        this.move(startSeconds)
        this.report(CUED)
      })
    }
    mute() {
      this.send(() => {
        this.muted = true
        this.send(() => {
          this.tell()
        })
      })
    }
    unMute() {
      const tap = pressed()
      this.send(() => {
        this.tapped ||= tap
        this.muted = false
        this.send(() => {
          this.tell()
        })
        // An iPhone stops a muted song that is unmuted without a tap
        if (
          window.__yt.plan.needsTap &&
          !this.tapped &&
          this.state === PLAYING
        ) {
          this.report(PAUSED)
        }
      })
    }
    setVolume(volume: number) {
      this.send(() => {
        this.volume = volume
        this.send(() => {
          this.tell()
        })
      })
    }
    setPlaybackRate(rate: number) {
      this.send(() => {
        this.move(this.time())
        this.rate = rate
        this.send(() => {
          this.tell()
        })
      })
    }
    destroy() {
      this.note('destroy')
      this.gone = true
      this.stopStarting()
      clearInterval(this.ticking)
      this.frame.remove()
    }
    getCurrentTime() {
      return this.told.time
    }
    getDuration() {
      return this.told.duration
    }
    getPlayerState() {
      return this.told.state
    }
    getVolume() {
      return this.told.volume
    }
    isMuted() {
      return this.told.muted
    }
    getPlaybackRate() {
      return this.told.rate
    }
    getAvailablePlaybackRates() {
      return this.rates
    }
    getIframe() {
      return this.frame
    }
  }

  window.__yt = {
    log,
    nearEnd: (sec) => {
      latest?.move(LENGTH_SEC - sec)
    },
    plan: given,
    state: () =>
      latest === null
        ? null
        : {
            at: performance.now(),
            began: latest.began,
            builds,
            loads: latest.loads,
            muted: latest.muted,
            playing: latest.state === PLAYING,
            time: latest.time(),
            videoId: latest.videoId,
          },
  }
  Reflect.set(window, 'YT', { Player })
}

/** The page plays against the stand-in from its next navigation on. Change `window.__yt.plan` to change it midway */
export const fakeYouTube = async (
  page: Page,
  plan: Partial<FakePlan> = {}
): Promise<void> => {
  // Child frames (the stand-in's own iframe) have no app to serve
  await page.addInitScript(
    `if (window === window.top) (${install.toString()})(${JSON.stringify({ needsTap: false, offline: false, stuck: [], ...plan })})`
  )
}

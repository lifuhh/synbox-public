// @vitest-environment happy-dom
import { createStore, Provider } from 'jotai'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vite-plus/test'

import { useRepeat } from './use-repeat'
import type { SongEnd } from './use-repeat'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

const player = () => {
  const store = createStore()
  const root = createRoot(document.createElement('div'))
  const seen: { current: ReturnType<typeof useRepeat> | null } = {
    current: null,
  }
  const Song = ({ videoId }: { videoId: string }) => {
    const repeat = useRepeat(videoId)
    seen.current = repeat
    return null
  }
  const show = (videoId: string) => {
    act(() => {
      root.render(
        <Provider store={store}>
          <Song key={videoId} videoId={videoId} />
        </Provider>
      )
    })
  }
  const read = () => {
    if (seen.current === null) {
      throw new Error('nothing shown')
    }
    return seen.current
  }
  return {
    end: () => {
      let end: SongEnd = 'over'
      act(() => {
        end = read().atEnd()
      })
      return end
    },
    mode: () => read().mode,
    press: () => {
      act(() => {
        read().handleCycle()
      })
    },
    show,
    time: (sec: number) => {
      read().beforeEnd(sec)
    },
  }
}

test('Repeat Once plays the song one more time, then lets the next one play', () => {
  const p = player()
  p.show('a')
  p.press()
  p.press()
  expect(p.mode()).toBe('once')
  expect(p.end()).toBe('restart')
  expect(p.mode()).toBe('off')
  // However long the seek back takes, and though the player says 0 before the end once more, the song isn't over
  expect(p.end()).toBe('restarting')
  p.time(0)
  expect(p.end()).toBe('restarting')
  p.time(2)
  expect(p.end()).toBe('over')
})

test('Repeat keeps going until it is turned off', () => {
  const p = player()
  p.show('a')
  p.press()
  for (let round = 0; round < 3; round += 1) {
    expect(p.end()).toBe('restart')
    p.time(2)
  }
  p.press()
  p.press()
  expect(p.mode()).toBe('off')
  expect(p.end()).toBe('over')
})

test('another song starts without it, and coming back does not bring it back', () => {
  const p = player()
  p.show('a')
  p.press()
  p.press()
  p.show('b')
  expect(p.mode()).toBe('off')
  p.show('a')
  expect(p.mode()).toBe('off')
})

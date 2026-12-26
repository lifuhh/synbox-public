// @vitest-environment happy-dom
import { elementScroll, Virtualizer } from '@tanstack/react-virtual'
import { afterEach, expect, test, vi } from 'vite-plus/test'

import { observeEveryMove } from './near-view'

afterEach(() => {
  vi.useRealTimers()
})

/** A list of 100 rows, 250 px of it in view: `size.height` 0 puts its page away */
const listOf100 = () => {
  const size = { height: 250 }
  const list = document.createElement('div')
  Object.defineProperty(list, 'clientHeight', { get: () => size.height })
  document.body.append(list)
  const drawnAtOnce: number[] = []
  const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
    count: 100,
    estimateSize: () => 50,
    getScrollElement: () => list,
    observeElementOffset: observeEveryMove,
    observeElementRect: (_, tell) => {
      tell({ height: 250, width: 300 })
    },
    onChange: ({ range }, sync) => {
      if (sync && range !== null) {
        drawnAtOnce.push(range.startIndex)
      }
    },
    scrollToFn: elementScroll,
  })
  virtualizer._didMount()
  virtualizer._willUpdate()
  return { drawnAtOnce, list, size, virtualizer }
}

// Focus on the Top 100's last song, 150 ms after its list last moved: a frame showed six rows without a picture
test('rows a jump brings near are drawn at once, also when the list hears of a stop first', () => {
  vi.useFakeTimers()
  const { drawnAtOnce, list } = listOf100()

  list.scrollTop = 500
  list.dispatchEvent(new Event('scroll'))
  expect(drawnAtOnce).toEqual([10])

  // The jump, then the stop timer, then the jump's scroll event
  list.scrollTop = 4000
  vi.advanceTimersByTime(200)
  list.dispatchEvent(new Event('scroll'))
  expect(drawnAtOnce).toEqual([10, 80])
})

// You tapped within 150 ms of the last scroll: Home came back without the songs on screen, until it was scrolled
test('a list put away before it hears of the stop keeps the rows where it was left', () => {
  vi.useFakeTimers()
  const { list, size, virtualizer } = listOf100()
  list.scrollTop = 4000
  list.dispatchEvent(new Event('scroll'))

  size.height = 0
  list.scrollTop = 0
  vi.advanceTimersByTime(200)

  expect(virtualizer.range?.startIndex).toBe(80)
  expect(virtualizer.isScrolling).toBe(false)
})

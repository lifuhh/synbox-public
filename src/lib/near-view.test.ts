// @vitest-environment happy-dom
import { elementScroll, Virtualizer } from '@tanstack/react-virtual'
import { afterEach, expect, test, vi } from 'vite-plus/test'

import { observeEveryMove } from './near-view'

afterEach(() => {
  vi.useRealTimers()
})

// Focus on the Top 100's last song, 150 ms after its list last moved: a frame showed six rows without a picture
test('rows a jump brings near are drawn at once, also when the list hears of a stop first', () => {
  vi.useFakeTimers()
  const list = document.createElement('div')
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

  list.scrollTop = 500
  list.dispatchEvent(new Event('scroll'))
  expect(drawnAtOnce).toEqual([10])

  // The jump, then the stop timer, then the jump's scroll event
  list.scrollTop = 4000
  vi.advanceTimersByTime(200)
  list.dispatchEvent(new Event('scroll'))
  expect(drawnAtOnce).toEqual([10, 80])
})

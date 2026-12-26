import {
  observeElementOffset,
  observeElementRect,
} from '@tanstack/react-virtual'

// For a list that builds only what is near its view (useVirtualizer › observeElementOffset). The virtualizer draws at
// once only what a scroll brings near, and a timer tells it when scrolling has stopped. A jump made just before that
// timer is first heard of as a stop, whose rows wait for a later render, and the jump's own scroll event is then no
// news: a frame showed them unbuilt. A stop somewhere new is a scroll first.
// Its page put away (shared/kept-home.tsx) reads as scrolled to its top: the list keeps its last place, since nothing
// tells it the true one when the page shows again
export const observeEveryMove: typeof observeElementOffset = (instance, tell) =>
  observeElementOffset(instance, (read, scrolling) => {
    const { scrollElement, scrollOffset } = instance
    const offset =
      scrollElement?.clientHeight === 0 ? (scrollOffset ?? read) : read
    if (!scrolling && offset !== scrollOffset) {
      tell(offset, true)
    }
    tell(offset, scrolling)
  })

// The same list's observeElementRect. Put away, it has no size: it keeps what it had, so it is whole on the first frame
// it shows again
export const observeShownRect: typeof observeElementRect = (instance, tell) =>
  observeElementRect(instance, (rect) => {
    if (rect.height > 0) {
      tell(rect)
    }
  })

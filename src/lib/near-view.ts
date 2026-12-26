import { observeElementOffset } from '@tanstack/react-virtual'

// For a list that builds only what is near its view (useVirtualizer › observeElementOffset). The virtualizer draws at
// once only what a scroll brings near, and a timer tells it when scrolling has stopped. A jump made just before that
// timer is first heard of as a stop, whose rows wait for a later render, and the jump's own scroll event is then no
// news: a frame showed them unbuilt. A stop somewhere new is a scroll first
export const observeEveryMove: typeof observeElementOffset = (instance, tell) =>
  observeElementOffset(instance, (offset, scrolling) => {
    if (!scrolling && offset !== instance.scrollOffset) {
      tell(offset, true)
    }
    tell(offset, scrolling)
  })

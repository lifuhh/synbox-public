// The page's scroller: its box marked data-scroll-top, else the document (the wide watch page). Not that of a Home kept
// behind another page (shared/kept-home.tsx)
export const pageBox = () =>
  document.querySelector<HTMLElement>(
    '[data-scroll-top]:not([data-kept-hidden] *)'
  )

export const pageScroller = () => pageBox() ?? document.scrollingElement

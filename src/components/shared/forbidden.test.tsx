// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, test } from 'vite-plus/test'

import Forbidden from './forbidden'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

test('the mark its loading screen leaves goes with it', () => {
  // As route-skeletons.tsx › useDocScroll leaves it for the page that arrives
  document.documentElement.toggleAttribute('data-doc-scroll', true)
  const root = createRoot(document.createElement('div'))
  act(() => {
    root.render(
      <MemoryRouter>
        <Forbidden />
      </MemoryRouter>
    )
  })
  act(() => {
    root.unmount()
  })
  expect(document.documentElement.dataset.docScroll).toBeUndefined()
})

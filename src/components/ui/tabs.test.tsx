// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test } from 'vite-plus/test'

import { Tabs, TabsList, TabsTrigger } from './tabs'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

let root: Root
let chosen: string[] = []

const Library = () => {
  const [tab, setTab] = useState('Bookmarks')
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        chosen.push(value)
        setTab(value)
      }}>
      <TabsList>
        <TabsTrigger value='Bookmarks'>Bookmarks</TabsTrigger>
        <TabsTrigger value='History'>History</TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

const history = () => {
  const tab = [...document.querySelectorAll<HTMLElement>('[role=tab]')].find(
    ({ textContent }) => textContent === 'History'
  )
  if (tab === undefined) {
    throw new Error('no History tab')
  }
  return tab
}

const swallow = (event: Event) => {
  event.stopImmediatePropagation()
}

beforeEach(() => {
  chosen = []
  document.body.innerHTML = '<div></div>'
  root = createRoot(document.body.children[0])
  act(() => {
    root.render(<Library />)
  })
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  for (const type of ['focus', 'focusin']) {
    window.removeEventListener(type, swallow, { capture: true })
  }
})

test('a tap chooses a tab in a page that gets no focus event', () => {
  for (const type of ['focus', 'focusin']) {
    window.addEventListener(type, swallow, { capture: true })
  }
  act(() => {
    history().click()
  })
  expect(history().getAttribute('aria-selected')).toBe('true')
})

test('a tap chooses a tab once, focus event and all', () => {
  act(() => {
    history().click()
  })
  expect(chosen).toEqual(['History'])
  expect(document.activeElement).toBe(history())
})

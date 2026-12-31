// @vitest-environment happy-dom
import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vite-plus/test'

import { LyricLineBlock } from '@/components/offline/lyric-line-block'

import { surviveTranslation } from './translated-page'

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

// What Chrome's translation does to a page: every text node out, two nested <font>s with the new words in
const translatePage = (page: Element) => {
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) {
      texts.push(walker.currentNode)
    }
  }
  for (const text of texts) {
    const template = document.createElement('template')
    template.innerHTML = '<font><font></font></font>'
    const outer = template.content.firstElementChild
    outer?.firstElementChild?.append(`[${text.data}]`)
    text.replaceWith(outer ?? '')
  }
}

const show = (first: ReactNode, second: ReactNode) => {
  const page = document.createElement('div')
  const root = createRoot(page)
  act(() => {
    root.render(first)
  })
  translatePage(page)
  act(() => {
    root.render(second)
  })
  return page
}

const line = (en: string) => (
  <LyricLineBlock
    show={{
      bold: false,
      japanese: false,
      language: 'en',
      romaji: false,
      translation: true,
    }}
    line={{
      en,
      end: 2,
      karaoke: null,
      romaji: '',
      ruby: [],
      stanza: false,
      start: 1,
      zh: '',
    }}
    first
    synced={false}
    phase={null}
    blockRef={() => {}}
    karaokeRef={null}
  />
)

test('a translated lyric line changes to the next song without the old words staying', () => {
  expect(show(line('one'), line('two\nthree')).textContent).toBe('two three')
})

const label = (text: string | null, icon: boolean) => (
  <p>
    {icon && <b>icon</b>}
    {text}
  </p>
)

test('text React removes or adds before goes with its translation', () => {
  surviveTranslation()
  expect(show(label('old', false), label(null, false)).textContent).toBe('')
  expect(show(label('old', false), label('old', true)).textContent).toBe(
    'icon[old]'
  )
})

test('any other mismatch still throws', () => {
  surviveTranslation()
  const elsewhere = document.createElement('p')
  document.createElement('div').append(elsewhere)
  // oxlint-disable-next-line unicorn/prefer-dom-node-remove -- the call under test
  expect(() => document.createElement('div').removeChild(elsewhere)).toThrow()
})

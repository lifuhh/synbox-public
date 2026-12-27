import { Suspense } from 'react'
import type { ComponentType } from 'react'
import { renderToString } from 'react-dom/server'
import { expect, test } from 'vite-plus/test'

import { readyPage } from './ready-page'

const draw = (Page: ComponentType) =>
  renderToString(
    <Suspense fallback='placeholder'>
      <Page />
    </Suspense>
  )

test('a page whose code is here draws in its first render, with no placeholder', async () => {
  const { Page, load } = readyPage(
    async () => await Promise.resolve({ default: () => <p>page</p> })
  )
  expect(draw(Page)).toContain('placeholder')
  await load()
  expect(draw(Page)).not.toContain('placeholder')
  expect(draw(Page)).toContain('page')
})

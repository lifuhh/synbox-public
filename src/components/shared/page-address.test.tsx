// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useNavigate } from 'react-router'
import type { NavigateFunction } from 'react-router'
import { expect, it } from 'vite-plus/test'

import { PageAddress } from '@/components/shared/page-address'

const SONG = 'https://synbox.io/v/gcgKUcJKxls'

const attributes = (selector: string, name: string) =>
  [...document.head.querySelectorAll(selector)].map((tag) =>
    tag.getAttribute(name)
  )

const said = () => ({
  canonical: attributes('link[rel="canonical"]', 'href'),
  ogUrl: attributes('meta[property="og:url"]', 'content'),
  robots: attributes('meta[name="robots"]', 'content'),
})

const page = (address: string) => ({
  canonical: [address],
  ogUrl: [address],
  robots: [],
})

it('keeps one address in the head as the app changes pages, whatever the HTML came with', () => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
  // A song page as the page-head function sends it
  document.head.innerHTML = `<link rel="canonical" href="${SONG}"><meta property="og:url" content="${SONG}?style=x">`
  let navigate: NavigateFunction | undefined
  const Go = () => {
    navigate = useNavigate()
    return null
  }
  const go = (to: string) => {
    act(() => {
      void navigate?.(to)
    })
    return said()
  }
  act(() => {
    createRoot(document.createElement('div')).render(
      <MemoryRouter initialEntries={['/v/gcgKUcJKxls?style=x']}>
        <PageAddress />
        <Go />
      </MemoryRouter>
    )
  })
  const personal = { canonical: [], ogUrl: [], robots: ['noindex'] }
  expect(said()).toEqual(page(SONG))
  expect(go('/library')).toEqual(personal)
  expect(go('/?x=1')).toEqual(page('https://synbox.io/'))
  expect(go('/about/')).toEqual(page('https://synbox.io/about'))
  expect(go('/v/gcgKUcJKxls/versions')).toEqual(personal)
  expect(go('/v/not-an-id')).toEqual(personal)
  expect(go('/v/EaA6NlH80wg?t=30')).toEqual(
    page('https://synbox.io/v/EaA6NlH80wg')
  )
})

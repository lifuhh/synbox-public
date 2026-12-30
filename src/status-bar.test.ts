// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

// iOS 26 and 27 blur the top of an installed app that asks to run under the status bar, about 40pt past it, and no
// style of the page's can stop that (WebKit bugs 301994, 317153). No browser in the lab draws the blur, so the two
// things that prevent it are held here
test('the installed app starts below the status bar, which takes a colour of the page’s', () => {
  const html = readFileSync(
    path.resolve(import.meta.dirname, '../index.html'),
    'utf-8'
  )
  // Without its links, which the test page would try to load
  const page = new DOMParser().parseFromString(
    html.replaceAll(/<link[^>]*>/gu, ''),
    'text/html'
  )

  expect(
    page.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
  ).toBeNull()
  // The box iOS reads the colour from must be outside #root, which React empties, and share theme-color's value,
  // since useThemeColor puts both back to it
  expect(page.querySelector('body > #status-fill')).not.toBeNull()
  const themeColor = page
    .querySelector('meta[name="theme-color"]')
    ?.getAttribute('content')
  expect(html).toContain(`background-color: ${themeColor};`)
})

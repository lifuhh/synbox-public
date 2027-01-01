import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

// index.html names the interface's Latin font twice: its preload and its @font-face. If they part, or the file is gone,
// nothing breaks loudly: the font comes after the first text again and the page jumps
const ROOT = path.join(import.meta.dirname, '..')

test('the interface font the page preloads is the one its style draws with', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf-8')
  const [preload] = /<link\s+rel="preload"\s+as="font"[^>]*>/u.exec(html) ?? []
  const preloaded = /href="(?<file>[^"]+)"/u.exec(preload ?? '')?.groups?.file
  const drawn = /@font-face[^}]*url\('(?<file>[^']+)'\)/u.exec(html)?.groups
    ?.file

  // Without crossorigin the browser fetches the font a second time, late
  expect(preload).toContain('crossorigin')
  expect(preloaded).toBeDefined()
  expect(drawn).toBe(preloaded)
  expect(existsSync(path.join(ROOT, 'public', preloaded ?? ''))).toBe(true)
})

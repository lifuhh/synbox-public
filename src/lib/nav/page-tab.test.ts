// @vitest-environment happy-dom
import { getDefaultStore } from 'jotai'
import { NavigationType } from 'react-router'
import { expect, test } from 'vite-plus/test'

import { libraryOwnerAtom, playlistsAtom } from '@/lib/library/store'

import { addressForLoad, rememberTab, tabOf, tabPage } from './page-tab'

const { Pop, Push } = NavigationType
const store = getDefaultStore()
const page = (address: string, key: string, tab?: string) => {
  const { pathname, search } = new URL(address, 'https://example.com')
  return { key, pathname, search, state: tab === undefined ? null : { tab } }
}
const list = { createdAt: 1, id: 'p1', name: 'List', songs: [], updatedAt: 1 }

test('Back to the page the app opened on marks You, not the tab Back was pressed in', () => {
  const about = page('/about', 'opened-on')
  const home = page('/', 'home')
  expect(tabOf(about)).toBe('/you')
  rememberTab(about, home, Push)
  rememberTab(home, about, Pop)
  expect(tabOf(about)).toBe('/you')
})

test('Back to a page marks the tab it was opened from', () => {
  const home = page('/', 'home-2')
  const privacy = page('/privacy', 'privacy')
  const library = page('/library', 'library')
  rememberTab(home, privacy, Push)
  rememberTab(privacy, library, Push)
  rememberTab(library, privacy, Pop)
  expect(tabOf(privacy)).toBe('/')
})

test('a tab opens the page it was left on, the one Back returned to included', () => {
  const home = page('/', 'a')
  const privacy = page('/privacy', 'b')
  const search = page('/search?q=x', 'c', '/search')
  rememberTab(home, privacy, Push)
  rememberTab(privacy, search, Push)
  expect(tabPage('/')).toBe('/privacy')
  // Back twice, then another tab: Home was left on its first page this time
  rememberTab(search, privacy, Pop)
  rememberTab(privacy, home, Pop)
  rememberTab(home, page('/you', 'd', '/you'), Push)
  expect(tabPage('/')).toBe('/')
  expect(tabPage('/search')).toBe('/search?q=x')
})

test('a page opened by a tab is that tab’s, and the player never is a tab’s page', () => {
  const you = page('/you', 'e')
  const privacy = page('/privacy', 'f', '/')
  const player = page('/v/abc', 'g')
  const terms = page('/terms', 'h')
  rememberTab(you, privacy, Push)
  expect(tabOf(privacy)).toBe('/')
  rememberTab(privacy, player, Push)
  rememberTab(player, terms, Push)
  expect(tabOf(terms)).toBe('/')
  expect(tabPage('/')).toBe('/privacy')
})

test('a deleted playlist gives way to the Library', () => {
  store.set(playlistsAtom, [list])
  rememberTab(page('/playlists/p1', 'i'), page('/', 'j', '/'), Push)
  expect(tabPage('/library')).toBe('/playlists/p1')
  store.set(playlistsAtom, [])
  expect(tabPage('/library')).toBe('/library')
})

test('signing out forgets every tab’s page; a guest signing in keeps them', () => {
  rememberTab(page('/search?q=x', 'k'), page('/you', 'l', '/you'), Push)
  store.set(libraryOwnerAtom, 'one')
  expect(tabPage('/search')).toBe('/search?q=x')
  store.set(libraryOwnerAtom, null)
  expect(tabPage('/search')).toBe('/search')
})

test('a load into a new version keeps a page whose address names its tab', () => {
  expect(addressForLoad('/playlists/p1', { tab: '/library' })).toBe(
    '/playlists/p1'
  )
  expect(addressForLoad('/privacy', { tab: '/' })).toBe('/')
  expect(addressForLoad('/privacy', null)).toBe('/privacy')
})

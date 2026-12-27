// Which tab of the installed app a page belongs to: the tab page itself, a playlist to the Library, and any other page
// to the tab it was opened from (Privacy to Home from Home's foot, to You by way of About). The player passes on the
// tab it was opened from. And the page each tab was left on, which the tab opens again
import { getDefaultStore } from 'jotai'
import { NavigationType } from 'react-router'

import { libraryOwnerAtom, playlistsAtom } from '@/lib/library/store'

import { forgetTabScroll } from './scroll-memory'

const TABS = ['/', '/search', '/library', '/you'] as const
export type TabPath = (typeof TABS)[number]

interface Page {
  key: string
  pathname: string
  search: string
  state: unknown
}

const OWN_PAGES: [RegExp, TabPath][] = [
  [/^\/$/u, '/'],
  [/^\/search\/?$/u, '/search'],
  [/^\/(?:library|playlists)(?:\/|$)/u, '/library'],
  [/^\/you\/?$/u, '/you'],
]
const ownTab = (pathname: string) =>
  OWN_PAGES.find(([pattern]) => pattern.test(pathname))?.[1]

// The player, a song's reader and the admin pages own the whole screen; every other page gets the tabs
const TAB_PAGES =
  /^\/(?:search|library|you|playlists(?:\/[^/]+)?|about|privacy|terms|whats-new)?$/u
export const hasTabs = (pathname: string) => TAB_PAGES.test(pathname)

// The tab a page was opened by, which the tab says in the link's state (tab-bar.tsx); undefined for any other link
export const openedByTab = (state: unknown): TabPath | undefined =>
  typeof state === 'object' && state !== null && 'tab' in state
    ? TABS.find((tab) => tab === state.tab)
    : undefined

// By history entry, so Back finds the tab its page was opened from
const openedFrom = new Map<string, TabPath>()

// A page the app opened on (an address from outside, a reload into a new version) came from no tab. You is where About
// and What's New are
export const tabOf = ({
  key,
  pathname,
  state,
}: Omit<Page, 'search'>): TabPath =>
  ownTab(pathname) ?? openedByTab(state) ?? openedFrom.get(key) ?? '/you'

// Where each tab was left, for as long as the app is in memory
const leftOn = new Map<TabPath, { pathname: string; search: string }>()

// On every page change, before the new page renders. Back and Forward keep what their entry had, or didn't have: the tab
// they were pressed in did not open that page
export const rememberTab = (from: Page, to: Page, action: NavigationType) => {
  const tab = tabOf(from)
  if (hasTabs(from.pathname)) {
    leftOn.set(tab, { pathname: from.pathname, search: from.search })
  }
  if (action !== NavigationType.Pop) {
    openedFrom.set(to.key, tab)
  }
}

// What a tap on another tab opens: the page the tab was left on, else its first page. A playlist can be gone by then
export const tabPage = (tab: TabPath) => {
  const { pathname, search } = leftOn.get(tab) ?? { pathname: tab, search: '' }
  const playlistId = /^\/playlists\/(?<id>[^/]+)/u.exec(pathname)?.groups?.id
  const gone =
    playlistId !== undefined &&
    !getDefaultStore()
      .get(playlistsAtom)
      .some(({ id }) => id === playlistId)
  return gone ? tab : pathname + search
}

// A load into a new version forgets which tab opened a page. Where the address can't say, the tab's first page loads
export const addressForLoad = (href: string, state: unknown) =>
  ownTab(new URL(href, window.location.href).pathname) === undefined
    ? (openedByTab(state) ?? href)
    : href

// Search's field as it was left: its text, and the search it stood over
let searchField = { over: '', text: '' }
export const rememberSearchField = (over: string, text: string) => {
  searchField = { over, text }
}
export const leftInSearchField = (over: string) =>
  searchField.over === over ? searchField.text : null

// The library's account changes hands (Sign Out, the account deleted, another one signed in): where one person was is
// not for the next. A guest who signs in keeps their pages, and a session that only runs out changes no owner
const store = getDefaultStore()
let owner = store.get(libraryOwnerAtom)
store.sub(libraryOwnerAtom, () => {
  const before = owner
  owner = store.get(libraryOwnerAtom)
  if (before !== null && before !== owner) {
    leftOn.clear()
    forgetTabScroll()
    rememberSearchField('', '')
  }
})

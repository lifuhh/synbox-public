// Which tab of the installed app a page belongs to: the tab page itself, a playlist to the Library, and any other page
// to the tab it was opened from (Privacy to Home from Home's foot, to You by way of About). The player passes on the
// tab it was opened from
import { NavigationType } from 'react-router'

export type TabPath = '/' | '/search' | '/library' | '/you'

interface Page {
  key: string
  pathname: string
}

const OWN_PAGES: [RegExp, TabPath][] = [
  [/^\/$/u, '/'],
  [/^\/search\/?$/u, '/search'],
  [/^\/(?:library|playlists)(?:\/|$)/u, '/library'],
  [/^\/you\/?$/u, '/you'],
]
const ownTab = (pathname: string) =>
  OWN_PAGES.find(([pattern]) => pattern.test(pathname))?.[1]

// By history entry, so Back finds the tab its page was opened from
const openedFrom = new Map<string, TabPath>()

// A page the app opened on (an address from outside, a reload into a new version) came from no tab. You is where About
// and What's New are
export const tabOf = ({ key, pathname }: Page): TabPath =>
  ownTab(pathname) ?? openedFrom.get(key) ?? '/you'

// On every page change, before the new page renders. Back and Forward keep what their entry had, or didn't have: the tab
// they were pressed in did not open that page
export const rememberTab = (from: Page, to: Page, action: NavigationType) => {
  if (action !== NavigationType.Pop) {
    openedFrom.set(to.key, tabOf(from))
  }
}

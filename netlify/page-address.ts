// Which address each page is known by: its canonical link, what a phone's Share may send, and whether search engines keep
// it at all. The one rule, for the app (shared/page-address.tsx), for the HTML crawlers get
// (edge-functions/page-head.ts) and for the sitemap. In this folder because the functions are bundled from it

// Always the live site, wherever this copy is served: a preview or the netlify.app address is not another site
const SITE = 'https://synbox.io'

// The public pages besides Home and the songs, with their names. A new public page must be added here: every path the
// rule doesn't know is kept out of search results
export const NAMED_PAGES: Record<string, string> = {
  '/about': 'About',
  '/privacy': 'Privacy Policy',
  '/terms': 'Terms of Use',
}

const SONG_PATH = /^\/v\/(?<videoId>[\w-]{11})$/u

const withoutEndSlash = (pathname: string) =>
  pathname === '/' ? pathname : pathname.replace(/\/$/u, '')

export const songIdAt = (pathname: string) =>
  SONG_PATH.exec(withoutEndSlash(pathname))?.groups?.videoId ?? null

export const pageNameAt = (pathname: string): string | undefined =>
  NAMED_PAGES[withoutEndSlash(pathname)]

// Null for a personal page (library, search, account, admin) and for a path that is no page: neither has an address to
// give, and search engines are told not to keep it
export const pageAddress = (pathname: string) => {
  const path = withoutEndSlash(pathname)
  return path === '/' ||
    pageNameAt(path) !== undefined ||
    songIdAt(path) !== null
    ? `${SITE}${path}`
    : null
}

import { lazy, Suspense, useEffect } from 'react'
import { Navigate, Route, Routes, useParams } from 'react-router'

import AppNotices from '@/components/shared/app-notices'
import NotFound from '@/components/shared/not-found'
import { PageAddress } from '@/components/shared/page-address'
import {
  ListPageSkeleton,
  PlayerSkeleton,
  TextPageSkeleton,
} from '@/components/shared/route-skeletons'
import { Toaster } from '@/components/ui/toaster'
import { DeletedAccount } from '@/lib/deleted-account'
import { firstScreenIn } from '@/lib/first-screen'
import { LibrarySync } from '@/lib/library/sync'
import { readyPage } from '@/lib/nav/ready-page'
import { OfflineSync } from '@/lib/offline/sync'
import { PrefsSync } from '@/lib/prefs/sync'
// Registers the service worker, and swaps a new deploy in at the next page change
import { isInstalledPhone } from '@/lib/pwa'
import { listenForSearchKey } from '@/lib/search-key'

import LandingPage from './_root/pages/landing-page'

import './globals.css'
import RootLayout from './_root/root-layout'
import '@/lib/selectable-links'

// Dev-only: the static `import.meta.env.DEV` check drops the lab from production builds
const StageLabPage = import.meta.env.DEV
  ? lazy(async () => await import('./lab/stage-lab-page'))
  : null

// Only the landing page ships in the first bundle; the rest load on first visit, or once the opening is over
const pages = {
  about: readyPage(async () => await import('./_root/pages/about-page')),
  library: readyPage(async () => await import('./_root/pages/library-page')),
  player: readyPage(async () => await import('./_root/pages/player-page')),
  playlist: readyPage(async () => await import('./_root/pages/playlist-page')),
  playlists: readyPage(
    async () => await import('./_root/pages/playlists-page')
  ),
  privacy: readyPage(async () => await import('./_root/pages/privacy-page')),
  reader: readyPage(async () => await import('./_root/pages/reader-page')),
  search: readyPage(async () => await import('./_root/pages/search-page')),
  terms: readyPage(async () => await import('./_root/pages/terms-page')),
  versions: readyPage(async () => await import('./_root/pages/versions-page')),
  whatsNew: readyPage(async () => await import('./_root/pages/whats-new-page')),
  you: readyPage(async () => await import('./_root/pages/you-page')),
}
const PlayerPage = pages.player.Page
const VersionsPage = pages.versions.Page
const AboutPage = pages.about.Page
const PrivacyPage = pages.privacy.Page
const TermsPage = pages.terms.Page
const WhatsNewPage = pages.whatsNew.Page
const LibraryPage = pages.library.Page
const ReaderPage = pages.reader.Page
const PlaylistsPage = pages.playlists.Page
const PlaylistPage = pages.playlist.Page
const YouPage = pages.you.Page
const SearchPage = pages.search.Page
// Not prefetched: only admins open it
const AdminPage = lazy(async () => await import('./_root/pages/admin-page'))

// A page's code starts loading the moment a pointer rests on, a finger lands on, or the keyboard reaches a link to it,
// ahead of the click: the time between the two is often all the download needs. Each import loads once
const PAGE_OF_PATH: [RegExp, keyof typeof pages][] = [
  [/^\/v\/[^/]+\/versions/u, 'versions'],
  [/^\/v\//u, 'player'],
  [/^\/lyrics\//u, 'reader'],
  [/^\/search/u, 'search'],
  [/^\/library/u, 'library'],
  [/^\/you/u, 'you'],
  [/^\/about/u, 'about'],
  [/^\/privacy/u, 'privacy'],
  [/^\/terms/u, 'terms'],
  [/^\/whats-new/u, 'whatsNew'],
  [/^\/playlists\/./u, 'playlist'],
  [/^\/playlists/u, 'playlists'],
]
const prefetchLinked = (event: Event) => {
  const link =
    event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('a[href^="/"]')
      : null
  const path = link?.getAttribute('href') ?? ''
  const page = PAGE_OF_PATH.find(([pattern]) => pattern.test(path))?.[1]
  if (page !== undefined) {
    void pages[page].load()
  }
}
const INTENT_EVENTS = ['pointerover', 'pointerdown', 'focusin'] as const

// The lyrics pages lived under /offline until they worked online too
const OldReaderLink = () => {
  const { videoId = '' } = useParams()
  return <Navigate to={`/lyrics/${videoId}`} replace />
}

const prefetchPages = () => {
  for (const { load } of Object.values(pages)) {
    void load()
  }
}

// The installed app keeps its Home beside the routes (shared/kept-home.tsx)
const keepsHome = isInstalledPhone()

const App = () => {
  // After the first screen is in, so the prefetch never competes with it
  useEffect(() => {
    void (async () => {
      await firstScreenIn()
      prefetchPages()
    })()
  }, [])
  useEffect(() => {
    for (const type of INTENT_EVENTS) {
      document.addEventListener(type, prefetchLinked, { passive: true })
    }
    return () => {
      for (const type of INTENT_EVENTS) {
        document.removeEventListener(type, prefetchLinked)
      }
    }
  }, [])
  useEffect(listenForSearchKey, [])

  return (
    <main className='flex h-(--app-h) doc-scroll:h-auto doc-scroll:pr-(--doc-gutter)'>
      <Routes>
        {StageLabPage && (
          <Route
            path='/lab/stage'
            element={
              <Suspense>
                <StageLabPage />
              </Suspense>
            }
          />
        )}
        <Route
          element={
            <RootLayout keptHome={keepsHome ? <LandingPage /> : undefined} />
          }>
          <Route index element={keepsHome ? null : <LandingPage />} />
          <Route
            path='/v/:videoId'
            element={
              <Suspense fallback={<PlayerSkeleton />}>
                <PlayerPage />
              </Suspense>
            }
          />
          <Route
            path='/v/:videoId/versions'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll />}>
                <VersionsPage />
              </Suspense>
            }
          />
          <Route
            path='/admin'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll />}>
                <AdminPage />
              </Suspense>
            }
          />
          <Route
            path='/about'
            element={
              <Suspense fallback={<TextPageSkeleton docScroll={false} />}>
                <AboutPage />
              </Suspense>
            }
          />
          <Route
            path='/privacy'
            element={
              <Suspense fallback={<TextPageSkeleton docScroll={false} />}>
                <PrivacyPage />
              </Suspense>
            }
          />
          <Route
            path='/terms'
            element={
              <Suspense fallback={<TextPageSkeleton docScroll={false} />}>
                <TermsPage />
              </Suspense>
            }
          />
          <Route
            path='/whats-new'
            element={
              <Suspense fallback={<TextPageSkeleton docScroll={false} />}>
                <WhatsNewPage />
              </Suspense>
            }
          />
          <Route path='/offline' element={<Navigate to='/library' replace />} />
          <Route path='/offline/:videoId' element={<OldReaderLink />} />
          {/* The saved lyrics' list was its own page until it became the Library */}
          <Route path='/lyrics' element={<Navigate to='/library' replace />} />
          <Route
            path='/library'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll={false} />}>
                <LibraryPage />
              </Suspense>
            }
          />
          <Route
            path='/lyrics/:videoId'
            element={
              <Suspense fallback={<TextPageSkeleton docScroll={false} />}>
                <ReaderPage />
              </Suspense>
            }
          />
          <Route
            path='/playlists'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll={false} />}>
                <PlaylistsPage />
              </Suspense>
            }
          />
          <Route
            path='/playlists/:playlistId'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll={false} />}>
                <PlaylistPage />
              </Suspense>
            }
          />
          <Route
            path='/you'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll={false} />}>
                <YouPage />
              </Suspense>
            }
          />
          <Route
            path='/search'
            element={
              <Suspense fallback={<ListPageSkeleton docScroll={false} />}>
                <SearchPage />
              </Suspense>
            }
          />
          <Route path='*' element={<NotFound />} />
        </Route>
      </Routes>
      <PageAddress />
      <AppNotices />
      <LibrarySync />
      <PrefsSync />
      <DeletedAccount />
      {/* Keeps this device's offline lyrics in step with the user's songs, bookmarks and recent songs */}
      <OfflineSync />
      <Toaster />
    </main>
  )
}

export default App

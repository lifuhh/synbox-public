import { useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { use, useEffect } from 'react'

import { PageRefresh } from '@/components/shared/page-refresh'
import { freshOrder } from '@/lib/fresh-order'
import type { HomeList } from '@/lib/fresh-order'
import { shouldRefetch } from '@/lib/home-refresh'
import { PageShown } from '@/lib/page-shown'
import { librarySongs } from '@/lib/react-query/queries-and-mutations'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'
import { getLandingPagePlaylist } from '@/lib/recommendations'
import { getLibrarySongs } from '@/lib/synbox-flask/discovery'
import { getChartsPlaylist } from '@/lib/youtube/api'

// Back after this long away, the recommendations and the gallery come back in a new order
const AWAY_REORDER_MS = 30 * 60 * 1000

const SHUFFLED: Record<HomeList, readonly unknown[]> = {
  gallery: librarySongs.queryKey,
  recommendations: [QUERY_KEYS.GET_LANDING_PAGE_PLAYLIST],
}

// Each list is fetched again only when its last fetch is older than the refetch window (a fetch comes back shuffled:
// getLibrarySongs, getLandingPagePlaylist); otherwise the recommendations and the gallery get a new order in place,
// which costs nothing, and the chart (a ranking) stays as it is
const LISTS: {
  queryKey: readonly unknown[]
  shuffled?: HomeList
  fetch: () => Promise<unknown>
}[] = [
  {
    fetch: getLandingPagePlaylist,
    queryKey: SHUFFLED.recommendations,
    shuffled: 'recommendations',
  },
  { fetch: getChartsPlaylist, queryKey: [QUERY_KEYS.GET_CHARTS_PLAYLIST] },
  { fetch: getLibrarySongs, queryKey: SHUFFLED.gallery, shuffled: 'gallery' },
]

const reorder = (client: QueryClient, list: HomeList) => {
  client.setQueryData<{ videoId: string }[]>(SHUFFLED[list], (songs) =>
    songs === undefined ? songs : freshOrder(list, songs)
  )
}

// The lists' new contents, fetched (or put in a new order) while the spinner shows and only put on screen once it has
// gone, so nothing changes under the spinner. A list whose fetch fails keeps what it had
const refreshLists = async (client: QueryClient) => {
  const now = Date.now()
  const updates: (() => void)[] = []
  await Promise.allSettled(
    LISTS.map(async ({ queryKey, shuffled, fetch }) => {
      const fetchedAt = client.getQueryState(queryKey)?.dataUpdatedAt ?? 0
      if (shouldRefetch(now, fetchedAt)) {
        const data = await fetch()
        updates.push(() => {
          client.setQueryData(queryKey, data)
        })
      } else if (shuffled !== undefined) {
        updates.push(() => {
          reorder(client, shuffled)
        })
      }
    })
  )
  return updates
}

// Home's refresh, asked for by tapping Home at the top: its three lists (page-refresh.tsx draws the spinner).
// `page`: the landing page's scroller
export const HomeRefresh = ({ page }: { page: HTMLElement | null }) => {
  const client = useQueryClient()
  const shown = use(PageShown)

  // An installed app is resumed, not reloaded, so without this both lists kept one order for as long as the app stayed
  // in memory, and it opened on the same song day after day. The row fades in on its new first song. The gallery changes
  // only while Home shows, at its top, so one being browsed never reorders under the reader: put away behind another
  // page, it reads as at its top wherever it was left
  useEffect(() => {
    let hiddenAt = 0
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
        return
      }
      if (hiddenAt === 0 || Date.now() - hiddenAt < AWAY_REORDER_MS) {
        return
      }
      reorder(client, 'recommendations')
      if (shown && (page?.scrollTop ?? 0) <= 2) {
        reorder(client, 'gallery')
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [page, client, shown])

  return (
    <PageRefresh
      path='/'
      page={page}
      refresh={async () => await refreshLists(client)}
    />
  )
}

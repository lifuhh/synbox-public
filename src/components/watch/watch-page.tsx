import { useAtomValue } from 'jotai'
import type { ReactNode } from 'react'
import { startTransition, useEffect, useRef, useState } from 'react'
import { NavigationType, useLocation, useNavigationType } from 'react-router'

import PlayerRail from '@/components/lyrics-display/player-rail'
import { DocScroll } from '@/components/shared/doc-scroll'
import { MinimiseGhost } from '@/components/shared/minimise-ghost'
import { Skeleton } from '@/components/ui/skeleton'
import { currentVideoAtom } from '@/context/atoms'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useWatchMark } from '@/hooks/use-player-surface'
import { useNextList } from '@/lib/listening/recommendations'
import { openedBy } from '@/lib/listening/store'
import { navSettled, swapSettled } from '@/lib/nav/app-router'
import { isInstalledPhone } from '@/lib/pwa'
import { reducedMotion } from '@/lib/reduced-motion'
import { cn } from '@/utils/cn'

import { LyricsPanel } from './lyrics-panel'
import { PlaylistPanel } from './playlist-panel'
import { Shelves } from './shelves'
import { SongMeta } from './song-facts'
import { SongTitle } from './song-title'
import { UP_NEXT_COUNT, UpNext } from './up-next'
import { growSettled, useDragToMinimise } from './use-drag-to-minimise'

const WIDE = '(min-width: 1000px)'

// The song under the video: its title, then one line with the channel, the song's facts and its YouTube link
// (SongMeta), then the player's own buttons as a row. Wide, as on YouTube: the title with room above it, then
// that line on the left and the buttons on the right. `inset` (Theater, the lyrics panel right under it) takes the
// panel's px-4, so the title starts where its lyrics do
const SongInfo = ({
  compact,
  inset = false,
}: {
  compact: boolean
  inset?: boolean
}) => {
  const video = useAtomValue(currentVideoAtom)
  const videoId = video?.videoId ?? ''
  if (compact) {
    return (
      <div className='flex min-w-0 flex-col gap-2'>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <SongTitle
            title={video?.title ?? ''}
            className='text-lg leading-snug font-bold'
          />
          <SongMeta videoId={videoId} author={video?.author ?? ''} />
        </div>
        <PlayerRail inline />
      </div>
    )
  }
  return (
    <div className='flex min-w-0 flex-col pt-2'>
      <div className={cn('flex min-w-0 flex-col gap-1', inset && 'px-4')}>
        <SongTitle
          title={video?.title ?? ''}
          className='text-xl leading-snug font-bold'
        />
        {/* The buttons on the channel's line, as on YouTube: a long title keeps the full width */}
        <div className='flex flex-wrap items-center justify-between gap-x-6 gap-y-2'>
          <div className='min-w-0 flex-1 basis-60'>
            <SongMeta videoId={videoId} author={video?.author ?? ''} />
          </div>
          <PlayerRail inline />
        </div>
      </div>
    </div>
  )
}

// The songs the list beside the video doesn't show, as it is filtered now
const useMoreLikeThis = (videoId: string) => {
  const { all, songs } = useNextList(videoId)
  const listed = new Set(
    songs.slice(0, UP_NEXT_COUNT).map((song) => song.videoId)
  )
  return all.filter((song) => !listed.has(song.videoId))
}

// A phone or a narrow window: the lyrics straight under the video, where the eye already is, following the song;
// the song, its buttons, Up Next and the rows scroll in their own box under the lyrics
// How long the page glides back to its top as the lyrics expand: the band's own growth (watch-lyrics-band)
const GLIDE_MS = 420

// The page under the video back to its top, stepped by hand: the box stops scrolling as the lyrics expand, and
// WebKit drops a smooth scroll the moment its box stops scrolling
const glideToTop = (box: HTMLElement) => {
  const from = box.scrollTop
  if (reducedMotion() || from === 0) {
    box.scrollTo({ behavior: 'instant', top: 0 })
    return
  }
  const start = performance.now()
  const step = (now: number) => {
    const left = 1 - Math.min((now - start) / GLIDE_MS, 1)
    box.scrollTo({ behavior: 'instant', top: from * left ** 4 })
    if (left > 0) {
      requestAnimationFrame(step)
    }
  }
  requestAnimationFrame(step)
}

const NarrowBelow = ({
  videoId,
  version,
  rows,
}: {
  videoId: string
  version: number | null
  rows: boolean
}) => {
  const more = useMoreLikeThis(videoId)
  // Rows that come after the page fade in. A page that already had them (the phone turned back upright) just shows them
  // oxlint-disable-next-line react/hook-use-state -- fixed on the first render, never set
  const [late] = useState(!rows)
  // A new song starts at the top of the list under the video, as on YouTube
  const scroller = useRef<HTMLDivElement>(null)
  const scrolledFor = useRef(videoId)
  useEffect(() => {
    if (scrolledFor.current !== videoId) {
      scrolledFor.current = videoId
      scroller.current?.scrollTo({ behavior: 'instant', top: 0 })
    }
  }, [videoId])
  // A phone held upright gets the lyrics as a karaoke window, the first thing in the page under the video, so
  // they scroll away with it; a narrow window the panel, fixed under the video and read from the top
  const upright = useMediaQuery('(pointer: coarse) and (orientation: portrait)')
  // Expanded, the window fills the screen under the video, the page held still under it
  const [expanded, setExpanded] = useState(false)
  const expand = (next: boolean) => {
    setExpanded(next)
    if (next && scroller.current !== null) {
      glideToTop(scroller.current)
    }
  }
  const lyrics = (
    <LyricsPanel
      videoId={videoId}
      version={version}
      heading={false}
      band={upright}
      expanded={upright && expanded}
      onExpandedChange={expand}
      // The line being sung right under the video, with a sliver of the line before it
      followAt={0.08}
      // As far from the video as from the screen's sides
      className={cn('mx-4 mt-4 shrink-0', !upright && 'watch-lyrics-under')}
    />
  )
  return (
    <div className='watch-below flex min-h-0 flex-1 flex-col'>
      {!upright && lyrics}
      <div
        ref={scroller}
        data-scroll-top
        className={cn(
          'min-h-0 flex-1 overscroll-contain',
          upright && expanded ? 'overflow-hidden' : 'overflow-y-auto'
        )}>
        {upright && lyrics}
        <div className='flex flex-col gap-4 px-4 pt-4 pb-(--safe-bottom)'>
          <SongInfo compact />
          <div className={cn('pb-6', late && rows && 'appear')}>
            {rows && (
              <>
                <PlaylistPanel videoId={videoId} foldable className='mb-4' />
                <UpNext videoId={videoId} autoplaySwitch />
                {/* The rows run to the screen's edges: this box's px-2 plus the page's px-4 */}
                <Shelves
                  videoId={videoId}
                  similar={more}
                  className='mt-6 px-2 [--shelf-bleed:1.5rem]'
                />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// From 1000px wide: the lyrics beside the video (under it in Theater), the song and its rows (More Like This first)
// under the video, Up Next in the right-hand column
const WideBelow = ({
  videoId,
  version,
  theater,
}: {
  videoId: string
  version: number | null
  theater: boolean
}) => {
  const more = useMoreLikeThis(videoId)
  return (
    <>
      {!theater && (
        <div className='watch-side'>
          <LyricsPanel
            videoId={videoId}
            version={version}
            className='absolute inset-0'
          />
        </div>
      )}
      <div className='flex watch-main flex-col gap-6 pb-8'>
        <SongInfo compact={false} inset={theater} />
        {theater && (
          <LyricsPanel videoId={videoId} version={version} className='h-112' />
        )}
        <Shelves videoId={videoId} similar={more} />
      </div>
      <div className='watch-next pb-8'>
        <PlaylistPanel videoId={videoId} foldable={false} className='mb-4' />
        <UpNext videoId={videoId} autoplaySwitch={false} large />
      </div>
    </>
  )
}

// What goes under (and beside) the video, by the page's width
const Below = ({
  wide,
  rows,
  ...props
}: {
  wide: boolean
  rows: boolean
  videoId: string
  version: number | null
  theater: boolean
}) => (wide ? <WideBelow {...props} /> : <NarrowBelow {...props} rows={rows} />)

// Under the stage while the page still checks what the video is: the title's place, so the song's own fills it
const BelowLoading = ({ wide }: { wide: boolean }) =>
  wide ? (
    <>
      <div className='watch-side'>
        <Skeleton shape='card' className='absolute inset-0' />
      </div>
      <div className='flex watch-main flex-col gap-2 pt-2'>
        <Skeleton className='h-7 w-2/3' />
        <Skeleton className='h-4 w-1/4' />
      </div>
    </>
  ) : (
    <div className='flex flex-col gap-2 px-4 pt-4'>
      <Skeleton className='h-5 w-3/4' />
      <Skeleton className='h-4 w-1/3' />
    </div>
  )

// Opening a song, the rows under it (Up Next, the shelves: a third of the page, nearly all below the screen) wait until
// the opening is over, the page change or the grow out of the mini bar, so its first frame has that much less to lay
// out and they never land in a moving one. An opening only: Back needs them there to return to its place, and a page
// already open keeps them through full screen and a turn of the phone
const useOpened = () => {
  const pushed = useNavigationType() !== NavigationType.Pop
  const resumed = openedBy(useLocation().state) === 'resume'
  const [opened, setOpened] = useState(!pushed && !resumed)
  useEffect(() => {
    let left = opened
    const open = async () => {
      await Promise.allSettled([navSettled(), swapSettled(), growSettled()])
      if (!left) {
        startTransition(() => {
          setOpened(true)
        })
      }
    }
    void open()
    return () => {
      left = true
    }
  }, [opened])
  return opened
}

// The player page around its stage. `surface` 'stage' is the stage alone, the whole screen, as the player
// always was; 'watch' lays the page out around it. The stage keeps its place in the tree either way, so
// switching never remounts it (and with it the song). `loading`: the page's layout, the stage's place holding its
// placeholder, while the player page checks what the video is
export const WatchPage = ({
  surface,
  theater,
  videoId,
  version,
  stage,
  loading = false,
}: {
  surface: 'stage' | 'watch'
  theater: boolean
  videoId: string
  version: number | null
  stage: ReactNode
  loading?: boolean
}) => {
  const wide = useMediaQuery(WIDE)
  const watch = surface === 'watch'
  // Wide, the page scrolls as a whole: a new song brings it back to the top, video first, as on YouTube
  const scrolledFor = useRef(videoId)
  useEffect(() => {
    if (scrolledFor.current !== videoId) {
      scrolledFor.current = videoId
      if (watch && wide) {
        window.scrollTo({ behavior: 'instant', top: 0 })
      }
    }
  }, [videoId, watch, wide])
  useWatchMark(watch)
  // The installed app held upright: drag the video down to minimise it
  const stageBox = useRef<HTMLDivElement>(null)
  const minimisable = watch && !wide && isInstalledPhone()
  const rows = useOpened()
  useDragToMinimise(stageBox, minimisable, !rows)
  const below = loading ? (
    <BelowLoading wide={wide} />
  ) : (
    <Below
      wide={wide}
      rows={rows}
      videoId={videoId}
      version={version}
      theater={theater}
    />
  )

  // Outside the page, which fades as the drag goes on
  return (
    <>
      <div
        data-theater={watch && wide && theater ? '' : undefined}
        data-minimisable={minimisable ? '' : undefined}
        className={watch ? 'watch-page' : 'size-full'}>
        <div ref={stageBox} className={watch ? 'watch-stage' : 'size-full'}>
          {stage}
        </div>
        {watch && below}
        {watch && <DocScroll />}
      </div>
      {minimisable && <MinimiseGhost />}
    </>
  )
}

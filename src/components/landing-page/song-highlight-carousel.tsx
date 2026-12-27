import { ChevronLeftIcon, ChevronRightIcon, PlayIcon } from 'lucide-react'
import { memo, use, useEffect, useState } from 'react'
import { Link } from 'react-router'

import { EditRecommendations } from '@/components/admin/edit-recommendations'
import LoadError from '@/components/shared/load-error'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useAutoAdvance } from '@/hooks/use-auto-advance'
import { readCover, useCoverFit, useReadCovers } from '@/hooks/use-cover-zoom'
import { useLoopingCarousel } from '@/hooks/use-looping-carousel'
import { loopCopies } from '@/lib/carousel-motion'
import { markShown } from '@/lib/fresh-order'
import { PageShown } from '@/lib/page-shown'
import { useGetLandingPagePlaylist } from '@/lib/react-query/queries-and-mutations'
import { useTitleFonts } from '@/lib/title-fonts'
import type { CssVars, formattedYoutubeVideoItemForCarousel } from '@/types'
import { cn } from '@/utils/cn'

const SKELETON_CARDS = 5
// The loading row's slide in the middle, the one centred (carousel-track: the loading row is centred)
const SKELETON_CENTRE = Math.floor(SKELETON_CARDS / 2)
// The loading row's slides: the centred one in focus, its neighbours out of it, as the songs' will be
const IN_FOCUS: CssVars = { '--focus': 1 }
const OUT_OF_FOCUS: CssVars = { '--focus': 0 }
// Slides on each side of the list's middle copy, more than one flick can travel past
const LOOP_BUFFER = 16
// Songs built on each side of the centred one: up to three show on a wide, short window, and a flick moves on by
// under one a frame
const NEAR_SLIDES = 4

// A song's picture, filling its card. A wide film's picture comes with black bars above and below (a 4:3 one,
// at the sides): it is centred on the part between them and scaled until they fall outside the card. Both are a
// transform, so they add to the hover's own `scale`
const Cover = ({
  item,
  priority,
}: {
  item: formattedYoutubeVideoItemForCarousel
  priority: boolean
}) => {
  const { x, y, zoom } = useCoverFit(item.thumbnailUrl)
  const fit: CssVars = {
    '--cover-x': `${x * 100}%`,
    '--cover-y': `${y * 100}%`,
    '--cover-zoom': zoom,
  }
  return (
    <img
      decoding='async'
      src={item.thumbnailUrl}
      alt=''
      width='480'
      height='270'
      fetchPriority={priority ? 'high' : 'auto'}
      data-bench='carousel-cover'
      onLoad={() => {
        readCover(item.thumbnailUrl)
      }}
      style={fit}
      className='unselectable size-full transform-[scale(var(--cover-zoom))_translate(var(--cover-x),var(--cover-y))] object-cover transition-transform duration-500 group-hover:scale-104 motion-reduce:transition-none'
    />
  )
}

const CardContents = ({
  item,
  priority,
}: {
  item: formattedYoutubeVideoItemForCarousel
  priority: boolean
}) => (
  <>
    {/* useLoopingCarousel writes each slide's --focus as the row moves */}
    <span className='relative aspect-video overflow-hidden rounded-xl bg-thumbnail-placeholder carousel-picture'>
      <Cover item={item} priority={priority} />
      <span className='absolute right-2.5 bottom-2.5 grid size-10 place-items-center rounded-full bg-black/70 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100'>
        <PlayIcon className='size-4 fill-current' aria-hidden />
      </span>
    </span>
    {/* Two title lines and the channel's, however long the title, so every card (and the loading one) is
        the same height and the row matches the charts beside it. Rendered only near the view: laid out at once,
        the hidden titles asked for most of the Japanese font's files, ahead of what the visible ones need */}
    <span className='mt-4 flex h-19 flex-col gap-1.5 [content-visibility:auto]'>
      <span className='line-clamp-2 text-base leading-6 font-semibold carousel-title'>
        {item.title}
      </span>
      <span className='truncate text-sm leading-5 text-muted-foreground'>
        {item.channel}
      </span>
    </span>
  </>
)

// Every slide is a link in its place with the song's title, so the row snaps, loops, is tabbed through and is found
// by Find in Page whole; only a slide near the centre has its picture
const Card = ({
  item,
  clone,
  near,
  priority,
}: {
  item: formattedYoutubeVideoItemForCarousel
  clone: boolean
  near: boolean
  priority: boolean
}) => (
  // A clone stays clickable but out of the tab order and the accessibility tree, so the list is read once
  <Link
    data-bench='carousel-slide'
    to={`/v/${item.videoId}`}
    state={{ videoId: item.videoId }}
    title={item.title}
    aria-hidden={clone || undefined}
    tabIndex={clone ? -1 : undefined}
    className={cn(
      'focus-inset group flex min-w-0 carousel-slide snap-center flex-col rounded-xl',
      !near && '[content-visibility:auto]'
    )}>
    {near ? <CardContents item={item} priority={priority} /> : item.title}
  </Link>
)

// Memoised: the row renders again as each song passes its centre, and only the cards coming near or leaving change
const SongCard = memo(Card)

// A card's exact box: the picture, then the same fixed text block, shrunk off centre as a card is
const CardSkeleton = ({
  active,
  after,
}: {
  active: boolean
  after: boolean
}) => (
  <div
    data-after={after}
    style={active ? IN_FOCUS : OUT_OF_FOCUS}
    className='flex min-w-0 carousel-slide flex-col'>
    <Skeleton shape='card' className='aspect-video w-full' />
    <div className='mt-4 flex h-19 flex-col gap-2.5 pt-1'>
      <Skeleton className='h-4 w-4/5' />
      <Skeleton className='h-3.5 w-1/3' />
    </div>
  </div>
)

// One slide centred with its neighbours peeking in, looping both ways. Touch drags glide on by how hard
// they were flicked; trackpads, Shift+wheel, the arrow keys (once the row has focus) and the buttons move it
// too (useLoopingCarousel). A mouse's wheel stays native, not wheelSideways: a row that loops has no end to hand
// the wheel back to the page at
const SongHighlightCarousel = () => {
  const {
    data: playlistData,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useGetLandingPagePlaylist()
  // State, not a ref: the row only exists once the playlist has loaded, and the hook needs it
  const [track, setTrack] = useState<HTMLDivElement | null>(null)
  const [area, setArea] = useState<HTMLElement | null>(null)
  const songs = playlistData ?? []
  const count = songs.length
  useTitleFonts(songs.map((song) => `${song.title}${song.channel}`).join(''))
  const copies = loopCopies(count, LOOP_BUFFER)
  const home = ((copies - 1) / 2) * count
  const { advance, centred, settled, step } = useLoopingCarousel(
    track,
    count,
    copies
  )
  useAutoAdvance(copies > 1 ? area : null, advance)
  useReadCovers(playlistData)
  // Near in every copy at once, so the row's jump between copies lands on slides already drawn
  const isNear = (song: number) => {
    const away = Math.abs(song - centred)
    return Math.min(away, count - away) <= NEAR_SLIDES
  }
  const slides = Array.from({ length: count * copies }, (_, index) => ({
    index,
    item: songs[index % count],
    near: isNear(index % count),
  }))

  // What the next order holds back: the song the row opened on, and each it rested on with the two beside it
  const shown = use(PageShown)
  const first = songs.at(0)?.videoId
  const resting = settled ?? 0
  const around = [resting - 1, resting + 1, resting]
    .map((song) => songs.at(song % count)?.videoId ?? '')
    .join(' ')
    .trim()
  useEffect(() => {
    if (shown && first !== undefined) {
      markShown('led', [first])
    }
  }, [shown, first])
  useEffect(() => {
    if (shown && around !== '') {
      markShown('recommendations', around.split(' '))
    }
  }, [shown, around])

  const loading = isLoading || !playlistData
  const current = settled === null ? undefined : songs[settled]

  return (
    <section
      ref={setArea}
      aria-label='Recommendations'
      aria-roledescription='carousel'
      className='@container flex min-w-0 flex-1 flex-col gap-3 in-data-rise:rise-in in-data-rise:rise-delay-300'>
      <div className='flex items-center justify-between px-4 md:px-0'>
        <div className='flex items-center gap-1'>
          <h2 className='text-xl font-semibold tracking-tight text-foreground'>
            Recommendations
          </h2>
          <EditRecommendations />
        </div>
        {!isError && (loading || copies > 1) && (
          <div className='flex gap-2 touch:hidden'>
            <Button
              variant='outline'
              size='icon-round'
              aria-label='Previous Recommendation'
              disabled={loading}
              onClick={() => {
                step(-1)
              }}>
              <ChevronLeftIcon className='size-5' />
            </Button>
            <Button
              variant='outline'
              size='icon-round'
              aria-label='Next Recommendation'
              disabled={loading}
              onClick={() => {
                step(1)
              }}>
              <ChevronRightIcon className='size-5' />
            </Button>
          </div>
        )}
      </div>
      {isError && (
        <LoadError
          message='Couldn’t load the recommendations'
          retrying={isFetching}
          onRetry={() => {
            void refetch()
          }}
          className='mx-4 aspect-video rounded-xl bg-card md:mx-0 md:aspect-auto md:h-60'
        />
      )}
      {!isError && (
        <div className='carousel-frame'>
          {loading ? (
            <output
              aria-label='Loading recommendations'
              data-skeleton
              className='carousel-track'>
              {Array.from({ length: SKELETON_CARDS }, (_, index) => (
                // oxlint-disable-next-line no-array-index-key
                <CardSkeleton
                  key={index}
                  active={index === SKELETON_CENTRE}
                  after={index > SKELETON_CENTRE}
                />
              ))}
            </output>
          ) : (
            // A new order is a new row, which fades in on its first song
            <div
              key={first}
              ref={setTrack}
              data-bench='carousel'
              // oxlint-disable-next-line no-noninteractive-tabindex -- a scrolling region must be focusable so the arrow keys can scroll it
              tabIndex={0}
              className='focus-inset carousel-track appear rounded-xl'>
              {slides.map(({ index, item, near }) => (
                <SongCard
                  // oxlint-disable-next-line no-array-index-key -- each song appears once per copy
                  key={index}
                  item={item}
                  clone={index < home || index >= home + count}
                  near={near}
                  priority={index % count === 0}
                />
              ))}
            </div>
          )}
        </div>
      )}
      <output className='sr-only'>
        {current && `${current.title}, ${(settled ?? 0) + 1} of ${count}`}
      </output>
    </section>
  )
}

export default SongHighlightCarousel

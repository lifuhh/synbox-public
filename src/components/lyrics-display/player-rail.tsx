import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import {
  BookOpenTextIcon,
  ListPlusIcon,
  BookmarkCheckIcon,
  BookmarkIcon,
  EllipsisIcon,
  LanguagesIcon,
  LoaderCircleIcon,
  MessageSquareTextIcon,
  Share2Icon,
  ShareIcon,
  SparklesIcon,
  ThumbsUpIcon,
} from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { Fragment, use, useEffect, useId, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'

import { ariaKeys, SHORTCUTS } from '@/components/player-stage/shortcuts'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ToastAction } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useToast } from '@/components/ui/use-toast'
import {
  GENERATE_LABELS,
  startGenerating,
  useGenerationPhase,
} from '@/components/watch/generate-lyrics-button'
import { SaveToPlaylist } from '@/components/watch/save-to-playlist'
import {
  chartSongAtom,
  currentVideoAtom,
  lyricsVisibilityAtom,
  romajiVisibilityAtom,
  translationFirstAtom,
  translationIsEnglishAtom,
  translationVisibilityAtom,
  playerChromeOpenAtom,
  lyricsStyleAtom,
  lyricsStylePanelAtom,
  lyricsTwoLinesAtom,
} from '@/context/atoms'
import { useArmed } from '@/hooks/use-armed'
import {
  useLyricsSurface,
  useMediaQuery,
  usePortrait,
} from '@/hooks/use-media-query'
import { seenAccount } from '@/lib/account-state'
import { signInWithGoogle, useAccess, useAccount } from '@/lib/auth'
import {
  addFavoriteAtom,
  isFavoriteAtom,
  removeFavoriteAtom,
} from '@/lib/library/store'
import type { LyricsStyle } from '@/lib/lyrics-style'
import {
  DEFAULT_LYRICS_STYLE,
  encodeSharedStyle,
  sameLyricsStyle,
} from '@/lib/lyrics-style'
import { useMenuOffset } from '@/lib/menu-offset'
import { useLikeSong, useSongStats } from '@/lib/song-stats'
import { track, trackLyricsFeature } from '@/lib/usage'
import { cn } from '@/utils/cn'

import { LyricsThemePicker } from './lyrics-theme-picker'
import { LyricsVersionsMenu } from './lyrics-versions-menu'
import {
  RailButton,
  RailInline,
  RailTooltip,
  RailTooltipsOff,
} from './rail-button'
import { useRailReport } from './report-sent-note'
import { RowSwap, useExchange } from './row-swap'

// The style panel peeks open while the pointer rests on its button, and closes once the pointer has been off
// button and panel this long; a click pins it. The only hover-to-open surface left: it previews, and menus
// open on a click
const PEEK_OPEN_MS = 100
const PEEK_CLOSE_MS = 500

// A panel closed while the pointer is on the button or panel (a pick, a click elsewhere) stays closed until
// the pointer has left the button once
const usePeek = () => {
  const [panel, setPanel] = useAtom(lyricsStylePanelAtom)
  const insideRef = useRef(false)
  const armedRef = useRef(true)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (panel === 'closed' && insideRef.current) {
      armedRef.current = false
    }
  }, [panel])
  useEffect(
    () => () => {
      clearTimeout(timerRef.current)
      setPanel('closed')
    },
    [setPanel]
  )

  const enter = (fromButton: boolean) => {
    insideRef.current = true
    clearTimeout(timerRef.current)
    if (fromButton && armedRef.current && panel === 'closed') {
      timerRef.current = setTimeout(() => {
        setPanel((current) => (current === 'closed' ? 'peek' : current))
      }, PEEK_OPEN_MS)
    }
  }
  const leave = (fromButton: boolean) => {
    insideRef.current = false
    if (fromButton) {
      armedRef.current = true
    }
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      setPanel((current) => (current === 'peek' ? 'closed' : current))
    }, PEEK_CLOSE_MS)
  }
  return { enter, leave, panelOpen: panel !== 'closed' }
}

// Each platform's own share glyph: the box and arrow on Apple devices, the three linked dots elsewhere
const PlatformShareIcon = /Mac|iPhone|iPad/u.test(navigator.userAgent)
  ? ShareIcon
  : Share2Icon

// The song's link, carrying the lyrics style it is being watched with, so it opens looking the same.
// Nothing to carry while the style is still the app's own
const shareUrl = (style: LyricsStyle) => {
  const url = new URL(window.location.href)
  if (sameLyricsStyle(style, DEFAULT_LYRICS_STYLE)) {
    url.searchParams.delete('style')
  } else {
    url.searchParams.set('style', encodeSharedStyle(style))
  }
  return url
}

// Bookmarks and playlists live with an account (on every device): a guest's rail leaves them out. After a session
// expired they still work: the changes wait on the device for the account
const forLibrary = (hasLibrary: boolean, actions: SongAction[]) =>
  hasLibrary ? actions : []

// One of the song's own actions (bookmark, playlist, share, read), drawn as a rail button or a menu item
interface SongAction {
  label: string
  icon: ReactNode
  disabled: boolean
  handleSelect: () => void
  // Left out of the watch page's row
  stageOnly?: boolean
  // A toggle's state, for its button's pressed look and aria-pressed
  pressed?: boolean
}

// Like: a toggle, one per account; the thumb fills while it is on. Likes are for accounts, as reports are: a
// guest's press signs in instead
const useLikeAction = (videoId: string): SongAction => {
  const guest = useAccess().kind === 'guest'
  const liked = useSongStats(videoId).data?.liked === true
  const { mutate: like } = useLikeSong(videoId)
  if (guest) {
    return {
      disabled: videoId === '',
      handleSelect: () => {
        void signInWithGoogle()
      },
      icon: <ThumbsUpIcon className='size-5 shrink-0' />,
      label: 'Sign In to Like',
    }
  }
  return {
    disabled: videoId === '',
    handleSelect: () => {
      like(!liked)
    },
    icon: (
      <ThumbsUpIcon
        className={cn('size-5 shrink-0', liked && 'fill-current')}
      />
    ),
    label: 'Like',
    pressed: liked,
  }
}

// The song's actions. A chart song (Top 100 Japan, not yet in Synbox) can only be generated or shared: nothing
// else is kept for it
const useSongActions = (
  videoId: string,
  share: SongAction,
  libraryActions: SongAction[]
): { actions: SongAction[]; chart: boolean } => {
  const chart = useAtomValue(chartSongAtom)?.videoId === videoId
  const title = useAtomValue(currentVideoAtom)?.title
  const phase = useGenerationPhase(videoId)
  if (!chart) {
    return { actions: libraryActions, chart }
  }
  const generate: SongAction = {
    disabled: phase !== null,
    handleSelect: () => {
      startGenerating(videoId, title)
    },
    icon:
      phase === null ? (
        <SparklesIcon className='size-5 shrink-0' />
      ) : (
        <LoaderCircleIcon className='size-5 shrink-0 motion-safe:animate-spin' />
      ),
    label: GENERATE_LABELS[phase ?? 'idle'],
    // The watch page offers it in the lyrics panel, as a labelled button
    stageOnly: true,
  }
  return { actions: [generate, share], chart }
}

const BookmarkGlyph = ({ bookmarked }: { bookmarked: boolean }) =>
  bookmarked ? (
    <BookmarkCheckIcon className='size-5 shrink-0 fill-current [&>path:last-child]:stroke-black' />
  ) : (
    <BookmarkIcon className='size-5 shrink-0 -scale-x-100' />
  )

// On a phone on its side the rail is a column beside a video only ~390px tall, and upright a row across a screen
// ~400px wide: the lyrics' buttons fill either, so the song's own actions wait behind More
const SongActionsMenu = ({
  actions,
  hidden,
  buttonRef,
}: {
  actions: SongAction[]
  hidden: boolean
  buttonRef: RefObject<HTMLButtonElement | null>
}) => {
  const [open, setOpen] = useState(false)
  // Upright the rail lies along the bottom, so the menu opens up from it
  const portrait = usePortrait()
  const side = portrait ? 'top' : 'right'
  const { measure, offset, triggerRef } = useMenuOffset<HTMLButtonElement>(side)
  if (hidden) {
    return null
  }
  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next) {
          measure()
        }
        setOpen(next)
      }}>
      <DropdownMenuTrigger asChild>
        <RailButton
          ref={(node) => {
            triggerRef.current = node
            buttonRef.current = node
          }}
          label='More Actions'
          className={cn(
            'hidden portrait:grid short:grid',
            open && 'bg-black/75'
          )}>
          <EllipsisIcon className='size-5 shrink-0' />
        </RailButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        align='end'
        sideOffset={offset}
        collisionPadding={8}>
        {actions.map((action) => (
          <DropdownMenuItem
            key={action.label}
            disabled={action.disabled}
            onSelect={action.handleSelect}>
            {/* As the other menus space their icons */}
            <span className='mr-2 flex'>{action.icon}</span>
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Inline (the watch page), the lyrics toggles and the song's actions are two groups that wrap whole, so a
// narrow screen gets a row of each and never one button alone on a second row
// On a phone each group is a row of equal cells across the whole width, every button filling its cell, so no row
// leaves a third of the screen empty
const groupClass = (inline: boolean) =>
  inline
    ? 'flex items-center gap-2 watch-narrow:grid watch-narrow:grid-flow-col watch-narrow:auto-cols-fr'
    : 'contents'

// The song's actions as buttons, but on a phone's floating rail (on its side or upright) behind More instead. A
// chart song has no lyrics to show or style: its rail is its two actions, Generate Lyrics first, never behind More
const actionsClass = (inline: boolean, chart: boolean) =>
  chart
    ? groupClass(inline)
    : cn(groupClass(inline), 'short:hidden', !inline && 'portrait:hidden')
const lyricsGroupClass = (inline: boolean, empty: boolean) =>
  empty ? 'hidden' : groupClass(inline)
// A gap between the lyrics' buttons and the song's, the discs' own spacing again
const dividerClass = (chart: boolean) => (chart ? 'hidden' : 'size-1 shrink-0')

// Set on the stage's rail while it is slid away, for what is drawn outside its box
const railClosed = (inline: boolean, open: boolean) =>
  inline || open ? undefined : true

const railClass = (inline: boolean, interactive: boolean, open: boolean) =>
  inline
    ? 'flex w-fit max-w-full flex-wrap items-center gap-x-5 gap-y-2 watch-narrow:w-full watch-narrow:flex-col watch-narrow:items-stretch'
    : cn(
        // Discs on the video, no panel: padded so their shadows and focus rings aren't clipped. Upright they scroll
        // sideways only on a phone narrower than the discs, so the wheel stays native: no mouse reaches it there
        'flex flex-col items-center gap-2 p-2 transition-translate-fade duration-300 ease-out short:gap-1.5',
        'portrait:no-scrollbar portrait:max-w-[calc(100vw-0.5rem)] portrait:flex-row portrait:overflow-x-auto',
        interactive && 'pointer-events-auto',
        // Past the notch inset too, or a phone on its side shows the rail's edge beside it
        open
          ? 'translate-x-0'
          : '-translate-x-[calc(100%+var(--safe-left))] motion-reduce:translate-x-0 motion-reduce:opacity-0 portrait:translate-x-0 portrait:opacity-0'
      )

// The Translations and Romaji buttons' own box. On the stage it spaces and turns them exactly as the rail does
// (railClass), so the rail looks as it would without it, and it is what the swap floats beside. Inline it is no box
// at all: the row's own flex or grid places the pair, the swap between them
const pairClass = (inline: boolean) =>
  inline
    ? 'contents'
    : 'relative flex flex-col items-center gap-2 short:gap-1.5 portrait:flex-row'

// One of the two rows under a lyric line, as its button on the rail
interface RowToggle {
  label: string
  tip: string
  icon: ReactNode
  on: boolean
  handleToggle: () => void
}

// What the lyrics over the video show, and Lyrics Style
const VideoLyricsButtons = ({
  anchorRef,
  anchorId,
  peek,
}: {
  anchorRef: RefObject<HTMLElement | null>
  anchorId: string
  peek: ReturnType<typeof usePeek>
}) => {
  const [showLyrics, setShowLyrics] = useAtom(lyricsVisibilityAtom)
  const [showRomaji, setShowRomaji] = useAtom(romajiVisibilityAtom)
  const [showTranslation, setShowTranslation] = useAtom(
    translationVisibilityAtom
  )
  const [english, setEnglish] = useAtom(translationIsEnglishAtom)
  const languageLabel = english
    ? 'View Chinese Translations'
    : 'View English Translations'
  const romaji: RowToggle = {
    handleToggle: () => {
      setShowRomaji(!showRomaji)
      trackLyricsFeature('romaji', !showRomaji)
    },
    icon: <span className='text-base leading-none font-semibold'>R</span>,
    label: 'Romaji',
    on: showRomaji,
    tip: showRomaji ? 'Hide Romaji' : 'Show Romaji',
  }
  const translation: RowToggle = {
    handleToggle: () => {
      setShowTranslation(!showTranslation)
      trackLyricsFeature('translation', !showTranslation)
    },
    icon: <LanguagesIcon className='size-5 shrink-0' />,
    label: 'Translations',
    on: showTranslation,
    tip: showTranslation ? 'Hide Translations' : 'Show Translations',
  }
  // The two buttons stand in their rows' order under the line, the swap between them. Each button keeps its place
  // in the page and takes the other's part when the order changes (useExchange), so the focus stays where it was
  const [translationFirst, setTranslationFirst] = useAtom(translationFirstAtom)
  const rows = translationFirst ? [translation, romaji] : [romaji, translation]
  const firstRef = useRef<HTMLButtonElement>(null)
  const secondRef = useRef<HTMLButtonElement>(null)
  useExchange(translationFirst, firstRef, secondRef)
  // Karaoke Style (never upright: stage-lyrics.tsx) has no translation row under a line: nothing to swap there
  const surface = useLyricsSurface()
  const twoLines = useAtomValue(lyricsTwoLinesAtom) && surface !== 'portrait'
  const [swapped, setSwapped] = useState('')
  return (
    <>
      <RailTooltip
        label={showLyrics ? 'Hide Lyrics' : 'Show Lyrics'}
        keys={SHORTCUTS.lyrics.caps}>
        <RailButton
          label='Lyrics'
          aria-keyshortcuts={ariaKeys('lyrics')}
          pressed={showLyrics}
          onClick={() => {
            setShowLyrics(!showLyrics)
            trackLyricsFeature('lyrics', !showLyrics)
          }}>
          <MessageSquareTextIcon className='size-5 shrink-0' />
        </RailButton>
      </RailTooltip>
      {/* The pair in a box of their own, laid out as the rail lays out its buttons, so the swap can float beside
          it on the stage without taking a place in the rail (row-swap.tsx › RowSwap) */}
      <div className={pairClass(use(RailInline))}>
        {rows.map((row, at) => (
          // Places, not rows: the first and the second button, whichever row each holds
          // oxlint-disable-next-line no-array-index-key
          <Fragment key={at}>
            {at === 1 && (
              <RowSwap
                flipped={!translationFirst}
                shown={showRomaji && showTranslation && !twoLines}
                onSwap={() => {
                  setTranslationFirst(!translationFirst)
                  setSwapped(
                    translationFirst
                      ? 'Romaji above translations'
                      : 'Translations above romaji'
                  )
                }}
              />
            )}
            <RailTooltip label={row.tip}>
              <RailButton
                ref={at === 0 ? firstRef : secondRef}
                label={row.label}
                pressed={row.on}
                onClick={row.handleToggle}>
                {row.icon}
              </RailButton>
            </RailTooltip>
          </Fragment>
        ))}
      </div>
      {/* Rendered empty first, so the new order is announced when it is set */}
      <output className='sr-only'>{swapped}</output>
      <RailTooltip label={languageLabel}>
        <RailButton
          label={languageLabel}
          onClick={() => {
            setEnglish(!english)
            trackLyricsFeature('language', !english)
          }}>
          <span className='text-sm leading-none font-semibold'>
            {english ? 'EN' : '中'}
          </span>
        </RailButton>
      </RailTooltip>
      <LyricsThemePicker
        anchorRef={anchorRef}
        anchorId={anchorId}
        peek={peek}
      />
    </>
  )
}

// The player's own buttons: the lyrics toggles and style, versions (admins), bookmark, share and Read Lyrics.
// Floating, it is the stage's rail that shows and hides with the rest of its UI. Inline, it is a row under the
// video on the watch page, always there
const PlayerRail = ({ inline = false }: { inline?: boolean }) => {
  const { videoId = '' } = useParams<{ videoId: string }>()
  const navigate = useNavigate()
  const { admin } = useAccess()
  const hasLibrary = seenAccount(useAccount()).state !== 'guest'
  const { toast } = useToast()
  const panelRef = useRef<HTMLElement>(null)
  const panelId = useId()
  const open = useAtomValue(playerChromeOpenAtom)
  const armed = useArmed(open)
  const peek = usePeek()
  // The video's lyrics toggles and Lyrics Style act on the lyrics over the video. A narrow watch page draws none
  // there (the panel under it carries them, with its own Text Style), so they wait for the full-screen player
  const wide = useMediaQuery('(min-width: 1000px)')
  const videoLyrics = !inline || wide

  // Published so that in portrait, where the rail sits on the control bar, the notices and the lyrics stay
  // above it
  useEffect(() => {
    const observe = (panel: HTMLElement) => {
      const root = document.documentElement
      const observer = new ResizeObserver(() => {
        root.style.setProperty('--player-rail-h', `${panel.offsetHeight}px`)
      })
      observer.observe(panel)
      return () => {
        observer.disconnect()
        root.style.removeProperty('--player-rail-h')
      }
    }
    const panel = panelRef.current
    return panel && !inline ? observe(panel) : undefined
  }, [inline])

  const currentVideo = useAtomValue(currentVideoAtom)
  const [saving, setSaving] = useState(false)
  const report = useRailReport(videoId, inline)
  const likeAction = useLikeAction(videoId)
  const saveButton = useRef<HTMLButtonElement>(null)
  const addFavorite = useSetAtom(addFavoriteAtom)
  const removeFavorite = useSetAtom(removeFavoriteAtom)
  const isFavorite = useAtomValue(isFavoriteAtom)
  const bookmarked = currentVideo ? isFavorite(currentVideo.videoId) : false

  const touch = useMediaQuery('(pointer: coarse)')
  const nativeShare = touch && 'share' in navigator
  const shareLabel = nativeShare ? 'Share' : 'Copy Link'
  const lyricsStyle = useAtomValue(lyricsStyleAtom)

  const handleShare = async () => {
    const url = shareUrl(lyricsStyle)
    track({ name: 'share', props: { method: nativeShare ? 'sheet' : 'copy' } })
    // Phones share through the system sheet; an installed app has no address bar to copy from
    if (nativeShare) {
      try {
        await navigator.share({
          title: currentVideo?.title ?? 'Synbox',
          url: url.href,
        })
      } catch (error) {
        // Closing the sheet rejects with AbortError, which is not a failure
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          toast({
            description: 'Press Share again',
            title: 'Couldn’t Share',
            variant: 'destructive',
          })
        }
      }
      return
    }
    try {
      await navigator.clipboard.writeText(url.href)
      toast({
        description: url.searchParams.has('style')
          ? 'Opens with your lyrics style'
          : undefined,
        duration: 2000,
        title: 'Link Copied',
      })
    } catch {
      // The link itself, to select and copy by hand (the installed app has no address bar)
      toast({
        description: <span className='select-all'>{url.href}</span>,
        title: 'Couldn’t Copy the Link',
        variant: 'destructive',
      })
    }
  }

  const handleBookmark = () => {
    if (!currentVideo) {
      return
    }
    const video = currentVideo
    if (bookmarked) {
      removeFavorite(video.videoId)
      toast({
        action: (
          <ToastAction
            altText='Undo Remove Bookmark'
            onClick={() => {
              addFavorite(video)
            }}>
            Undo
          </ToastAction>
        ),
        description: 'Removed Bookmark',
        duration: 5000,
      })
    } else {
      addFavorite(video)
      toast({
        action: (
          <ToastAction
            altText='Undo Add Bookmark'
            onClick={() => {
              removeFavorite(video.videoId)
            }}>
            Undo
          </ToastAction>
        ),
        description: 'Added to Bookmarks',
        duration: 5000,
      })
    }
  }

  const bookmarkLabel = (() => {
    if (!currentVideo) {
      return 'No Video Selected'
    }
    return bookmarked ? 'Remove from Bookmarks' : 'Add to Bookmarks'
  })()

  const shareAction: SongAction = {
    disabled: false,
    handleSelect: () => {
      void handleShare()
    },
    icon: <PlatformShareIcon className='size-5 shrink-0' />,
    label: shareLabel,
  }
  const reportAction: SongAction = {
    disabled: videoId === '',
    handleSelect: report.open,
    icon: report.icon,
    label: report.label,
  }
  const libraryActions = forLibrary(hasLibrary, [
    {
      disabled: !currentVideo,
      handleSelect: handleBookmark,
      icon: <BookmarkGlyph bookmarked={bookmarked} />,
      label: bookmarkLabel,
    },
    {
      disabled: !currentVideo,
      handleSelect: () => {
        setSaving(true)
      },
      icon: <ListPlusIcon className='size-5 shrink-0' />,
      label: 'Save to Playlist',
    },
  ])
  const { actions: songActions, chart } = useSongActions(videoId, shareAction, [
    likeAction,
    ...libraryActions,
    shareAction,
    // The song's lyrics as a page to read or play along without the video. The watch page has them right
    // under the video already
    {
      disabled: videoId === '',
      handleSelect: () => {
        void navigate(`/lyrics/${videoId}`)
      },
      icon: <BookOpenTextIcon className='size-5 shrink-0' />,
      label: 'Read Lyrics',
      stageOnly: true,
    },
    reportAction,
  ])
  const actions = songActions.filter(
    (action) => !(inline && action.stageOnly === true)
  )
  const refOf = (action: SongAction) => {
    if (action === reportAction) {
      return report.buttonRef
    }
    return action.label === 'Save to Playlist' ? saveButton : undefined
  }

  return (
    // Hoverable tooltips wait for a pointer move to close after the trigger is left, and none comes once
    // the pointer is outside the window or over the YouTube iframe, so the label outlived the hidden rail
    <TooltipProvider delayDuration={190} disableHoverableContent>
      <RailInline value={inline}>
        <RailTooltipsOff value={peek.panelOpen}>
          {/* Left edge, vertically centred, a phone on its side too (owner, 2026-10-25), with the control bar
            starting to its right there; in portrait a row on the control bar, in thumb reach */}
          <div
            className={
              inline
                ? 'min-w-0'
                : 'pointer-events-none fixed top-1/2 left-(--safe-left) z-50 -translate-y-1/2 portrait:top-auto portrait:bottom-[var(--stage-controls-h,5rem)] portrait:left-1/2 portrait:-translate-x-1/2 portrait:translate-y-0'
            }>
            <nav
              ref={panelRef}
              id={panelId}
              data-player-chrome={inline ? undefined : true}
              // The swap floats outside the rail's box, so it fades as the rail slides away (row-swap.tsx)
              data-rail-closed={railClosed(inline, open)}
              aria-label='Player Controls'
              className={railClass(inline, open && armed, open)}>
              <div
                className={lyricsGroupClass(
                  inline,
                  chart || (!videoLyrics && !(admin && videoId !== ''))
                )}>
                {videoLyrics && (
                  <VideoLyricsButtons
                    anchorRef={panelRef}
                    anchorId={panelId}
                    peek={peek}
                  />
                )}
                {admin && videoId !== '' && (
                  <LyricsVersionsMenu videoId={videoId} />
                )}
              </div>

              {!inline && <div className={dividerClass(chart)} />}

              <div className={actionsClass(inline, chart)}>
                {actions.map((action) => (
                  <RailTooltip
                    // Report keeps its button as its label turns to Report Sent: focus and the note stay on it
                    key={action === reportAction ? 'report' : action.label}
                    label={action.label}
                    hidden={action === reportAction && report.sent}>
                    <RailButton
                      ref={refOf(action)}
                      label={action.label}
                      // Lit while on; off, an action looks like the others, not like a dimmed lyrics toggle
                      pressed={action.pressed === true ? true : undefined}
                      aria-pressed={action.pressed}
                      disabled={action.disabled}
                      onClick={action.handleSelect}>
                      {action.icon}
                    </RailButton>
                  </RailTooltip>
                ))}
              </div>
              {!inline && (
                <SongActionsMenu
                  actions={actions}
                  hidden={chart}
                  buttonRef={report.moreRef}
                />
              )}
            </nav>
          </div>
        </RailTooltipsOff>
      </RailInline>
      {currentVideo && (
        <SaveToPlaylist
          song={currentVideo}
          open={saving}
          onOpenChange={setSaving}
          returnFocusRef={saveButton}
        />
      )}
      {report.dialog}
      {report.note}
    </TooltipProvider>
  )
}

export default PlayerRail

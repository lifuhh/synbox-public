import { useQueryClient } from '@tanstack/react-query'
import {
  ChevronRightIcon,
  CircleQuestionMarkIcon,
  MailIcon,
  MegaphoneIcon,
  MessageSquareIcon,
  MicVocalIcon,
  UserIcon,
  LogOutIcon,
  ShieldIcon,
} from 'lucide-react'
import { lazy, Suspense, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'

import { BenefitList } from '@/components/account/sign-in-sheet'
import {
  GENERATED_SONGS_PATH,
  useShowGenerated,
} from '@/components/library/library'
import { BoxScrollbar } from '@/components/shared/doc-scroll'
import { GoogleMark } from '@/components/shared/google-mark'
import { NewDot } from '@/components/shared/new-dot'
import { UserAvatar } from '@/components/shared/user-avatar'
import { Button } from '@/components/ui/button'
import { openRequestMore } from '@/lib/account-prompts'
import {
  requestText,
  signInWithGoogle,
  signOut,
  songsLeftText,
  useAccess,
  useGuestSongUsed,
  useMe,
} from '@/lib/auth'
import type { Quota } from '@/lib/auth'
import { WRITE_HINTS } from '@/lib/feedback'
import { forgetMySongs } from '@/lib/offline/sync'
import { QUERY_KEYS } from '@/lib/react-query/query-keys'
import { useWhatsNew, whatsNewPath } from '@/lib/whats-new'

// Their own chunks: loaded on the first press of Contact Me or Send Feedback
const ContactDialog = lazy(
  async () => await import('@/components/shared/contact-dialog')
)
const FeedbackDialog = lazy(
  async () => await import('@/components/shared/feedback-dialog')
)

const ROW =
  'flex min-h-12 items-center gap-3 rounded-xl px-4 text-left label-icons transition-colors hover:bg-accent'

// A row that opens a page: its icon, its label, a chevron
const LinkRow = ({
  to,
  icon,
  label,
  unread = false,
  onClick,
}: {
  to: string
  icon: ReactNode
  label: string
  onClick?: () => void
  // A dot after the label: something there the listener hasn't seen (What's New)
  unread?: boolean
}) => (
  <Link to={to} className={ROW} onClick={onClick}>
    <span className='grid size-6 shrink-0 place-items-center text-muted-foreground'>
      {icon}
    </span>
    <span className='flex min-w-0 flex-1 items-center gap-2 text-foreground'>
      <span className='truncate'>{label}</span>
      {unread && <NewDot />}
    </span>
    <ChevronRightIcon
      className='size-5 shrink-0 text-muted-foreground'
      aria-hidden
    />
  </Link>
)

// A row that opens a dialog: its icon, its label and a secondary line beside it, read as the row's description
const DialogRow = ({
  icon,
  label,
  hint,
  onClick,
}: {
  icon: ReactNode
  label: string
  hint: string
  onClick: () => void
}) => {
  const hintId = useId()
  return (
    <button
      type='button'
      className={ROW}
      aria-describedby={hintId}
      onClick={onClick}>
      <span className='grid size-6 shrink-0 place-items-center text-muted-foreground'>
        {icon}
      </span>
      <span className='flex min-w-0 flex-1 items-baseline gap-2'>
        <span className='shrink-0 text-foreground'>{label}</span>
        <span
          id={hintId}
          aria-hidden
          className='min-w-0 truncate text-sm text-muted-foreground'>
          {hint}
        </span>
      </span>
    </button>
  )
}

// A text button inside a line of text: its press area reaches 8px above and below the line
const INLINE_ACTION =
  "relative font-medium text-foreground underline underline-offset-4 after:absolute after:-inset-x-1 after:-inset-y-2 after:content-['']"

const guestLine = (freeSong: boolean) =>
  freeSong ? 'Your first song is free' : 'Browsing stays free for everyone'

// Under the name: the songs left today with Request More beside it (a quiet second step, for an account on a daily
// number with no request waiting; none for an admin), then where the latest request stands. For a guest, their
// free song while it's there
const AccountLines = ({
  user,
  quota,
  freeSong,
}: {
  user: { email: string } | null
  quota: Quota | undefined
  freeSong: boolean
}) => {
  if (user === null || quota === undefined) {
    return (
      <p className='text-sm text-pretty text-muted-foreground'>
        {user === null ? guestLine(freeSong) : user.email}
      </p>
    )
  }
  const request = requestText(quota.request)
  const canRequest = quota.limit !== null && quota.request?.status !== 'open'
  return (
    <>
      <p className='text-sm text-pretty text-muted-foreground'>
        {songsLeftText(quota)}
        {canRequest && (
          // The dot and the button wrap together, never a dot left at a line's end
          <span className='whitespace-nowrap'>
            {' · '}
            <button
              type='button'
              onClick={openRequestMore}
              className={INLINE_ACTION}>
              Request More
            </button>
          </span>
        )}
      </p>
      {request !== null && (
        <p className='text-sm text-pretty text-muted-foreground'>{request}</p>
      )}
    </>
  )
}

// The installed app's You tab: the account and the app's own pages. The songs are in the Library tab; the ones the
// account generated have a row here too, since a listener looks for what is theirs under their name
const YouPage = () => {
  const [box, setBox] = useState<HTMLElement | null>(null)
  // Mounted from its first opening on, so it can animate closed
  const [contact, setContact] = useState<'closed' | 'open' | null>(null)
  const [feedback, setFeedback] = useState<'closed' | 'open' | null>(null)
  const queryClient = useQueryClient()
  const whatsNew = useWhatsNew()
  const showGenerated = useShowGenerated()
  const { data: me } = useMe()
  const user = me?.user ?? null
  const quota = me?.quota
  const access = useAccess()
  const guestSpent = useGuestSongUsed(access.kind === 'guest' && access.ready)

  return (
    <section
      ref={setBox}
      data-scroll-top
      className='flex flex-1 flex-col overflow-y-auto pt-(--topbar-h) page-x pb-page-bottom'>
      <title>You · Synbox</title>
      <div className='mx-auto flex w-full max-w-xl flex-col gap-6 pt-6 short:gap-4 short:pt-4'>
        <h1 className='text-2xl font-semibold tracking-tight text-foreground sm:text-3xl'>
          You
        </h1>

        <div className='flex flex-col gap-3 rounded-2xl bg-card p-4'>
          <div className='flex items-center gap-3'>
            <span className='grid size-12 shrink-0 place-items-center overflow-hidden rounded-full bg-muted text-muted-foreground'>
              <UserAvatar
                src={
                  user?.image === undefined || user.image === ''
                    ? null
                    : user.image
                }
                fallback={
                  <UserIcon className='size-7 fill-current' aria-hidden />
                }
              />
            </span>
            <div className='min-w-0'>
              <p className='truncate font-medium text-foreground'>
                {user ? user.name : 'Guest'}
              </p>
              <AccountLines
                user={user}
                quota={quota}
                freeSong={
                  access.kind === 'guest' && access.newSong && !guestSpent
                }
              />
            </div>
          </div>
          {user === null && <BenefitList className='short:hidden' />}
          {user ? (
            <Button
              variant='outline'
              gap='md'
              onClick={() => {
                void (async () => {
                  await signOut()
                  forgetMySongs()
                  await queryClient.invalidateQueries({
                    queryKey: [QUERY_KEYS.GET_ME],
                  })
                })()
              }}>
              <LogOutIcon className='size-5' aria-hidden />
              Sign Out
            </Button>
          ) : (
            <Button
              variant='solid'
              gap='md'
              onClick={() => {
                void signInWithGoogle()
              }}>
              <GoogleMark />
              Continue With Google
            </Button>
          )}
        </div>

        <div className='flex flex-col'>
          <LinkRow
            to={whatsNewPath()}
            icon={<MegaphoneIcon className='size-5' />}
            label='What’s New'
            unread={whatsNew.unread}
          />
          {user !== null && (
            <LinkRow
              to={GENERATED_SONGS_PATH}
              icon={<MicVocalIcon className='size-5' />}
              label='Generated Songs'
              onClick={showGenerated}
            />
          )}
          {user?.role === 'admin' && (
            <LinkRow
              to='/admin'
              icon={<ShieldIcon className='size-5' />}
              label='Admin'
            />
          )}
          <LinkRow
            to='/about'
            icon={<CircleQuestionMarkIcon className='size-5' />}
            label='About'
          />
          <DialogRow
            icon={<MessageSquareIcon className='size-5' />}
            label='Send Feedback'
            hint={WRITE_HINTS.feedback}
            onClick={() => {
              setFeedback('open')
            }}
          />
          <DialogRow
            icon={<MailIcon className='size-5' />}
            label='Contact Me'
            hint={WRITE_HINTS.contact}
            onClick={() => {
              setContact('open')
            }}
          />
        </div>
        <p className='px-4 text-xs text-muted-foreground'>
          Version {__BUILD_ID__}
        </p>
      </div>
      <BoxScrollbar box={box} />
      {feedback !== null && (
        <Suspense>
          <FeedbackDialog
            open={feedback === 'open'}
            onOpenChange={(open) => {
              setFeedback(open ? 'open' : 'closed')
            }}
          />
        </Suspense>
      )}
      {contact !== null && (
        <Suspense>
          <ContactDialog
            open={contact === 'open'}
            onOpenChange={(open) => {
              setContact(open ? 'open' : 'closed')
            }}
          />
        </Suspense>
      )}
    </section>
  )
}

export default YouPage

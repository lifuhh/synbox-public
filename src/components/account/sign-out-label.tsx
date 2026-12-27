import { useAtomValue } from 'jotai'
import { LoaderCircleIcon, LogOutIcon } from 'lucide-react'

import { signingOutAtom } from '@/lib/sign-out'
import { cn } from '@/utils/cn'

// Sign Out's icon and words, wherever it is pressed: on its way, both say so
export const SignOutLabel = ({ iconClassName }: { iconClassName?: string }) => {
  const signingOut = useAtomValue(signingOutAtom)
  const Icon = signingOut ? LoaderCircleIcon : LogOutIcon
  return (
    <>
      <Icon
        aria-hidden
        className={cn(
          'size-5 shrink-0',
          signingOut && 'motion-safe:animate-spin',
          iconClassName
        )}
      />
      <span>{signingOut ? 'Signing Out…' : 'Sign Out'}</span>
    </>
  )
}

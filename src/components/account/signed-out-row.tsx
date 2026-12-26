import { useState } from 'react'

import { GoogleMark } from '@/components/shared/google-mark'
import { Button } from '@/components/ui/button'
import { signInWithGoogle } from '@/lib/auth'

// Over the library after its session expired: the songs stay, and new changes wait here until the same account is back
export const SignedOutRow = () => {
  const [pending, setPending] = useState(false)
  return (
    <div className='mx-auto flex w-full max-w-xl items-center justify-between gap-3 px-4 pb-4'>
      <p className='text-sm text-muted-foreground'>You’re signed out</p>
      <Button
        variant='toolbar-outline'
        gap='md'
        disabled={pending}
        onClick={() => {
          setPending(true)
          void (async () => {
            const result = await signInWithGoogle()
            if (result === null || result.error !== null) {
              setPending(false)
            }
          })()
        }}>
        <GoogleMark bare />
        Sign In
      </Button>
    </div>
  )
}

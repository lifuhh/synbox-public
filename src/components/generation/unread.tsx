import { cn } from '@/utils/cn'

// Marks what was unread when the panel opened, at the row's left; read out as "Unread" before its name
export const UnreadDot = ({ className }: { className: string }) => (
  <span
    aria-hidden
    className={cn('absolute size-1.5 rounded-full bg-brand-light', className)}
  />
)
export const UNREAD_LABEL = <span className='sr-only'>Unread: </span>

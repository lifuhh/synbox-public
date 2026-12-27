import { lazy, useMemo } from 'react'
import type { ComponentType } from 'react'

interface PageModule {
  default: ComponentType
}

// A page in its own chunk, drawn at once when its code is already here. React's lazy() alone always shows the Suspense
// fallback the first time, loaded or not, and React then keeps a fallback up for 300 ms: each tab opened on
// placeholders. `load` fetches the code ahead
export const readyPage = (importPage: () => Promise<PageModule>) => {
  let loaded: ComponentType | null = null
  const load = async () => {
    const page = await importPage()
    loaded = page.default
    return page
  }
  const Lazy = lazy(load)
  // Which of the two is settled as it mounts: swapping them later would build the page again
  const Page = () => {
    const Drawn = useMemo<ComponentType>(() => loaded ?? Lazy, [])
    return <Drawn />
  }
  return { Page, load }
}

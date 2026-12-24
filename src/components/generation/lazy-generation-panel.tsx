import type { ComponentProps } from 'react'
import { useEffect, useState } from 'react'

import LoadError from '@/components/shared/load-error'

import type GenerationPanelType from './generation-panel'

type Panel = typeof GenerationPanelType

// The panel brings the motion library (about 41 KB of the first load), and most visits never open it. It is fetched
// as soon as there is something for it to show, ahead of the press that opens it. Not React.lazy, which draws its
// fallback for a frame even when the code is already here
let loaded: Panel | null = null

export const loadGenerationPanel = async (): Promise<Panel | null> => {
  try {
    // Nothing when the page is leaving (src/lib/pwa.ts › vite:preloadError)
    const module: { default: Panel } | undefined =
      await import('./generation-panel')
    loaded = module?.default ?? loaded
  } catch {
    // Offline: the panel says so and offers another try
  }
  return loaded
}

const LazyGenerationPanel = (props: ComponentProps<Panel>) => {
  // In an object: React calls a bare function given to useState
  const [state, setState] = useState({ Panel: loaded, failed: false })
  const { failed, Panel } = state
  useEffect(() => {
    let left = false
    if (Panel === null && !failed) {
      void (async () => {
        const next = await loadGenerationPanel()
        if (!left) {
          setState({ Panel: next, failed: next === null })
        }
      })()
    }
    return () => {
      left = true
    }
  }, [Panel, failed])

  if (Panel !== null) {
    return <Panel {...props} />
  }
  return failed ? (
    <LoadError
      message='Couldn’t load your songs'
      onRetry={() => {
        setState({ Panel: null, failed: false })
      }}
    />
  ) : (
    <div aria-busy className='h-40' />
  )
}

export default LazyGenerationPanel

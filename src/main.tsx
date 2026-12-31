import './polyfills'
import './lib/early-errors'
import './lib/home-pictures'
import ReactDOM from 'react-dom/client'

import App from './app'
import ErrorBoundary from './components/shared/error-boundary'
import { cjkFontsAfterLoad } from './lib/cjk-fonts'
import { loadErrorReports, reportReactError } from './lib/error-reports'
import { trackInputModality } from './lib/input-modality'
import AppRouter from './lib/nav/app-router'
import { lastDataRestored } from './lib/react-query/query-client'
import { QueryProvider } from './lib/react-query/query-provider'
import { surviveTranslation } from './lib/translated-page'
import { trackAppOpenLater } from './lib/usage-later'
import { trackZoom } from './lib/zoom'

surviveTranslation()
trackInputModality()
trackZoom()

const rootElement = document.querySelector('#root')
if (rootElement === null) {
  throw new Error('Missing #root element in index.html')
}

const root = ReactDOM.createRoot(rootElement, {
  onCaughtError: (caught, info) => {
    reportReactError(caught, info, true)
    console.error('Uncaught error:', caught, info)
  },
  onRecoverableError: (error, info) => {
    reportReactError(error, info, false)
  },
  onUncaughtError: (error, info) => {
    reportReactError(error, info, false)
  },
})

// The first render waits (150ms at most) for the lists kept from the last visit, so the app opens on them instead
// of drawing placeholders first; index.html's static page shows until then
// (not a top-level await: that splits the first load into a chunk per shared module)
const start = async () => {
  cjkFontsAfterLoad()
  await lastDataRestored()
  root.render(
    <AppRouter>
      <QueryProvider>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </QueryProvider>
    </AppRouter>
  )
  void loadErrorReports()
  // How the app was opened, for its owner (lib/usage.ts); loaded after the first render, so the first load doesn't
  // carry it
  trackAppOpenLater()
}
void start()

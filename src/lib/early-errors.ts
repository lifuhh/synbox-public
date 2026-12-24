import { keepWindowError } from './error-reports'

// Listening from the moment main.tsx imports this, ahead of the app's own modules, so an error in one of them is kept
window.addEventListener('error', (event) => {
  // A script from another site reports only a message
  keepWindowError(event.error ?? new Error(event.message))
})
window.addEventListener('unhandledrejection', (event) => {
  keepWindowError(event.reason)
})

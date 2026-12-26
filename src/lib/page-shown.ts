import { createContext } from 'react'

// False for a page kept behind another (shared/kept-home.tsx): what it does to the app around it (the document's title,
// the top scrim) stops until it shows again
export const PageShown = createContext(true)

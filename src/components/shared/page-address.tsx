import { useLayoutEffect } from 'react'
import { useLocation } from 'react-router'

import { pageAddress } from '../../../netlify/page-address'

// Writes the head's one tag of a kind, or takes it away. In place, because the page may have come with the tag
// (page-head.ts): a tag React renders is added beside it, and two canonical links count as none
const setTag = (
  name: 'link' | 'meta',
  key: [attribute: string, value: string],
  content: [attribute: string, value: string] | null
) => {
  const found = document.head.querySelector(`${name}[${key[0]}="${key[1]}"]`)
  if (content === null) {
    found?.remove()
    return
  }
  const tag = found ?? document.createElement(name)
  tag.setAttribute(...key)
  tag.setAttribute(...content)
  if (found === null) {
    document.head.append(tag)
  }
}

// Keeps the head's address in step with the page on screen: the app changes pages without a new document
export const PageAddress = () => {
  const { pathname } = useLocation()
  useLayoutEffect(() => {
    const address = pageAddress(pathname)
    setTag(
      'link',
      ['rel', 'canonical'],
      address === null ? null : ['href', address]
    )
    setTag(
      'meta',
      ['property', 'og:url'],
      address === null ? null : ['content', address]
    )
    setTag(
      'meta',
      ['name', 'robots'],
      address === null ? ['content', 'noindex'] : null
    )
  }, [pathname])
  return null
}

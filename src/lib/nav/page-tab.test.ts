import { NavigationType } from 'react-router'
import { describe, expect, test } from 'vite-plus/test'

import { rememberTab, tabOf } from './page-tab'

describe('the tab a page belongs to', () => {
  test('Back to the page the app opened on marks You, not the tab Back was pressed in', () => {
    const about = { key: 'opened-on', pathname: '/about' }
    const home = { key: 'home', pathname: '/' }
    expect(tabOf(about)).toBe('/you')
    rememberTab(about, home, NavigationType.Push)
    rememberTab(home, about, NavigationType.Pop)
    expect(tabOf(about)).toBe('/you')
  })

  test('Back to a page marks the tab it was opened from', () => {
    const home = { key: 'home-2', pathname: '/' }
    const privacy = { key: 'privacy', pathname: '/privacy' }
    const library = { key: 'library', pathname: '/library' }
    rememberTab(home, privacy, NavigationType.Push)
    rememberTab(privacy, library, NavigationType.Push)
    rememberTab(library, privacy, NavigationType.Pop)
    expect(tabOf(privacy)).toBe('/')
  })
})

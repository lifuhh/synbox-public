// @vitest-environment happy-dom
import { expect, it } from 'vite-plus/test'

import { leavePage, updateHeld } from '@/lib/update-hold'

import {
  forgetPlace,
  holdUpdateForSong,
  keptProgress,
  keptStart,
} from './song-hold'

const SONG = 'AAAAAAAAAAA'
const OTHER = 'BBBBBBBBBBB'
const at = (path: string) => new URL(path, 'https://synbox.test')
let song = { duration: 200, going: true, time: 50, videoId: SONG }
holdUpdateForSong(() => song)

it('holds an update for a song that goes on, and for one opened again from the mini bar', () => {
  song = { duration: 200, going: true, time: 50, videoId: SONG }
  expect(updateHeld(at('/library'))).toBe(true)
  song = { ...song, going: false }
  expect(updateHeld(at('/library'))).toBe(false)
  expect(updateHeld(at(`/v/${SONG}`))).toBe(true)
  expect(updateHeld(at(`/v/${OTHER}`))).toBe(false)
})

it('keeps where a paused song was until a song plays, and starts one that was over again', () => {
  song = { duration: 200, going: false, time: 50, videoId: SONG }
  leavePage()
  expect(keptStart(SONG)).toBe(50)
  expect(keptProgress(SONG)).toBe(0.25)
  expect(keptStart(OTHER)).toBe(0)
  // Another update comes before the next page's player has loaded the song
  song = { ...song, duration: 0, time: 0 }
  leavePage()
  expect(keptStart(SONG)).toBe(50)
  song = { ...song, duration: 200, time: 199 }
  leavePage()
  expect(keptStart(SONG)).toBe(0)
  song = { ...song, time: 50 }
  leavePage()
  forgetPlace()
  expect(keptStart(SONG)).toBe(0)
})

import { describe, expect, it } from 'vite-plus/test'

import { coverFit } from './cover-zoom'

const WIDTH = 320
const HEIGHT = 180

// A grey picture with black bars of the given thickness on each side
const picture = (bars: {
  top?: number
  bottom?: number
  left?: number
  right?: number
}) => {
  const { top = 0, bottom = 0, left = 0, right = 0 } = bars
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4)
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const bar =
        y < top || y >= HEIGHT - bottom || x < left || x >= WIDTH - right
      // Compression leaves a bar slightly off black
      data.fill(bar ? 6 : 128, (y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3)
    }
  }
  return { data, height: HEIGHT, width: WIDTH }
}

// How far past each edge of the frame the picture between the bars reaches once drawn by its fit, in pixels; a
// negative number is a bar still showing
const overhang = (bars: Parameters<typeof picture>[0]) => {
  const { x, y, zoom } = coverFit(picture(bars))
  const { top = 0, bottom = 0, left = 0, right = 0 } = bars
  const place = (at: number, size: number, move: number) =>
    (at + move * size - size / 2) * zoom + size / 2
  return {
    bottom: place(HEIGHT - bottom, HEIGHT, y) - HEIGHT,
    left: -place(left, WIDTH, x),
    right: place(WIDTH - right, WIDTH, x) - WIDTH,
    top: -place(top, HEIGHT, y),
  }
}

const UNCHANGED = { x: 0, y: 0, zoom: 1 }

describe('coverFit', () => {
  it('leaves a picture with no bars alone', () => {
    expect(coverFit(picture({}))).toEqual(UNCHANGED)
  })

  it.each([
    ['a wide film', { bottom: 22, top: 22 }, 1.4],
    ['a 4:3 picture', { left: 40, right: 40 }, 1.4],
    ['a square picture', { left: 70, right: 70 }, 1.9],
    [
      'a wide film framed on all four sides',
      { bottom: 30, left: 16, right: 16, top: 30 },
      1.6,
    ],
    ['uneven bars', { bottom: 18, top: 25 }, 1.4],
    [
      'uneven bars framed on all four sides',
      { bottom: 28, left: 22, right: 18, top: 32 },
      1.6,
    ],
  ])('fills the frame: %s', (_, bars, most) => {
    const past = Object.values(overhang(bars))
    expect(Math.min(...past)).toBeGreaterThan(0)
    expect(coverFit(picture(bars)).zoom).toBeLessThan(most)
  })

  it('reads past stray bright pixels in a bar', () => {
    const bars = picture({ bottom: 22, top: 22 })
    const { width, height } = bars
    for (const pixel of [0, 1, (height - 1) * width]) {
      bars.data.fill(150, pixel * 4, pixel * 4 + 3)
    }
    expect(coverFit(bars)).toEqual(coverFit(picture({ bottom: 22, top: 22 })))
  })

  it('takes a dark edge on one side only for part of the picture', () => {
    expect(coverFit(picture({ top: 40 }))).toEqual(UNCHANGED)
  })

  it('leaves an upright video and an all-black frame alone', () => {
    expect(coverFit(picture({ left: 110, right: 110 }))).toEqual(UNCHANGED)
    expect(coverFit(picture({ bottom: 90, top: 90 }))).toEqual(UNCHANGED)
  })
})

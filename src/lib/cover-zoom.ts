/** How a picture is drawn so that it fills its frame: moved by `x` and `y` (fractions of the frame), then scaled
 *  about the frame's centre by `zoom` */
export interface CoverFit {
  zoom: number
  x: number
  y: number
}

// A black bar's pixels after JPEG compression: every channel stays under this
const DARK = 28
// The share of a bar's line that may be brighter: compression leaves stray pixels in its corners
const STRAY = 0.01
// Past this the bars are not a film's, a 4:3 picture's or a square one's (an upright video, an all-black frame):
// leave it
const MAX_ZOOM = 2
// Pixels taken past each bar's measured edge, where compression blends the bar into the picture
const EDGE = 2
// The cards' shape, at YouTube's own width for the picture they draw
const WIDTH = 480
const HEIGHT = 270

type Pixels = Pick<ImageData, 'data' | 'width' | 'height'>

// Whether a line of pixels is black: `count` pixels from pixel `from`, `step` apart (1 along a row, the
// picture's width down a column)
const darkLine = (
  data: Pixels['data'],
  from: number,
  step: number,
  count: number
) => {
  let bright = 0
  for (let index = 0; index < count; index += 1) {
    const at = (from + index * step) * 4
    if (Math.max(data[at], data[at + 1], data[at + 2]) >= DARK) {
      bright += 1
    }
  }
  return bright <= count * STRAY
}

// Black lines counted in from one edge, up to half the picture
const run = (size: number, dark: (at: number) => boolean, fromEnd: boolean) => {
  let count = 0
  while (count < size / 2 && dark(fromEnd ? size - 1 - count : count)) {
    count += 1
  }
  return count
}

// One axis's picture between its bars, as fractions of the frame: its size and how far its centre is from the
// frame's. The two bars may differ (YouTube's own often do). A bar on one side only is part of the picture
const axisPicture = (size: number, dark: (at: number) => boolean) => {
  const start = run(size, dark, false)
  const end = run(size, dark, true)
  if (start === 0 || end === 0) {
    return { offset: 0, share: 1 }
  }
  return {
    offset: (start - end) / 2 / size,
    share: (size - start - end - 2 * EDGE) / size,
  }
}

/** How a picture must be drawn for its black bars (above and below, at the sides, or both) to fall outside its
 *  frame; unchanged when it has none, or when they are too thick to be bars */
export const coverFit = ({ data, width, height }: Pixels): CoverFit => {
  const down = axisPicture(height, (y) => darkLine(data, y * width, 1, width))
  const across = axisPicture(width, (x) => darkLine(data, x, width, height))
  const share = Math.min(down.share, across.share)
  if (share * MAX_ZOOM < 1) {
    return { x: 0, y: 0, zoom: 1 }
  }
  // `|| 0`: a centred picture moves by 0, not -0
  return { x: -across.offset || 0, y: -down.offset || 0, zoom: 1 / share }
}

/** The fit for the picture at `src`, or null when it can't be loaded or read. It reads the part a card shows (the
 *  16:9 centre), and must be given the very file the card draws: YouTube's sizes of one picture can carry
 *  different bars */
export const measureCover = async (src: string): Promise<CoverFit | null> => {
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = src
  try {
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = WIDTH
    canvas.height = HEIGHT
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (context === null) {
      return null
    }
    const scale = Math.max(
      WIDTH / image.naturalWidth,
      HEIGHT / image.naturalHeight
    )
    const width = image.naturalWidth * scale
    const height = image.naturalHeight * scale
    context.drawImage(
      image,
      (WIDTH - width) / 2,
      (HEIGHT - height) / 2,
      width,
      height
    )
    return coverFit(context.getImageData(0, 0, WIDTH, HEIGHT))
  } catch {
    return null
  }
}

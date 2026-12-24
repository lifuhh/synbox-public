// Noto Sans JP, and Noto Sans SC for the Chinese translations at the lyrics' weight (the Japanese font lacks simplified
// characters, which fell back to a lighter system font). Their stylesheet lists about 220 slices, 61 KB on the wire
// against 1 KB for the Latin fonts in index.html, where it held back the first paint. It comes with the first render
// instead; until then Japanese shows in the device's own font, as it did while a slice was on its way
const SHEET =
  'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@100..900&family=Noto+Sans+SC:wght@400..900&display=swap'

let added: Promise<void> | undefined

const add = async () => {
  // oxlint-disable-next-line promise/avoid-new -- turns the stylesheet's events into a promise
  await new Promise<void>((resolve) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = SHEET
    const done = () => {
      resolve()
    }
    link.addEventListener('load', done)
    // Offline, say: the text stays in the device's font
    link.addEventListener('error', done)
    document.head.append(link)
  })
}

// Resolves once the fonts are known to the page. document.fonts.load finds nothing to load before that, and says so
// by resolving at once
export const cjkFonts = async () => {
  added ??= add()
  await added
}

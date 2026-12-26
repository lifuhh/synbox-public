// Home's song pictures come from YouTube's picture server, and setting up a connection takes three trips to it. The first
// picture is asked for only once the list of songs is in, so the connection opens as the app's scripts start and is
// ready, or nearly, by then. Not in index.html or a header: there it shared a slow line with the first paint, and on a
// song's page it held back the first lyric line and the video (harness/README.md › slow-line.ts measures it)
if (window.location.pathname === '/') {
  const link = document.createElement('link')
  link.rel = 'preconnect'
  link.href = 'https://i.ytimg.com'
  document.head.append(link)
}

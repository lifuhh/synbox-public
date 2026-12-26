import { readFileSync } from 'node:fs'

import { expect, it } from 'vite-plus/test'

import { pageAddress } from './page-address'

const read = (file: string) =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf-8')

const toml = read('netlify.toml')

it('the names in netlify.toml are found in what crawlers send, and not in what people send', () => {
  const names = /^User-Agent = "(?<names>[^"]+)"$/mu.exec(toml)?.groups?.names
  const named = new RegExp(names ?? 'missing', 'u')
  const crawlers = [
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/140.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'WhatsApp/2.22.19.78 I',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'kakaotalk-scrap/1.0; +https://devtalk.kakao.com/t/scrap/33984',
    'Twitterbot/1.0',
    'TelegramBot (like TwitterBot)',
    // As reported for LINE and iMessage; neither owner documents one
    'facebookexternalhit/1.1;line-poker/1.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  ]
  const people = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
    // Opened inside KakaoTalk and LINE
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 25.1.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/15.1.0',
  ]
  expect(crawlers.filter((agent) => !named.test(agent))).toEqual([])
  expect(people.filter((agent) => named.test(agent))).toEqual([])
})

it('every page of the app without an address is noindex in netlify.toml, and no page with one', () => {
  const hidden = [
    ...toml.matchAll(
      /for = "(?<path>[^"]+)"\n\[headers\.values\]\nX-Robots-Tag = "noindex"/gu
    ),
  ].map((match) => match.groups?.path ?? '')
  const routes = [
    ...read('src/app.tsx').matchAll(/path='(?<path>\/[^']*)'/gu),
  ].map((match) => match.groups?.path ?? '')
  // Development only, redirects, and the page netlify.toml says it leaves out
  const left = new Set([
    '/lab/stage',
    '/lyrics',
    '/offline',
    '/offline/:videoId',
    '/v/:videoId/versions',
  ])
  const personal = routes.filter(
    (route) =>
      !left.has(route) &&
      pageAddress(route.replace(':videoId', 'gcgKUcJKxls')) === null
  )
  expect(personal.length).toBeGreaterThan(5)
  expect(hidden.toSorted()).toEqual(
    personal.map((route) => route.replace(/:\w+$/u, '*')).toSorted()
  )
})

// Ship what is in `staging` to production, as one merge to main: one Netlify build for everything finished since
// the last release, from any session. The only way changes reach main (the PR hook blocks every other).
//
//   bun harness/release.ts --dry-run    what would ship; changes nothing
//   bun harness/release.ts --preview    a deploy preview of staging, smoke-tested, for a phone check; merges nothing
//   bun harness/release.ts              check staging's tree, smoke-test a local production build of it (no build
//                                       minutes), PR staging → main, a deploy preview smoke-tested, merge, wait for
//                                       live, smoke-test https://synbox.io: 2 Netlify builds
//   bun harness/release.ts --no-preview the same without the deploy preview, once the local smoke passed: 1 build
//   bun harness/release.ts --no-whats-new  a release that tells listeners nothing (with any of the above)
//
// What's New (docs/whats-new.md): a release that changes what listeners see ships the undated entry at the top of
// src/lib/whats-new/entries.json, stamped with the ship date; without one it stops before anything runs. The fixes
// line goes out once a day: when the day has it, the entry ships without it, or not at all. --dry-run prints the entry.
// --no-whats-new, the owner's choice for a release of small fixes, publishes no entry: an undated entry that is only
// the fixes line is removed, none is asked for, and one that holds news stops the release.
//
// Netlify build minutes are scarce: the local smoke (harness/local-site.ts, Netlify's own runtime on this machine)
// runs first, so a broken staging stops the release with no build spent.
//
// One release at a time on this machine: a lock in the main checkout's .harness/ names the process holding it.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  BUG_FIXES,
  parseEntries,
  reopenEntry,
  shipEntries,
  shipUnannounced,
} from '../src/lib/whats-new/model'
import type { WhatsNewEntry } from '../src/lib/whats-new/model'
import { isRecord, parseJson } from './bench/json'
import { readVerdict, repoAt, storeDir } from './bench/store'
import { stillBuilding } from './in-flight'

const STAGING = 'staging'
const SITE = 'https://synbox.io'
const LIVE_TIMEOUT_MS = 15 * 60_000
const LIVE_POLL_MS = 20_000
const PREVIEW_TIMEOUT_MS = 15 * 60_000
// The commit status Netlify posts for a pull request's deploy preview
const PREVIEW_STATUS = /^netlify\/[^/]+\/deploy-preview$/u
// A ready preview's link: https://deploy-preview-<pr>--<site>.netlify.app
const PREVIEW_URL = /^https:\/\/deploy-preview-\d+--[^/]+\.netlify\.app\/?$/u
// Files a production build never reads; scripts/netlify-ignore.sh skips the build when only these change
const NOT_APP = [
  ':(exclude)docs',
  ':(exclude)harness',
  ':(exclude)scripts',
  ':(exclude)*.md',
  ':(exclude).claude',
]

// Set for the copy that does the release (runCurrent)
const CURRENT = 'SYNBOX_RELEASE_CURRENT'

// Only that copy judges the flags: the one that is started may be older than a flag staging's copy knows
const { values: flags } = parseArgs({
  allowPositionals: process.env[CURRENT] !== '1',
  options: {
    'dry-run': { type: 'boolean' },
    'no-preview': { type: 'boolean' },
    'no-whats-new': { type: 'boolean' },
    preview: { type: 'boolean' },
  },
  strict: process.env[CURRENT] === '1',
})

const run = (
  cmd: string,
  args: string[],
  cwd: string,
  inherit = false
): string => {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf-8',
    stdio: inherit ? 'inherit' : 'pipe',
  })
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed: ${(result.stderr ?? '').trim().slice(0, 400)}`
    )
  }
  return (result.stdout ?? '').trim()
}

const say = (message: string) => {
  console.log(message)
}

const here = repoAt(process.cwd())
const top = here.main
const git = (...args: string[]) => run('git', ['-C', top, ...args], top)
const gh = (...args: string[]) => run('gh', args, top)

const isLock = (v: unknown): v is { pid: number; at: string } =>
  isRecord(v) && typeof v.pid === 'number' && typeof v.at === 'string'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const lockFile = path.join(storeDir(here, 'release'), 'lock.json')
const takeLock = () => {
  if (existsSync(lockFile)) {
    const lock = parseJson(readFileSync(lockFile, 'utf-8'), isLock, lockFile)
    if (alive(lock.pid)) {
      throw new Error(
        `a release is already running (pid ${lock.pid}, since ${lock.at}); wait for it`
      )
    }
  }
  writeFileSync(
    lockFile,
    JSON.stringify({ at: new Date().toISOString(), pid: process.pid })
  )
}

// The PRs merged into staging since the last release, newest first, from staging's merge commits
const contents = (): { number: string; title: string }[] =>
  git(
    'log',
    '--merges',
    '--first-parent',
    '--format=%s',
    `origin/main..origin/${STAGING}`
  )
    .split('\n')
    .flatMap((subject) => {
      const number = /Merge pull request #(?<n>\d+)/u.exec(subject)?.groups?.n
      return number === undefined
        ? []
        : [
            {
              number,
              title: gh(
                'pr',
                'view',
                number,
                '--json',
                'title',
                '-q',
                '.title'
              ),
            },
          ]
    })

// A worktree on staging's tip, beside the main checkout, reused between releases
const stagingWorktree = (): string => {
  const dir = path.join(path.dirname(top), `${path.basename(top)}-release`)
  if (existsSync(dir)) {
    run(
      'git',
      ['-C', dir, 'checkout', '--quiet', '--detach', `origin/${STAGING}`],
      dir
    )
  } else {
    git('worktree', 'add', '--quiet', '--detach', dir, `origin/${STAGING}`)
  }
  run('bun', ['install', '--frozen-lockfile'], dir)
  // The Worker's packages too, as `wt.ts start` does: lint reads worker/tsconfig.json, whose types come from them
  run('bun', ['install', '--frozen-lockfile'], path.join(dir, 'worker'))
  return dir
}

// From staging's own gate.json: the main checkout's working tree may be on any branch
const gatePaths = (dir: string): string[] => {
  const config: unknown = JSON.parse(
    readFileSync(path.join(dir, 'harness', 'gate.json'), 'utf-8')
  )
  return isRecord(config) && Array.isArray(config.paths)
    ? config.paths.filter((p) => typeof p === 'string')
    : []
}

/**
 * Runs the full `check` on staging's tree, every release: the combined tree is what ships, and each PR's own
 * verdict judged a different tree, with only the audits its own diff reached. `--full` runs every audit, and a
 * verdict that isn't full (a scoped or reused one stamped on the same tree) doesn't count. Skipped only when
 * nothing it checks differs from main.
 */
const checkStaging = (dir: string) => {
  const changed = git('diff', '--name-only', 'origin/main', `origin/${STAGING}`)
    .split('\n')
    .filter(Boolean)
  const paths = gatePaths(dir)
  if (
    !changed.some((file) => paths.some((p) => file === p || file.startsWith(p)))
  ) {
    say('check: staging changes nothing it checks')
    return
  }
  const repo = repoAt(dir)
  if (flags['dry-run'] === true) {
    say(`check: a release runs it on staging's tree ${repo.tree.slice(0, 8)}`)
    return
  }
  say('check: running on staging, every audit (--full)')
  const result = spawnSync('bun', ['harness/bench/cli.ts', 'check', '--full'], {
    cwd: dir,
    stdio: 'inherit',
  })
  const verdict = readVerdict(repo)
  if (result.status !== 0 || verdict === null || verdict.status !== 'pass') {
    throw new Error(
      `check: ${verdict?.summary ?? 'no verdict'}. Fix it in a PR into staging, then release again`
    )
  }
  if (verdict.scope?.mode !== 'full' || verdict.reused !== undefined) {
    throw new Error(
      `check: staging's verdict is not a full run (${verdict.summary}); run \`bun harness/bench/cli.ts check --full\` in ${dir}`
    )
  }
  say(`check: pass in ${Math.round(verdict.wallMs / 1000)}s, every audit`)
}

// A page's text, or '' when the request fails: mid-deploy, Netlify can drop a connection, which is a reason to
// look again, not to give up
const fetchText = (url: string): string => {
  const result = spawnSync('curl', ['-s', '--max-time', '20', url], {
    encoding: 'utf-8',
  })
  return result.status === 0 ? result.stdout : ''
}

const isStatus = (
  v: unknown
): v is {
  context: string
  state: string
  target_url: string | null
  description?: string | null
} => isRecord(v) && typeof v.context === 'string' && typeof v.state === 'string'

/** The deploy preview Netlify builds for `sha`, once ready; stops the release when its build fails */
const waitForPreview = (sha: string): string => {
  const deadline = Date.now() + PREVIEW_TIMEOUT_MS
  while (Date.now() < deadline) {
    const statuses: unknown = JSON.parse(
      gh('api', `repos/{owner}/{repo}/commits/${sha}/statuses`)
    )
    // Newest first: the build's latest word
    const latest: unknown = Array.isArray(statuses)
      ? statuses.find(
          (s: unknown) => isStatus(s) && PREVIEW_STATUS.test(s.context)
        )
      : undefined
    if (isStatus(latest) && latest.state === 'success') {
      // A canceled build also posts success, with the Netlify dashboard as its link: it happens when a PR merges
      // into staging during the release, so the [preview] commit is no longer the head Netlify builds
      if (latest.target_url !== null && PREVIEW_URL.test(latest.target_url)) {
        return latest.target_url
      }
      throw new Error(
        `Netlify posted "${String(latest.description)}" for the deploy preview, not a preview site: staging probably moved during the release (a PR merged into it). Nothing was merged; release again`
      )
    }
    if (
      isStatus(latest) &&
      (latest.state === 'failure' || latest.state === 'error')
    ) {
      throw new Error(
        `the deploy preview of staging failed to build (${latest.target_url ?? 'no log link'}). Reproduce it locally with \`bunx netlify-cli build --offline --context deploy-preview\` in a copy of staging, fix it in a PR into staging, then release again`
      )
    }
    spawnSync('sleep', [String(LIVE_POLL_MS / 1000)])
  }
  throw new Error(
    `no deploy preview after ${PREVIEW_TIMEOUT_MS / 60_000} minutes; check the Netlify deploy log`
  )
}

/** `harness/smoke.ts` from staging's tree (the evaluator that ships), against a deployed copy */
const smoke = (dir: string, url: string): boolean => {
  say(`smoke: ${url}`)
  return (
    spawnSync('bun', ['harness/smoke.ts', url], { cwd: dir, stdio: 'inherit' })
      .status === 0
  )
}

/** `harness/smoke.ts --local` from staging's tree: a production build served by Netlify's runtime here, no build minutes */
const smokeLocal = (dir: string): boolean => {
  say(
    "smoke: a local production build of staging (Netlify's runtime on this machine; no Netlify build)"
  )
  return (
    spawnSync('bun', ['harness/smoke.ts', '--local'], {
      cwd: dir,
      stdio: 'inherit',
    }).status === 0
  )
}

/** Builds a deploy preview of staging's tip (a [preview] commit) and smoke-tests it; false when the smoke fails */
const smokePreview = (dir: string, number: string): boolean => {
  run(
    'git',
    [
      '-C',
      dir,
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Build a preview [preview]',
    ],
    dir
  )
  run('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${STAGING}`], dir)
  const sha = run('git', ['-C', dir, 'rev-parse', 'HEAD'], dir)
  say(`preview: building #${number} at ${sha.slice(0, 8)} (a few minutes)`)
  const url = waitForPreview(sha)
  say(`preview: ${url}`)
  return smoke(dir, url)
}

const waitForLive = (sha: string) => {
  const appChanged = run(
    'git',
    ['-C', top, 'diff', '--name-only', `${sha}^1`, sha, '--', '.', ...NOT_APP],
    top
  )
  if (appChanged === '') {
    say('live: nothing the site builds from changed; Netlify skips this build')
    return
  }
  const deadline = Date.now() + LIVE_TIMEOUT_MS
  while (Date.now() < deadline) {
    const page = fetchText(`${SITE}/`)
    const script = /\/assets\/index-[^"]*\.js/u.exec(page)?.[0]
    if (script !== undefined && fetchText(`${SITE}${script}`).includes(sha)) {
      say(`live: ${SITE} serves ${sha.slice(0, 8)}`)
      return
    }
    spawnSync('sleep', [String(LIVE_POLL_MS / 1000)])
  }
  throw new Error(
    `not live after ${LIVE_TIMEOUT_MS / 60_000} minutes; check the Netlify deploy log`
  )
}

/**
 * The public copy follows every release: rebuilt from staging and pushed when its own checks pass
 * (harness/public/export.ts). Until 2026-11-17 this was a step to remember, and the copy sat 19 days behind.
 * A failing check stops the push, never the release, which is already live
 */
// The export's exit code for a copy that passed its checks and could not be pushed (export.ts › PUSH_FAILED)
const PUBLIC_PUSH_FAILED = 2
const publicCopy = (dir: string) => {
  say('public copy: rebuilding from staging and checking it')
  const { status } = spawnSync('bun', ['harness/public/export.ts', '--push'], {
    cwd: dir,
    stdio: 'inherit',
  })
  if (status === 0) {
    say('public copy: updated')
  } else if (status === PUBLIC_PUSH_FAILED) {
    say(
      'public copy: NOT updated. Its checks passed and the push was refused (the reason is above). Once that is cleared, run: bun harness/public/export.ts --push'
    )
  } else {
    say(
      'public copy: NOT updated (the findings are above). Clear each with a rule in harness/public/ or at its source, in a PR into staging, then run: bun harness/public/export.ts --push'
    )
  }
}

/** The local smoke, before anything is built on Netlify; says how many builds the rest will spend */
const smokeBeforeBuilding = (dir: string) => {
  if (flags.preview === true && flags['no-preview'] === true) {
    throw new Error(
      '--preview and --no-preview ask for opposite things; pick one'
    )
  }
  if (!smokeLocal(dir)) {
    throw new Error(
      'smoke FAIL on a local production build of staging: no PR opened, no Netlify build spent. Fix it in a PR into staging, then release again'
    )
  }
  if (flags.preview === true) {
    say('builds: 1 (the deploy preview); nothing is merged')
  } else if (flags['no-preview'] === true) {
    say(
      'builds: 1 (main only: --no-preview; the local smoke stands in for the preview)'
    )
  } else {
    say('builds: 2 (the deploy preview, then main)')
  }
}

// What's New (docs/whats-new.md): staging's entries, and what a listener can see change
const ENTRIES = 'src/lib/whats-new/entries.json'
const SEEN_BY_LISTENERS = ['src/', 'public/', 'index.html']

// The ship date, on this machine's calendar: the day the owner releases
const today = () => new Intl.DateTimeFormat('en-CA').format(new Date())

// Staging's entries rewritten as this release ships them, committed and pushed to staging, so the check, the build
// and the site all carry them
const pushEntries = (
  dir: string,
  entries: WhatsNewEntry[],
  message: string
) => {
  // The keys in the file's own order: parsing sorts them
  writeFileSync(
    path.join(dir, ENTRIES),
    JSON.stringify(entries, ['id', 'date', 'title', 'items'])
  )
  run('bunx', ['vp', 'fmt', ENTRIES], dir)
  run('git', ['-C', dir, 'add', ENTRIES], dir)
  run('git', ['-C', dir, 'commit', '--quiet', '-m', message], dir)
  run('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${STAGING}`], dir)
  git('fetch', '--quiet', 'origin')
}

// --no-whats-new: this release publishes no entry. An undated entry that is only the fixes line is removed from
// staging (not on --dry-run); one that holds news stops the release, so the flag never throws news away
const shipNoEntry = (dir: string, entries: WhatsNewEntry[]) => {
  const [next] = entries
  const unannounced = shipUnannounced(entries)
  if (unannounced === null) {
    throw new Error(
      [
        `whats-new: --no-whats-new, but "${next?.title}" (${next?.id}) holds news of its own:`,
        ...(next?.items ?? []).map((item) => `  - ${item}`),
        'Release without --no-whats-new to publish it, or remove those lines in a PR into staging.',
      ].join('\n')
    )
  }
  if (unannounced.length === entries.length) {
    say('whats-new: --no-whats-new: no entry is published')
    return
  }
  say(
    `whats-new: --no-whats-new: "${next?.title}" (${next?.id}) is not published`
  )
  if (flags['dry-run'] === true) {
    say('whats-new: a release removes it')
    return
  }
  pushEntries(dir, unannounced, "What's New: no entry for this release")
  say('whats-new: removed it and pushed to staging')
}

/**
 * The What's New entry this release ships: the undated one at the top of staging's entries. A release that changes
 * what listeners see and has none is refused, with the entry to add. Without --dry-run the entry's date is stamped
 * with today's and pushed to staging, so the check, the build and the site all carry it. Null when nothing a listener
 * sees changed, or the entry only repeats the day's fixes line (shipEntries).
 */
const whatsNew = (dir: string): WhatsNewEntry | null => {
  const seen = git('diff', '--name-only', 'origin/main', `origin/${STAGING}`)
    .split('\n')
    .filter((file) => file !== '' && file !== ENTRIES)
    .some((file) =>
      SEEN_BY_LISTENERS.some((p) => file === p || file.startsWith(p))
    )
  if (!seen) {
    say('whats-new: nothing a listener sees changed; no entry needed')
    return null
  }
  const raw = readFileSync(path.join(dir, ENTRIES), 'utf-8')
  const live = parseEntries(
    JSON.parse(git('show', `origin/main:${ENTRIES}`))
  ).map(({ id }) => id)
  const date = today()
  const entries = reopenEntry(
    parseEntries(JSON.parse(raw)),
    live,
    flags['no-whats-new'] === true ? null : date
  )
  const [next] = entries
  if (flags['no-whats-new'] === true) {
    shipNoEntry(dir, entries)
    return null
  }
  // Dated today by hand already: it ships as it is
  if (next?.date === date) {
    say(`whats-new: ships "${next.title}" (${next.id}), dated ${date}`)
    return next
  }
  if (next?.date !== null) {
    throw new Error(
      [
        `whats-new: staging changes what listeners see, but ${ENTRIES} has no undated entry at the top.`,
        'Add one by docs/whats-new.md in a PR into staging, then release again. For fixes only:',
        `  { "id": "fixes-${today()}", "date": null, "title": "Fixes", "items": ["${BUG_FIXES}"] }`,
      ].join('\n')
    )
  }
  const shipped = shipEntries(entries, date)
  const published = shipped.find(({ id }) => id === next.id) ?? null
  if (published === null) {
    say(
      `whats-new: ${date} already has "${BUG_FIXES}"; "${next.title}" (${next.id}) is not published`
    )
  } else {
    say(`whats-new: ships "${published.title}" (${published.id})`)
    for (const item of published.items) {
      say(`  - ${item}`)
    }
    if (published.items.length < next.items.length) {
      say(`  ("${BUG_FIXES}" left out: ${date} already has it)`)
    }
  }
  if (flags['dry-run'] === true) {
    say(
      published === null
        ? 'whats-new: a release removes it'
        : `whats-new: a release stamps it ${date}`
    )
    return published
  }
  pushEntries(
    dir,
    shipped,
    published === null
      ? `What's New: no second fixes notice on ${date}`
      : `What's New: ship date ${date}`
  )
  say(
    published === null
      ? 'whats-new: removed it and pushed to staging'
      : `whats-new: stamped ${date} and pushed to staging`
  )
  return published
}

const release = () => {
  git('fetch', '--quiet', 'origin')
  const ahead = git('rev-list', '--count', `origin/main..origin/${STAGING}`)
  if (ahead === '0') {
    say('Nothing in staging to ship.')
    return
  }
  const shipping = contents()
  say(`staging is ${ahead} commit(s) ahead of main:`)
  for (const pr of shipping) {
    say(`  #${pr.number} ${pr.title}`)
  }
  const dir = stagingWorktree()
  // A deploy preview ships nothing, so nothing is stamped for one
  if (flags.preview !== true) {
    whatsNew(dir)
  }
  checkStaging(dir)
  if (flags['dry-run'] === true) {
    const building = stillBuilding(dir)
    if (building.length > 0) {
      say(
        'still being built, not in this release (say so in the ship question):'
      )
      for (const line of building) {
        say(`  ${line}`)
      }
    }
    say(
      'smoke: a release smoke-tests a local production build of staging first (no build minutes), then a deploy preview (1 Netlify build; skipped with --no-preview), then the live site after the merge (1 build)'
    )
    return
  }
  smokeBeforeBuilding(dir)
  const open = gh(
    'pr',
    'list',
    '--head',
    STAGING,
    '--base',
    'main',
    '--state',
    'open',
    '--json',
    'number',
    '-q',
    '.[0].number'
  )
  const body = [
    'Ships everything merged into staging since the last release:',
    '',
    ...shipping.map((pr) => `- #${pr.number} ${pr.title}`),
  ].join('\n')
  const number =
    open === ''
      ? (/\/pull\/(?<n>\d+)/u.exec(
          gh(
            'pr',
            'create',
            '--base',
            'main',
            '--head',
            STAGING,
            '--title',
            `Release ${new Date().toISOString().slice(0, 10)}`,
            '--body',
            body
          )
        )?.groups?.n ?? '')
      : open
  const smoked = flags['no-preview'] === true || smokePreview(dir, number)
  if (flags.preview === true) {
    say(
      smoked
        ? 'preview: smoke PASS; run without --preview to ship'
        : 'preview: smoke FAIL (above); fix it in a PR into staging before shipping'
    )
    if (!smoked) {
      process.exitCode = 1
    }
    return
  }
  if (!smoked) {
    throw new Error(
      `smoke FAIL on the deploy preview of #${number}: nothing was merged. Fix it in a PR into staging, then release again`
    )
  }
  // Only the commit judged above: a PR merged into staging meanwhile would go live unchecked
  const judged = run('git', ['-C', dir, 'rev-parse', 'HEAD'], dir)
  if (
    git('ls-remote', 'origin', `refs/heads/${STAGING}`).split(/\s/u)[0] !==
    judged
  ) {
    throw new Error(
      `staging moved past ${judged.slice(0, 8)} while this release checked it: nothing was merged. Release again`
    )
  }
  gh('pr', 'merge', number, '--merge', '--match-head-commit', judged)
  git('fetch', '--quiet', 'origin')
  const sha = git('rev-parse', 'origin/main')
  say(`merged #${number} into main (${sha.slice(0, 8)})`)
  waitForLive(sha)
  run('git', ['-C', dir, 'checkout', '--quiet', '--detach', sha], dir)
  if (!smoke(dir, SITE)) {
    process.exitCode = 1
    say(
      [
        '',
        '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
        `!!  smoke FAIL on ${SITE}: the release is LIVE and something is broken`,
        '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
        'The failing lines are above, the report beside them. To roll back now:',
        '  1. Netlify › synbox › Deploys: open the previous production deploy, press "Publish deploy" (instant, no build).',
        `  2. Then fix forward: a PR into staging (git revert -m 1 ${sha.slice(0, 8)} reverts the whole release), and release again.`,
        'A failure the preview did not show is usually live data or a backend difference: compare the two reports.',
      ].join('\n')
    )
  }
  publicCopy(dir)
}

// A release always runs the release script staging has now, never the copy it was started from. The main checkout
// is not kept current (work happens in worktrees), and on 2026-11-16 a release started from one 130 commits behind
// ran a copy from before the What's New step: the entry shipped undated and nothing said so. So the copy that is
// started only takes the lock, brings the release worktree to staging's tip and runs that tree's release.ts with
// the same arguments; that one, marked by CURRENT, does the release
const runCurrent = () => {
  git('fetch', '--quiet', 'origin')
  const dir = stagingWorktree()
  const sha = run('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], dir)
  say(`release: running staging's own harness/release.ts (${sha})`)
  const result = spawnSync(
    'bun',
    [path.join(dir, 'harness', 'release.ts'), ...process.argv.slice(2)],
    { cwd: dir, env: { ...process.env, [CURRENT]: '1' }, stdio: 'inherit' }
  )
  process.exitCode = result.status ?? 1
}

try {
  if (process.env[CURRENT] === '1') {
    // Started by runCurrent, which holds the lock
    release()
  } else {
    takeLock()
    runCurrent()
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  rmSync(lockFile, { force: true })
}

// An audit's pass on one tree stands for another when nothing the audit depends on differs between them, so a rebase,
// a one-line fix or a rerun after one failure runs only the audits it reaches. Every audit a stamped `check` runs is
// recorded here with its tree; `keptPasses` answers which of a selection still stand.
//
// What differs is worked out by the scope rule (scope.ts), with the diff taken from the tree the audit ran on: pages,
// shell, stylesheets, probes and what they import, suite.ts, budgets, packages, index.html, public/, the build's
// config, and everything for a file it can't place. Three things a diff can't show are compared as well: the built
// stylesheet (a utility class one page adds is generated into the stylesheet of all), the recorded answers the pages
// are fed, and this machine (Chrome, the OS, Bun, the env files' dates). YouTube's player is live, and in no key, so a
// pass also stands for KEEP_HOURS at most.
//
// Only passes are kept, and only first tries: one that came after a run with no sample is not. The newest result
// decides, so an audit that failed since on a tree it can't tell from this one runs again. `--full` keeps nothing.

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isRecord } from './json'
import type { Graph, Selection } from './scope'
import { changedSince, graphAt, selectBenches } from './scope'
import { storeDir } from './store'
import type { Repo } from './store'
import type { Benchmark, KeptPass, Status } from './types'

const KEEP_HOURS = 24

/** One audit's result on one committed tree */
export interface Result extends KeptPass {
  audit: string
  status: Status
  /** The run with no sample before it, if any: a pass on a second try is no pass to keep */
  retried: boolean
  /** What a failure said, in a line */
  detail: string
  /** The built stylesheet and this machine */
  setup: string
  /** The recorded answers it was fed (`recordings/<id>.json`) */
  recordings: string
}

const isResult = (v: unknown): v is Result =>
  isRecord(v) &&
  typeof v.audit === 'string' &&
  typeof v.tree === 'string' &&
  typeof v.sha === 'string' &&
  typeof v.branch === 'string' &&
  typeof v.at === 'string' &&
  typeof v.setup === 'string' &&
  typeof v.recordings === 'string' &&
  (v.status === 'pass' || v.status === 'fail')

const hash = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex').slice(0, 16)

const passDir = (repo: Repo) => storeDir(repo, 'bench', 'passes')

// ---------------------------------------------------------------------------------------------------------------
// What a diff can't show

/** The built stylesheets, Chrome, the OS, Bun, and when the env files the build reads last changed (never read) */
export const setupOf = (
  repo: Repo,
  distDir: string,
  chrome: string
): string => {
  const assets = path.join(distDir, 'assets')
  const css = readdirSync(assets)
    .filter((f) => f.endsWith('.css'))
    .toSorted()
    .map((f) => readFileSync(path.join(assets, f), 'utf-8'))
  const env = readdirSync(repo.main)
    .filter((f) => f.startsWith('.env'))
    .toSorted()
    .map((f) => `${f} ${statSync(path.join(repo.main, f)).mtimeMs}`)
  return [
    `css ${hash(css.join('\n'))}`,
    `chrome ${chrome}`,
    `os ${os.release()}`,
    `bun ${Bun.version}`,
    `env ${hash(env.join('\n'))}`,
  ].join(', ')
}

type Recordings = Record<string, string>

const RECORDED = ['fixtures', 'fixtures/fonts', 'fixtures/youtube']

/** Every recorded answer by name, with a hash of what it says */
const readRecordings = (repo: Repo): Recordings => {
  const root = storeDir(repo, 'bench')
  return Object.fromEntries(
    RECORDED.filter((d) => existsSync(path.join(root, d))).flatMap((d) =>
      readdirSync(path.join(root, d), { withFileTypes: true })
        .filter((f) => f.isFile() && !f.name.endsWith('.tmp'))
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map((f) => [
          `${d}/${f.name}`,
          hash(readFileSync(path.join(root, d, f.name))),
        ])
    )
  )
}

/** Every answer recorded then says the same now. One recorded since is no difference: nothing had asked for it */
export const sameAnswers = (then: Recordings, now: Recordings): boolean =>
  Object.entries(then).every(([name, says]) => now[name] === says)

const recordingsFile = (repo: Repo, id: string) =>
  path.join(storeDir(repo, 'bench', 'passes', 'recordings'), `${id}.json`)

const isRecordings = (v: unknown): v is Recordings =>
  isRecord(v) && Object.values(v).every((x) => typeof x === 'string')

const loadRecordings = (repo: Repo, id: string): Recordings | null => {
  try {
    const value: unknown = JSON.parse(
      readFileSync(recordingsFile(repo, id), 'utf-8')
    )
    return isRecordings(value) ? value : null
  } catch {
    return null
  }
}

/**
 * The recordings as they are now, read again only once a folder changed (an answer is added or replaced by a new
 * file, which touches it). Returns their id, stored so that a later check can compare them name by name
 */
export const recordingsReader = (repo: Repo): (() => string) => {
  const root = storeDir(repo, 'bench')
  let stamp = ''
  let id = ''
  return () => {
    const now = RECORDED.map((d) => {
      const dir = path.join(root, d)
      return existsSync(dir) ? statSync(dir).mtimeMs : 0
    }).join(' ')
    if (now !== stamp) {
      stamp = now
      const text = JSON.stringify(readRecordings(repo))
      id = hash(text)
      const file = recordingsFile(repo, id)
      if (!existsSync(file)) {
        writeFileSync(`${file}.${process.pid}.tmp`, text)
        renameSync(`${file}.${process.pid}.tmp`, file)
      }
    }
    return id
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The results

/** Appends one result to its tree's file. One short line a write, so checks of the same tree don't mix theirs */
export const recordResult = (repo: Repo, result: Result): void => {
  appendFileSync(
    path.join(passDir(repo), `${result.tree}.jsonl`),
    `${JSON.stringify(result)}\n`
  )
}

const readResults = (repo: Repo, now: number): Result[] => {
  const oldest = now - KEEP_HOURS * 3_600_000
  return readdirSync(passDir(repo))
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => path.join(passDir(repo), f))
    .filter((f) => statSync(f).mtimeMs >= oldest)
    .flatMap((f) =>
      readFileSync(f, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line): Result[] => {
          try {
            const value: unknown = JSON.parse(line)
            return isResult(value) && Date.parse(value.at) >= oldest
              ? [value]
              : []
          } catch {
            return []
          }
        })
    )
}

/**
 * For each audit, the newest result that stands for this tree. `stands` says whether an audit's result on another
 * tree does; it is asked about the newest first, so an audit is settled by the first yes
 */
export const newestStanding = (
  audits: string[],
  results: Result[],
  stands: (r: Result) => boolean
): Map<string, Result> => {
  const wanted = new Set(audits)
  const out = new Map<string, Result>()
  for (const r of results.toSorted((a, b) => b.at.localeCompare(a.at))) {
    if (wanted.has(r.audit) && !out.has(r.audit) && stands(r)) {
      out.set(r.audit, r)
    }
  }
  return out
}

export interface Standing {
  /** Passes this check keeps instead of running the audit again */
  kept: Map<string, Result>
  /** Audits that run, whose newest result here is a failure */
  failedBefore: Map<string, Result>
}

/** Which audits of a scoped selection already have a result that stands for the working tree */
export const standingResults = (
  repo: Repo,
  opts: {
    selected: Benchmark[]
    audited: string[]
    setup: string
    recordings: string
    graph?: Graph
  }
): Standing => {
  const current = loadRecordings(repo, opts.recordings) ?? {}
  const answers = new Map<string, boolean>()
  const answersStand = (id: string): boolean => {
    const known = answers.get(id)
    if (known !== undefined) {
      return known
    }
    const then = loadRecordings(repo, id)
    const same = then !== null && sameAnswers(then, current)
    answers.set(id, same)
    return same
  }
  const graph = opts.graph ?? graphAt(repo.top)
  const reach = new Map<string, Selection['run'] | null>()
  /** The audits the diff from `tree` to the working tree reaches; null when git no longer has that tree */
  const reachedFrom = (tree: string): Selection['run'] | null => {
    const known = reach.get(tree)
    if (known !== undefined) {
      return known
    }
    let run: Selection['run'] | null
    try {
      ;({ run } = selectBenches(repo, opts.selected, {
        audited: opts.audited,
        changed: changedSince(repo, tree),
        full: false,
        graph,
      }))
    } catch {
      run = null
    }
    reach.set(tree, run)
    return run
  }
  const newest = newestStanding(
    opts.selected.filter((b) => b.scope !== 'always').map((b) => b.id),
    readResults(repo, Date.now()).filter((r) => r.setup === opts.setup),
    (r) => {
      const run = answersStand(r.recordings) ? reachedFrom(r.tree) : null
      return run !== null && !run.has(r.audit)
    }
  )
  const results = [...newest]
  return {
    failedBefore: new Map(results.filter(([, r]) => r.status === 'fail')),
    kept: new Map(results.filter(([, r]) => r.status === 'pass' && !r.retried)),
  }
}

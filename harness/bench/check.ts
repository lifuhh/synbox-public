// `check`: the exact checks a change must pass before it goes into staging, and staging before it ships. Nothing
// here is compared with a baseline: typecheck, lint, tests and format, bytes shipped against harness/budgets.json,
// and browser audits of the app's routes (harness/routes.json says which are skipped) on desktop and phone screens
// against the same budgets. A PR's check runs the browser audits its diff can affect (scope.ts); `--full`, which
// the release uses, runs them all. An audit whose pass on another tree still stands is kept, not run (passes.ts;
// never with `--full`). A static check that fails ends the run; the audits go on after a failure, up to FAULTS of
// them, so one run names every fault. It prints each step's seconds, and stamps a verdict for the committed tree only
// when every selected step ran or was kept. A docs-only commit after a passing verdict reuses it.

import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { buildWorkingTree } from './build'
import {
  browserVersions,
  closeBrowsers,
  replayFonts,
  replayYouTubeApi,
} from './engines/browser'
import { evaluatorTouched } from './gate'
import { isRecord, parseJson } from './json'
import { holdMachine, holdSlot } from './lock'
import {
  recordingsReader,
  recordResult,
  setupOf,
  standingResults,
} from './passes'
import type { Result, Standing } from './passes'
import { appRoutes, routeConfig, routeProblems } from './probes/layout'
import { pruneBenchStore } from './retention'
import { reusableVerdict } from './reuse'
import { selectBenches } from './scope'
import type { Selection } from './scope'
import { serveBuild } from './server'
import { storeDir, writeVerdict } from './store'
import type { Repo } from './store'
import { SUITE } from './suite'
import { failingTests } from './test-report'
import { isExact } from './types'
import type { Benchmark, Sample, Status, Verdict } from './types'

/** Where a branch's own changes start: what it adds to staging */
const STAGING = 'origin/staging'
const STATIC = ['typecheck', 'lint', 'test', 'fmt:check']

/**
 * Failing audits after which none is started. Until then the rest still run: their passes are kept for the next run,
 * so going on costs nothing the fix's own run wouldn't spend, and a second fault shows now instead of a run later
 * (from 2026-12-20 to 27, one branch met five different faults in five runs of 10 to 50 minutes). Five failures mean
 * the page or the shell is broken, and every audit left would say so, some after waiting out 90 s
 */
const FAULTS = 5

type Budgets = Record<string, Record<string, number>>

const isBudgets = (v: unknown): v is Budgets =>
  isRecord(v) &&
  Object.entries(v).every(
    ([k, b]) =>
      k.startsWith('$') ||
      (isRecord(b) && Object.values(b).every((n) => typeof n === 'number'))
  )

const readBudgets = (repo: Repo): Budgets =>
  parseJson(
    readFileSync(path.join(repo.top, 'harness', 'budgets.json'), 'utf-8'),
    isBudgets,
    'harness/budgets.json'
  )

const gitOut = (top: string, ...args: string[]): string =>
  execFileSync('git', ['-C', top, ...args], { encoding: 'utf-8' }).trim()

/**
 * The files `head` changes against `base`, as the evaluator guard sees them: package.json counts as
 * `package.json#scripts` when its scripts changed (they define what `check` runs), and as nothing otherwise
 * (dependencies show in bun.lock)
 */
const changedForGuard = (top: string, base: string, head: string): string[] => {
  const scripts = (ref: string): string => {
    try {
      const value: unknown = JSON.parse(
        gitOut(top, 'show', `${ref}:package.json`)
      )
      return JSON.stringify(isRecord(value) ? value.scripts : null)
    } catch {
      return ''
    }
  }
  return gitOut(top, 'diff', '--name-only', base, head)
    .split('\n')
    .filter(Boolean)
    .flatMap((f) => {
      if (f !== 'package.json') {
        return [f]
      }
      return scripts(base) === scripts(head) ? [] : ['package.json#scripts']
    })
}

const existedIn = (top: string, ref: string, file: string): boolean => {
  try {
    execFileSync('git', ['-C', top, 'cat-file', '-e', `${ref}:${file}`], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

interface GuardRange {
  label: string
  base: string
  head: string
}

/**
 * What the evaluator guard judges: a branch's own diff against its merge base with staging. On staging itself (the
 * release's check) that diff is empty, so it judges each change merged since main, one at a time: a merged PR
 * (`<merge>^1...<merge>^2`) or a commit pushed straight to staging. Their combined diff would mix an evaluator PR
 * with an app PR that are each fine on their own
 */
const guardRanges = (repo: Repo): GuardRange[] => {
  const { top } = repo
  const base = gitOut(top, 'merge-base', 'HEAD', STAGING)
  if (base !== repo.sha) {
    return [{ base, head: 'HEAD', label: 'this branch' }]
  }
  return gitOut(top, 'rev-list', '--first-parent', 'origin/main..HEAD')
    .split('\n')
    .filter(Boolean)
    .flatMap((c) => {
      const parents = gitOut(top, 'rev-list', '--parents', '-n', '1', c)
        .split(' ')
        .slice(1)
      const label = gitOut(top, 'log', '-1', '--format=%s', c)
      if (parents.length === 2) {
        return [
          {
            base: gitOut(top, 'merge-base', `${c}^1`, `${c}^2`),
            head: `${c}^2`,
            label,
          },
        ]
      }
      return parents.length === 1 ? [{ base: `${c}^1`, head: c, label }] : []
    })
}

/** Each judged change that edits the evaluator and the app together, with what it touched */
const guardProblems = (repo: Repo): string[] =>
  guardRanges(repo).flatMap((r) => {
    const touched = evaluatorTouched(
      changedForGuard(repo.top, r.base, r.head),
      (f) => existedIn(repo.top, r.base, f.replace(/#.*$/u, ''))
    )
    return touched === null ? [] : [`${r.label}: ${touched}`]
  })

/** Every gated metric over its budget; a metric with no budget has a budget of 0 */
export const overBudget = (
  bench: Benchmark,
  sample: Sample,
  budgets: Budgets
): string[] =>
  bench.metrics
    .filter((m) => m.gate)
    .flatMap((m) => {
      const value = sample.values[m.key]
      const budget = budgets[bench.id]?.[m.key] ?? 0
      if (value === undefined) {
        return [`${m.key} missing`]
      }
      const shown = m.unit === 'kb' ? value.toFixed(1) : String(value)
      return value > budget ? [`${m.key} ${shown} > budget ${budget}`] : []
    })

interface Step {
  name: string
  ms: number
  status: Status
  detail: string
}

const sh = async (
  cwd: string,
  cmd: string,
  args: string[]
): Promise<{ ok: boolean; out: string }> =>
  // oxlint-disable-next-line promise/avoid-new -- wraps a child process's exit
  await new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString()
    })
    child.stderr.on('data', (d: Buffer) => {
      out += d.toString()
    })
    child.on('close', (code) => {
      resolve({ ok: code === 0, out })
    })
  })

const tail = (text: string, lines = 15) =>
  text.trim().split('\n').slice(-lines).join('\n')

/** A static check that failed: each failing test by name, or the end of what it printed, and where all of it is */
const staticFailure = (script: string, out: string, log: string): string => {
  const named = script === 'test' ? failingTests(out) : []
  return [
    ...(named.length > 0 ? [`${named.length} failed`, ...named] : [tail(out)]),
    `full output: ${log}`,
  ].join('\n')
}

export interface CheckResult {
  status: Status
  steps: Step[]
  wallMs: number
  verdict: string | null
  /** Set when the verdict was stamped without a run: what it was reused from */
  reused: string | null
}

/** Every audit route: what the scope maps a change to (routes.json › skip gets no audit) */
const auditedRoutes = (): string[] => {
  const { skip } = routeConfig()
  return appRoutes().filter((r) => !(r in skip))
}

/** The selection, grouped by reason, so a reviewer sees what ran and why without 150 lines */
const describe = (selection: Selection, total: number): string => {
  const byWhy = new Map<string, number>()
  for (const why of selection.run.values()) {
    byWhy.set(why, (byWhy.get(why) ?? 0) + 1)
  }
  const head =
    selection.mode === 'full'
      ? `scope: full, all ${total} checks`
      : `scope: ${selection.run.size} of ${total} checks, from the diff against ${selection.base?.slice(0, 8) ?? '?'} (merge base with staging)`
  return [
    head,
    ...selection.why.map((w) => `  ${w}`),
    ...[...byWhy].map(([why, n]) => `  ${String(n).padStart(3)} × ${why}`),
  ].join('\n')
}

/** What a scoped check would run in this working tree, and why each, without running anything (`cli.ts scope`) */
export const scopeReport = (repo: Repo): string => {
  const exact = SUITE.filter(isExact)
  const selection = selectBenches(repo, exact, {
    audited: auditedRoutes(),
    full: false,
  })
  return [
    describe(selection, exact.length),
    '',
    ...[...selection.run].map(([id, why]) => `${id.padEnd(44)} ${why}`),
  ].join('\n')
}

/**
 * A docs-only commit after a passing verdict: stamp this tree with that verdict, noting where it came from, and run
 * nothing. Null when there is nothing to reuse
 */
const reuse = (repo: Repo, started: number): CheckResult | null => {
  const found = reusableVerdict(repo)
  if (found === null) {
    return null
  }
  if (found.verdict.tree === repo.tree) {
    process.stdout.write(
      `this tree already passed (${found.verdict.at}); nothing to run (--full runs everything again)\n`
    )
    return {
      reused: repo.tree,
      status: 'pass',
      steps: [],
      verdict: path.join(storeDir(repo, 'verdicts'), `${repo.tree}.json`),
      wallMs: Date.now() - started,
    }
  }
  // The formatter covers Markdown: the docs that changed must still pass it (a few seconds), or the run goes ahead
  // in full and fails there
  try {
    execFileSync('bun', ['run', 'fmt:check'], {
      cwd: repo.top,
      stdio: 'ignore',
    })
  } catch {
    process.stdout.write('docs changed but fmt:check fails: not reusing\n')
    return null
  }
  const from = found.verdict.reused?.tree ?? found.verdict.tree
  const v: Verdict = {
    ...found.verdict,
    at: new Date().toISOString(),
    branch: repo.branch,
    reused: { files: found.files, sha: found.from, tree: from },
    sha: repo.sha,
    summary: `reused from ${from.slice(0, 8)}: only docs changed (${found.files.join(', ')})`,
    tree: repo.tree,
    wallMs: Date.now() - started,
  }
  process.stdout.write(`${v.summary}\n`)
  return {
    reused: from,
    status: 'pass',
    steps: [],
    verdict: writeVerdict(repo, v),
    wallMs: v.wallMs,
  }
}

/** The benchmarks this run measures: `--only`'s prefixes (no selection, no verdict), else the scope's selection */
const choose = (
  repo: Repo,
  exact: Benchmark[],
  opts: { only: string[] | null; full: boolean }
): { selection: Selection | null; selected: Benchmark[] } => {
  const { only } = opts
  if (only !== null) {
    return {
      selected: exact.filter((b) => only.some((o) => b.id.startsWith(o))),
      selection: null,
    }
  }
  const selection = selectBenches(repo, exact, {
    audited: auditedRoutes(),
    full: opts.full,
  })
  process.stdout.write(`${describe(selection, exact.length)}\n`)
  return { selected: exact.filter((b) => selection.run.has(b.id)), selection }
}

const scopeOf = (
  selection: Selection | null,
  kept: Standing['kept'],
  total: number
): Verdict['scope'] =>
  selection === null
    ? undefined
    : {
        base: selection.base,
        kept: Object.fromEntries(
          [...kept].map(([id, { at, branch, sha, tree }]) => [
            id,
            { at, branch, sha, tree },
          ])
        ),
        mode: selection.mode,
        ran: Object.fromEntries(
          [...selection.run].filter(([id]) => !kept.has(id))
        ),
        skipped: total - selection.run.size,
        why: selection.why,
      }

const ranOn = (r: Result): string =>
  `tree ${r.tree.slice(0, 8)} (${r.branch} ${r.sha.slice(0, 8)}, ${r.at.slice(0, 16)}Z)`

/** Every kept audit by the tree it ran on, with the time of that tree's oldest */
const describeKept = (kept: Standing['kept']): string => {
  const byTree = new Map<string, { ids: string[]; oldest: Result }>()
  for (const [id, r] of kept) {
    const seen = byTree.get(r.tree)
    byTree.set(r.tree, {
      ids: [...(seen?.ids ?? []), id],
      oldest: seen !== undefined && seen.oldest.at < r.at ? seen.oldest : r,
    })
  }
  return [...byTree.values()]
    .map(
      ({ ids, oldest }) =>
        `kept ${ids.length} from ${ranOn(oldest)}, nothing they depend on differs:\n  ${ids.join(' ')}\n`
    )
    .join('')
}

const summaryOf = (
  steps: Step[],
  selection: Selection | null,
  kept: Standing['kept'],
  total: number
): string => {
  const failures = steps.filter((s) => s.status === 'fail')
  if (failures.length > 0) {
    return failures
      .map((s) => `${s.name}: ${s.detail.split('\n')[0]}`)
      .join('; ')
  }
  return selection?.mode === 'scoped'
    ? `all checks pass (scoped: ${selection.run.size} of ${total}${kept.size === 0 ? '' : `; ${selection.run.size - kept.size} ran, ${kept.size} kept from earlier trees`})`
    : 'all checks pass'
}

export const runCheck = async (
  repo: Repo,
  opts: {
    only: string[] | null
    full: boolean
    jobs: number
    log: (m: string) => void
  }
): Promise<CheckResult> => {
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1) {
    throw new Error(`--jobs must be a positive whole number, not ${opts.jobs}`)
  }
  const started = Date.now()
  pruneBenchStore(repo, opts.log)
  // `--only`: the named audits, while working, no verdict. Otherwise every static check, and the audits the scope
  // selects (all of them with --full)
  const stamped = opts.only === null
  if (stamped && !opts.full) {
    const reused = reuse(repo, started)
    if (reused !== null) {
      return reused
    }
  }
  const steps: Step[] = []
  const say = (s: Step) => {
    steps.push(s)
    process.stdout.write(
      `${s.status === 'pass' ? 'ok  ' : 'FAIL'} ${s.name.padEnd(36)} ${(s.ms / 1000).toFixed(1).padStart(5)}s${s.detail === '' ? '' : `  ${s.detail.split('\n').join('\n      ')}`}\n`
    )
  }
  const failures = () => steps.filter((s) => s.status === 'fail').length
  const failed = () => failures() > 0
  const exact = SUITE.filter(isExact)
  const { selection, selected } = choose(repo, exact, opts)
  let standing: Standing = { failedBefore: new Map(), kept: new Map() }

  const runId = `check-${new Date().toISOString().replaceAll(/[:.]/gu, '-').slice(0, 19)}`

  const phases = async (): Promise<void> => {
    if (stamped) {
      const t = Date.now()
      const problems = guardProblems(repo)
      const touched = problems.length === 0 ? null : problems.join('\n')
      say({
        detail: touched ?? '',
        ms: Date.now() - t,
        name: 'evaluator untouched by app changes',
        status: touched === null ? 'pass' : 'fail',
      })
      if (failed()) {
        return
      }
    }
    {
      const t = Date.now()
      const problems = routeProblems()
      say({
        detail: problems.join('\n'),
        ms: Date.now() - t,
        name: 'audit list matches the router',
        status: problems.length === 0 ? 'pass' : 'fail',
      })
      if (failed()) {
        return
      }
    }

    // The build and the static checks share the CPU; none of them is timed
    const build = (async (): Promise<string | null> => {
      const t = Date.now()
      try {
        const out = await buildWorkingTree(repo, opts.log)
        say({ detail: '', ms: Date.now() - t, name: 'build', status: 'pass' })
        return out
      } catch (error) {
        say({
          detail: tail(error instanceof Error ? error.message : String(error)),
          ms: Date.now() - t,
          name: 'build',
          status: 'fail',
        })
        return null
      }
    })()
    const statics = stamped
      ? STATIC.map(async (script) => {
          const t = Date.now()
          const r = await sh(repo.top, 'bun', ['run', script])
          const log = path.join(
            storeDir(repo, 'bench', 'runs', runId),
            `${script.replace(':', '-')}.txt`
          )
          writeFileSync(log, r.out)
          say({
            detail: r.ok ? '' : staticFailure(script, r.out, log),
            ms: Date.now() - t,
            name: script,
            status: r.ok ? 'pass' : 'fail',
          })
        })
      : []
    const [dist] = await Promise.all([build, ...statics])
    if (failed() || dist === null) {
      return
    }

    const budgets = readBudgets(repo)
    if (selected.length === 0) {
      throw new Error(`no check matches --only ${opts.only?.join(',')}`)
    }
    const { chrome } = await browserVersions()
    const setup = setupOf(repo, dist, chrome)
    const recordings = recordingsReader(repo)
    if (selection?.mode === 'scoped') {
      const t = Date.now()
      standing = standingResults(repo, {
        audited: auditedRoutes(),
        recordings: recordings(),
        selected,
        setup,
      })
      process.stdout.write(describeKept(standing.kept))
      opts.log(
        `${standing.kept.size} of ${selected.length} kept, worked out in ${((Date.now() - t) / 1000).toFixed(1)}s`
      )
    }
    const benches = selected.filter((b) => !standing.kept.has(b.id))
    const ids = new Set(benches.map((b) => b.id))
    const server = serveBuild({
      distDir: dist,
      fixturesDir: storeDir(repo, 'bench', 'fixtures'),
      mode: 'replay',
      repoTop: repo.top,
    })
    replayFonts(storeDir(repo, 'bench', 'fixtures', 'fonts'))
    replayYouTubeApi(storeDir(repo, 'bench', 'fixtures', 'youtube'))
    const measureOne = async (bench: Benchmark): Promise<void> => {
      const artifactDir = storeDir(repo, 'bench', 'runs', runId, bench.id)
      const t = Date.now()
      const at = new Date(t).toISOString()
      const once = async () => {
        const r = await bench
          .run(
            {
              artifactDir,
              distDir: dist,
              log: (m) => {
                opts.log(`${bench.id}: ${m}`)
              },
              origin: server.origin,
              warmup: 0,
            },
            1
          )
          .catch((error: unknown) => ({
            errors: [error instanceof Error ? error.message : String(error)],
            samples: [] as Sample[],
          }))
        const [sample] = r.samples
        const problems =
          sample === undefined
            ? [`no sample: ${r.errors[0] ?? 'unknown error'}`]
            : overBudget(bench, sample, budgets)
        return { problems, sample }
      }
      // One retry, only for a run that produced nothing (a live YouTube player that never finished loading was
      // seen once in four runs). A count over budget is never re-rolled: a flaky layout bug fails
      let result = await once()
      let retried = ''
      if (result.sample === undefined) {
        retried = `retried after: ${result.problems.join('; ')}`
        result = await once()
      }
      const ok = result.problems.length === 0
      // `--only` stamps nothing and an edited tree has no name, so neither leaves a result to keep
      if (stamped && !repo.dirty) {
        recordResult(repo, {
          at,
          audit: bench.id,
          branch: repo.branch,
          detail: result.problems.join('; ').slice(0, 300),
          recordings: recordings(),
          retried: retried !== '',
          setup,
          sha: repo.sha,
          status: ok ? 'pass' : 'fail',
          tree: repo.tree,
        })
      }
      // Said on a pass too: an audit that fails and passes with nothing it depends on changed is unreliable
      const before = standing.failedBefore.get(bench.id)
      const failedBefore =
        before === undefined
          ? ''
          : `failed on ${ranOn(before)}, nothing it depends on differs: ${before.detail}`
      // On a pass, bytes show beside their budgets, so the headroom left is visible
      const headroom =
        bench.surface === null && result.sample !== undefined
          ? bench.metrics
              .map(
                (m) =>
                  `${m.key} ${result.sample?.values[m.key]?.toFixed(1)}/${budgets[bench.id]?.[m.key] ?? 0}`
              )
              .join(', ')
          : ''
      say({
        detail: ok
          ? [headroom, retried, failedBefore].filter(Boolean).join('; ')
          : [
              ...result.problems,
              ...(result.sample?.notes ?? []),
              ...(failedBefore === '' ? [] : [failedBefore]),
              `screenshot: ${path.join(artifactDir, 'screen.png')}`,
            ].join('\n'),
        ms: Date.now() - t,
        name: bench.id,
        status: ok ? 'pass' : 'fail',
      })
    }
    // `jobs` audits at a time, each in its own browser context and one of the machine's browser slots (lock.ts);
    // none starts once FAULTS have failed. Timing audits come last, with the machine to themselves
    const queue = benches.filter((b) => b.surface !== null && b.timing !== true)
    const timed = benches.filter((b) => b.surface !== null && b.timing === true)
    const worker =
      (from: Benchmark[], slotted: boolean) => async (): Promise<void> => {
        for (let b = from.shift(); b && failures() < FAULTS; b = from.shift()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each worker takes the next audit when it is free
          const release = slotted ? await holdSlot(repo, opts.log) : null
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one audit per slot
            await measureOne(b)
          } finally {
            release?.()
          }
        }
      }
    try {
      // Bytes first, alone: the cheapest check, and the commonest failure
      const size = benches.filter((b) => b.surface === null)
      for (const b of size) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time, before any browser starts
        await measureOne(b)
      }
      await Promise.all(Array.from({ length: opts.jobs }, worker(queue, true)))
      if (timed.length > 0 && failures() < FAULTS) {
        const t = Date.now()
        const release = await holdMachine(
          repo,
          `timing audits (${timed.map((b) => b.id).join(', ')})`,
          opts.log
        )
        opts.log(
          `the machine to itself for ${timed.length} timing audits after ${((Date.now() - t) / 1000).toFixed(1)}s`
        )
        try {
          await Promise.all(
            Array.from({ length: opts.jobs }, worker(timed, false))
          )
        } finally {
          release()
        }
      }
      const left = benches.length - steps.filter((s) => ids.has(s.name)).length
      if (left > 0) {
        process.stdout.write(
          `stopped at ${failures()} failures: ${left} audits not run\n`
        )
      }
      process.stdout.write(
        `screenshots: ${storeDir(repo, 'bench', 'runs', runId)}\n`
      )
    } finally {
      server.stop()
      await closeBrowsers()
    }
  }
  await phases()

  // A pass must have run everything it claims: every expected step not kept, exactly once (a run that skipped the
  // audits, whatever the reason, is not a pass)
  if (!failed()) {
    const expected = [
      ...(stamped ? ['evaluator untouched by app changes', ...STATIC] : []),
      'audit list matches the router',
      'build',
      ...selected.map((b) => b.id).filter((id) => !standing.kept.has(id)),
    ]
    const ran = steps.map((s) => s.name)
    const missing = expected.filter(
      (n) => ran.filter((r) => r === n).length !== 1
    )
    const extra = ran.filter((r) => !expected.includes(r))
    if (
      missing.length > 0 ||
      extra.length > 0 ||
      ran.length !== expected.length
    ) {
      say({
        detail: `expected ${expected.length} steps, ran ${ran.length}; not run exactly once: ${missing.join(', ') || 'none'}${extra.length > 0 ? `; unexpected: ${extra.join(', ')}` : ''}`,
        ms: 0,
        name: 'every check ran',
        status: 'fail',
      })
    }
  }

  const status: Status = failed() ? 'fail' : 'pass'
  const wallMs = Date.now() - started
  let verdict: string | null = null
  if (stamped && !repo.dirty) {
    const v: Verdict = {
      at: new Date().toISOString(),
      branch: repo.branch,
      kind: 'check',
      repo: 'synbox',
      schema: 'harness/verdict@1',
      scope: scopeOf(selection, standing.kept, exact.length),
      sha: repo.sha,
      status,
      steps,
      summary: summaryOf(steps, selection, standing.kept, exact.length),
      tree: repo.tree,
      wallMs,
    }
    verdict = writeVerdict(repo, v)
  }
  return { reused: null, status, steps, verdict, wallMs }
}

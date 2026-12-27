// What is still being built and so is not in a release: worktrees holding work that staging doesn't have. The ship
// question names it (`release.ts --dry-run` prints it), so nobody ships thinking a running task is in. Whose worktree
// it is comes from the notes `wt.ts start` leaves in its git dir; the session id there is what the hook that holds the
// question back reads (brigade › stations/release/ask-hook.ts).

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const STAGING = 'origin/staging'
/** A worktree untouched this long is parked, not being built */
const PARKED_MS = 3 * 24 * 3_600_000

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).trim()

const gitDir = (cwd: string) =>
  git(cwd, 'rev-parse', '--path-format=absolute', '--git-dir')

/** Notes the agent session that works in `dir`, by the id its hooks are given */
export const noteSession = (dir: string) => {
  const id = process.env.CLAUDE_CODE_SESSION_ID
  if (id !== undefined && id !== '') {
    writeFileSync(path.join(gitDir(dir), 'agent-session-id'), `${id}\n`)
  }
}

const lastTouched = (dir: string) =>
  Math.max(
    0,
    ...['HEAD', 'index', 'logs/HEAD']
      .map((file) => path.join(gitDir(dir), file))
      .filter((file) => existsSync(file))
      .map((file) => statSync(file).mtimeMs)
  )

/** One line per worktree with work staging doesn't have: branch, owner, what, when. A locked one is parked */
export const stillBuilding = (repo: string): string[] =>
  git(repo, 'worktree', 'list', '--porcelain')
    .split('\n\n')
    .slice(1)
    .flatMap((block) => {
      const dir = /^worktree (?<dir>.+)$/mu.exec(block)?.groups?.dir
      const branch = /^branch refs\/heads\/(?<name>.+)$/mu.exec(block)?.groups
        ?.name
      if (
        dir === undefined ||
        branch === undefined ||
        /^locked/mu.test(block) ||
        !existsSync(dir)
      ) {
        return []
      }
      const idle = Date.now() - lastTouched(dir)
      const commits = Number(
        git(dir, 'rev-list', '--count', `${STAGING}..HEAD`)
      )
      // Without optional locks: a plain status rewrites the index, and the worktree would look touched just now
      const edits = git(dir, '--no-optional-locks', 'status', '--porcelain')
        .split('\n')
        .filter(Boolean).length
      if (idle > PARKED_MS || (commits === 0 && edits === 0)) {
        return []
      }
      const note = path.join(gitDir(dir), 'agent-session')
      const owner = existsSync(note)
        ? readFileSync(note, 'utf-8').trim()
        : 'no owner noted'
      const work = [
        commits > 0 ? `${commits} commit(s) not in staging` : '',
        edits > 0 ? `${edits} uncommitted file(s)` : '',
      ].filter(Boolean)
      return [
        `${branch} (${owner}): ${work.join(', ')}, last touched ${Math.round(idle / 60_000)} min ago`,
      ]
    })

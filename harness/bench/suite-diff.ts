// Which probes' audits a change to suite.ts alters, so adding one audit doesn't run the other 245. suite.ts is a list:
// each entry of SUITE, with the consts and helpers it refers to, defines the audits of the probe whose function it
// calls. A probe's definitions are every piece of suite.ts that reaches one of that probe's imports, and everything
// those pieces refer to (metric helpers, views, shell lists). The same text on both sides defines the same audits.
// Anything else (a statement that runs on import, an entry that calls no probe) alters all of them.

import { parseSync } from 'vite'

import { isRecord } from './json'

type Node = Record<string, unknown> & { type: string }

const isNode = (v: unknown): v is Node =>
  isRecord(v) && typeof v.type === 'string'

const nodes = (v: unknown): Node[] =>
  Array.isArray(v) ? v.filter((x): x is Node => isNode(x)) : []

const nameOf = (v: unknown): string | null =>
  isNode(v) && typeof v.name === 'string' ? v.name : null

/** Names a subtree refers to: its identifiers, less plain property keys (`layout: 'karaoke'`, `view.name`) */
const refs = (node: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(node)) {
    for (const n of node) {
      refs(n, out)
    }
    return out
  }
  if (!isNode(node)) {
    return out
  }
  const name = node.type === 'Identifier' ? nameOf(node) : null
  if (name !== null) {
    out.add(name)
  }
  for (const [key, value] of Object.entries(node)) {
    const plainKey =
      node.computed !== true &&
      ((key === 'key' && node.type === 'Property') ||
        (key === 'property' && node.type === 'MemberExpression'))
    if (!plainKey && typeof value === 'object' && value !== null) {
      refs(value, out)
    }
  }
  return out
}

interface Piece {
  text: string
  refs: Set<string>
}

interface Suite {
  /** Imports, consts and functions by name, and SUITE's entries as `SUITE[text]` */
  pieces: Map<string, Piece>
  /** Each import's module specifier */
  imports: Map<string, string>
  /** Statements that are neither: they run on import */
  other: string[]
}

const LIST = 'SUITE'

const read = (text: string): Suite => {
  const { program, errors } = parseSync('suite.ts', text, { lang: 'ts' })
  if (errors.length > 0) {
    throw new Error(`can't parse suite.ts: ${errors[0]?.message ?? ''}`)
  }
  const out: Suite = { imports: new Map(), other: [], pieces: new Map() }
  const slice = (n: Node) => text.slice(Number(n.start), Number(n.end))
  const declaration = (d: Node, whole: Node): void => {
    if (d.type === 'FunctionDeclaration') {
      out.pieces.set(nameOf(d.id) ?? '', { refs: refs(d), text: slice(whole) })
      return
    }
    for (const v of nodes(d.declarations)) {
      const name = nameOf(v.id)
      if (name === null) {
        out.other.push(slice(whole))
      } else if (name === LIST) {
        for (const e of nodes(isNode(v.init) ? v.init.elements : [])) {
          out.pieces.set(`${LIST}[${slice(e)}]`, {
            refs: refs(e),
            text: slice(e),
          })
        }
      } else {
        out.pieces.set(name, { refs: refs(v), text: slice(v) })
      }
    }
  }
  for (const s of nodes(program.body)) {
    if (s.importKind === 'type' || s.type.startsWith('TS')) {
      continue
    }
    const inner = isNode(s.declaration) ? s.declaration : s
    if (s.type === 'ImportDeclaration' && nodes(s.specifiers).length > 0) {
      const from = isNode(s.source) ? String(s.source.value) : ''
      for (const x of nodes(s.specifiers)) {
        const local = nameOf(x.local) ?? ''
        const imported = nameOf(x.imported) ?? x.type
        out.pieces.set(local, { refs: new Set(), text: `${from} ${imported}` })
        out.imports.set(local, from)
      }
    } else if (
      inner.type === 'VariableDeclaration' ||
      inner.type === 'FunctionDeclaration'
    ) {
      declaration(inner, s)
    } else if (!inner.type.startsWith('TS')) {
      out.other.push(slice(s))
    }
  }
  return out
}

/** Every piece reached from `start` by reference, itself included */
const reached = (suite: Suite, start: string): Set<string> => {
  const seen = new Set([start])
  for (const name of seen) {
    for (const r of suite.pieces.get(name)?.refs ?? []) {
      if (suite.pieces.has(r)) {
        seen.add(r)
      }
    }
  }
  return seen
}

/** Each probe module's definitions as one text; `null` holds the entries that call no probe */
const definitions = (suite: Suite): Map<string | null, string> => {
  const parts = new Map<string | null, Set<string>>()
  for (const entry of suite.pieces.keys()) {
    if (!entry.startsWith(`${LIST}[`)) {
      continue
    }
    const needs = reached(suite, entry)
    const probes = new Set(
      [...needs]
        .map((n) => suite.imports.get(n))
        .filter((from) => from?.startsWith('./probes/') === true)
    )
    for (const probe of probes.size === 0 ? [null] : probes) {
      const key = probe === null ? null : `harness/bench/${probe?.slice(2)}.ts`
      const all = parts.get(key) ?? new Set<string>()
      for (const n of needs) {
        all.add(`${n}\n${suite.pieces.get(n)?.text ?? ''}`)
      }
      parts.set(key, all)
    }
  }
  return new Map(
    [...parts].map(([k, texts]) => [k, [...texts].toSorted().join('\n\n')])
  )
}

/**
 * The probe modules whose audits differ between two versions of suite.ts, or 'all' when that can't be told. A module
 * of `probes` that no entry of the new version calls counts as changed
 */
export const changedAudits = (
  before: string,
  after: string,
  probes: string[]
): Set<string> | 'all' => {
  let old: Suite
  let now: Suite
  try {
    old = read(before)
    now = read(after)
  } catch {
    return 'all'
  }
  const was = definitions(old)
  const is = definitions(now)
  if (
    was.size === 0 ||
    is.size === 0 ||
    old.other.join('\n') !== now.other.join('\n') ||
    was.get(null) !== is.get(null)
  ) {
    return 'all'
  }
  const out = new Set(probes.filter((p) => !is.has(p)))
  for (const probe of new Set([...was.keys(), ...is.keys()])) {
    if (probe !== null && was.get(probe) !== is.get(probe)) {
      out.add(probe)
    }
  }
  return out
}

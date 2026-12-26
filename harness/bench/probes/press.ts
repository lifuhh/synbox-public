// When a control acts: on release inside it, never on the press (good apps let a finger
// that landed on the wrong thing slide off and lift without anything happening). The rules, per element and input,
// are in docs/private/2026-10-26-activation-timing-research.md (WCAG 2.5.2 Pointer Cancellation; UIKit
// touchUpInside; Compose Press/Release/Cancel):
//   - anything that acts (button, link, tab, radio, switch, checkbox, menu item, option, row) acts on release inside;
//   - a press that slides off and lifts outside, or turns into a scroll (pointercancel), does nothing;
//   - with a mouse only, a menu or list trigger (aria-haspopup) may open on the press, so press, drag and release
//     picks an item; it may do nothing else, and lifting outside its items picks nothing;
//   - direct manipulation (sliders, the seek bar, drags, swipe rows, sortable lists, the carousel) starts on the press
//     and says so with `data-press-ok="<why>"`; an element that acts (a tab, a link, a menu item…) may never carry it.
// The scan presses each candidate with synthetic pointer (and touch) events, which the app's handlers see as a real
// press, but which never make the browser's own click: so anything that changes is the app acting on a press. With a
// mouse: press, slide off, lift outside. On a phone: press then cancel (a scroll took it), and press, slide off, lift
// outside. "Changed" is what a person would see as the control acting: a tab, radio, switch or menu state
// (aria-selected/checked/pressed/expanded, data-state), a menu, list or dialog appearing, the URL, or a request that
// writes (anything but GET). Candidates: every control whose own React props handle a press or a lift, plus one of
// each other kind on the page. Each press waits for a page at rest, by its own frames: nothing changed for a moment and
// no menu, list or dialog still on its way out (one pressed again as it leaves opens in place, which reads as another
// control acting). Noise (a player's own timers flipping state) is read in that moment and left out.
// A control found acting is found again on a second visit, or it isn't counted (`foundTwice`). Not by a second press on
// the same page: a tab that acts on the press is picked by then, and the press changes nothing.

import type { Page, Request } from 'playwright'

import type { Surface } from '../types'

/** Roles and tags that act, so may never claim `data-press-ok` */
const ACTING =
  'a[href],[role=tab],[role=radio],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=switch],[role=checkbox],[role=link],input[type=checkbox],input[type=radio],summary'
const CANDIDATES = `button,[role=button],${ACTING},[data-press-ok]`
/** Elements a scan presses at most: the ones with press handlers first */
const MAX_TESTED = 20
const QUIET_MS = 40
/** The page's own frames a quiet moment lasts, at least: on a busy machine 40 ms may hold none */
const QUIET_FRAMES = 3
/** A page that never rests (state that flips on a timer) is pressed after this, the last moment's changes left out */
const REST_LIMIT_MS = 3000
const AFTER_MS = 70

interface Candidate {
  n: number
  label: string
  /** Its own React props handle a press or a lift */
  handled: boolean
  /** It, or something around it, handles a lift (the only way a lift outside it can act) */
  lifts: boolean
  pressOk: string | null
  acting: boolean
  popup: boolean
}

interface Tried {
  /** It left the page before its turn (an earlier press closed what held it) */
  gone: boolean
  press: string[]
  release: string[]
}

export interface PressFindings {
  /** Controls that acted on the press (`input: label → what changed`) */
  actsOnPress: string[]
  /** Controls that acted when a press slid off and lifted outside, or was cancelled */
  actsOnReleaseOutside: string[]
  /** `data-press-ok` on a control that acts */
  badPressOk: string[]
  tested: number
  /** Controls the scan left unpressed, past MAX_TESTED */
  untested: number
}

declare global {
  interface Window {
    __press?: {
      changes: string[]
      els: Element[]
      /** Its state never stops changing */
      restless: boolean
      /** Controls past MAX_TESTED that the scan didn't press */
      untested: number
    }
  }
}

/** Watches what a person would see as a control acting; numbers the candidates as `data-press-probe` */
const prepare = async (page: Page): Promise<Candidate[]> =>
  await page.evaluate(
    ({ candidates, acting, max }) => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const label = (el: Element): string => {
        const role = el.getAttribute('role') ?? el.tagName.toLowerCase()
        const name = (
          el.getAttribute('aria-label') ??
          el.textContent ??
          el.getAttribute('title') ??
          ''
        )
          .replaceAll(/\s+/gu, ' ')
          .trim()
          .slice(0, 40)
        return `${role} "${name}"`
      }
      if (window.__press === undefined) {
        const state = {
          changes: [] as string[],
          els: [] as Element[],
          restless: false,
          untested: 0,
        }
        window.__press = state
        const watched = new Set([
          'aria-selected',
          'aria-checked',
          'aria-pressed',
          'aria-expanded',
          'aria-current',
          'data-state',
        ])
        // A tooltip trigger's hover states are not the control acting
        const tooltipStates = new Set([
          'closed',
          'delayed-open',
          'instant-open',
        ])
        new MutationObserver((records) => {
          for (const r of records) {
            if (r.type === 'attributes' && r.attributeName !== null) {
              if (
                !watched.has(r.attributeName) ||
                !(r.target instanceof Element)
              ) {
                continue
              }
              const now = r.target.getAttribute(r.attributeName)
              if (now === r.oldValue) {
                continue
              }
              if (
                r.attributeName === 'data-state' &&
                tooltipStates.has(r.oldValue ?? 'closed') &&
                tooltipStates.has(now ?? 'closed')
              ) {
                continue
              }
              state.changes.push(
                `${label(r.target)} ${r.attributeName} ${r.oldValue} → ${now}`
              )
            } else if (r.type === 'childList') {
              for (const node of r.addedNodes) {
                if (!(node instanceof Element)) {
                  continue
                }
                const opened = node.matches(
                  '[role=menu],[role=listbox],[role=dialog],[role=alertdialog]'
                )
                  ? node
                  : node.querySelector(
                      '[role=menu],[role=listbox],[role=dialog],[role=alertdialog]'
                    )
                if (opened !== null) {
                  state.changes.push(`opened ${label(opened)}`)
                }
              }
            }
          }
        }).observe(document, {
          attributeOldValue: true,
          attributes: true,
          childList: true,
          subtree: true,
        })
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const shown = (el: Element): boolean => {
        const r = el.getBoundingClientRect()
        if (
          r.width < 1 ||
          r.height < 1 ||
          r.bottom <= 0 ||
          r.right <= 0 ||
          r.top >= innerHeight ||
          r.left >= innerWidth
        ) {
          return false
        }
        if (
          el.matches(':disabled,[aria-disabled=true]') ||
          getComputedStyle(el).visibility === 'hidden' ||
          getComputedStyle(el).pointerEvents === 'none'
        ) {
          return false
        }
        const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2))
        const y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2))
        const top = document.elementFromPoint(x, y)
        return (
          top !== null && (top === el || el.contains(top) || top.contains(el))
        )
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const pressOkOf = (el: Element): string | null =>
        el instanceof HTMLElement ? (el.dataset.pressOk ?? null) : null
      const HANDLERS = [
        'onPointerDown',
        'onMouseDown',
        'onTouchStart',
        'onPointerUp',
        'onMouseUp',
        'onTouchEnd',
      ]
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const kind = (el: Element): string =>
        [
          el.getAttribute('role') ?? el.tagName.toLowerCase(),
          el.getAttribute('aria-haspopup') ?? '',
          el
            .closest(
              '[role=menu],[role=listbox],[role=tablist],[role=radiogroup],[role=dialog],nav,header'
            )
            ?.getAttribute('role') ??
            el
              .closest(
                '[role=menu],[role=listbox],[role=tablist],[role=radiogroup],[role=dialog],nav,header'
              )
              ?.tagName.toLowerCase() ??
            '',
        ].join('|')
      // React keeps an element's props on it, under a key it names `__reactProps$<random>`
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const handles = (el: Element, names: string[]) => {
        const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
        if (key === undefined) {
          return false
        }
        const props: unknown = Reflect.get(el, key)
        return (
          typeof props === 'object' &&
          props !== null &&
          names.some((h) => typeof Reflect.get(props, h) === 'function')
        )
      }
      const hasHandler = (el: Element) => handles(el, HANDLERS)
      // A lift outside can only act through a lift handler on it or around it (a click never comes)
      const LIFTS = ['onPointerUp', 'onMouseUp', 'onTouchEnd']
      const liftHandled = (el: Element) => {
        for (let at: Element | null = el; at; at = at.parentElement) {
          if (handles(at, LIFTS)) {
            return true
          }
        }
        return false
      }
      const all = [...document.querySelectorAll(candidates)].filter(
        (el) => pressOkOf(el) !== null || shown(el)
      )
      // Anything else whose own props take a press or a lift (a row, a drag surface), whatever its role
      const listed = new Set(all)
      const others = [...document.querySelectorAll('body *')].filter(
        (el) =>
          !listed.has(el) &&
          hasHandler(el) &&
          (pressOkOf(el) !== null || shown(el))
      )
      const handled = [...all.filter(hasHandler), ...others]
      const seen = new Set(handled.map(kind))
      const sampled = all.filter((el) => {
        if (handled.includes(el) || pressOkOf(el) !== null) {
          return false
        }
        const k = kind(el)
        if (seen.has(k)) {
          return false
        }
        seen.add(k)
        return true
      })
      const allowed = all.filter(
        (el) => pressOkOf(el) !== null && !handled.includes(el)
      )
      // The allowlisted first, as they are only read, not pressed; then what must be pressed
      // Things that act first (options, tabs, links), then plain buttons: a button that acts on its press (Clear
      // Search) can close the list the options are in
      const okFirst = [...handled, ...allowed].filter(
        (el) => pressOkOf(el) !== null
      )
      const pressable = [...handled, ...sampled].filter(
        (el) => pressOkOf(el) === null
      )
      const pressed = pressable
        .slice(0, max)
        .toSorted(
          (a, b) => Number(b.matches(acting)) - Number(a.matches(acting))
        )
      const picked = [...okFirst, ...pressed]
      const state = window.__press
      state.els = picked
      state.untested = Math.max(0, pressable.length - max)
      return picked.map((el, n) => ({
        acting: el.matches(acting),
        handled: handled.includes(el),
        label: label(el),
        lifts: liftHandled(el),
        n,
        popup: (el.getAttribute('aria-haspopup') ?? 'false') !== 'false',
        pressOk: pressOkOf(el),
      }))
    },
    { acting: ACTING, candidates: CANDIDATES, max: MAX_TESTED }
  )

/** One press of candidate `n` with synthetic events, then a cancel or a lift outside; what changed after each */
const tryPress = async (
  page: Page,
  n: number,
  touch: boolean,
  end: 'cancel' | 'outside'
): Promise<Tried> =>
  await page.evaluate(
    async ({ index, onPhone, ending, quiet, frames, limit, after }) => {
      const state = window.__press
      const el = state?.els[index]
      if (state === undefined || el === undefined || !el.isConnected) {
        return { gone: true, press: [], release: [] }
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const wait = async (ms: number) => {
        // oxlint-disable-next-line promise/avoid-new -- a timer
        await new Promise((resolve) => {
          setTimeout(resolve, ms)
        })
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const nextFrame = async () => {
        // oxlint-disable-next-line promise/avoid-new -- a frame
        await new Promise((resolve) => {
          requestAnimationFrame(resolve)
        })
      }
      // At rest: nothing changed for a moment, and nothing that was open is still leaving
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const leaving = () =>
        document.querySelector(
          ':is([role=menu],[role=listbox],[role=dialog],[role=alertdialog]):is([data-state=closed],[data-closed])'
        ) !== null
      const from = performance.now()
      do {
        state.changes = []
        // oxlint-disable-next-line eslint/no-await-in-loop -- one moment after the other
        await wait(quiet)
        for (let frame = 0; frame < frames; frame += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one frame after the other
          await nextFrame()
        }
      } while (
        (state.changes.length > 0 || leaving()) &&
        performance.now() - from < (state.restless ? 0 : limit)
      )
      // What still changes on its own (a player's timers) is noise; the presses after this one don't wait for it again
      state.restless ||= state.changes.length > 0
      const noise = new Set(
        state.changes.map((c) => c.replace(/ \S+ → \S+$/u, ''))
      )
      const fresh = () => {
        const got = state.changes.filter(
          (c) => !noise.has(c.replace(/ \S+ → \S+$/u, ''))
        )
        state.changes = []
        return got
      }
      state.changes = []
      const { href } = location
      // What's typed in each field: a control that empties or fills one acted, whatever else it shows
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const typed = () =>
        [...document.querySelectorAll('input,textarea')].map((f) =>
          f instanceof HTMLInputElement || f instanceof HTMLTextAreaElement
            ? `${f.getAttribute('aria-label') ?? f.name}=${f.value}`
            : ''
        )
      let fieldsBefore = typed()
      const fieldChanges = () => {
        const now = typed()
        const changed = now.filter((v, i) => v !== fieldsBefore[i])
        fieldsBefore = now
        return changed.map((v) => `field ${v.replace(/[=].*$/su, '')} changed`)
      }
      const r = el.getBoundingClientRect()
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      // Where the slid-off finger lifts: 80px past an edge, clear of the control and of any menu or list open now (a
      // mouse's menu opened on the press, and lifting on its item would pick it, by design). Above first: a slide down
      // on the player is its own gesture (drag to minimise), which would test that instead of the control
      const liftPoint = () => {
        const tries = [
          { x, y: r.top - 80 },
          { x, y: r.bottom + 80 },
          { x: r.left - 80, y },
          { x: r.right + 80, y },
        ]
        const clear = tries.find((p) => {
          if (
            p.x < 2 ||
            p.y < 2 ||
            p.x > innerWidth - 2 ||
            p.y > innerHeight - 2
          ) {
            return false
          }
          const at = document.elementFromPoint(p.x, p.y)
          return (
            at === null ||
            (!el.contains(at) &&
              at.closest(
                '[role=menu],[role=listbox],[data-radix-popper-content-wrapper]'
              ) === null)
          )
        })
        return clear ?? { x, y: Math.min(innerHeight - 2, r.bottom + 80) }
      }
      const pointer = (type: string, cx: number, cy: number) =>
        new PointerEvent(type, {
          bubbles: true,
          button: type === 'pointermove' ? -1 : 0,
          buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
          cancelable: true,
          clientX: cx,
          clientY: cy,
          composed: true,
          isPrimary: true,
          pointerId: onPhone ? 7 : 1,
          pointerType: onPhone ? 'touch' : 'mouse',
          view: window,
        })
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const mouse = (type: string, cx: number, cy: number) =>
        new MouseEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === 'mousedown' ? 1 : 0,
          cancelable: true,
          clientX: cx,
          clientY: cy,
          composed: true,
          view: window,
        })
      const touchEvent = (
        type: string,
        cx: number,
        cy: number
      ): Event | null => {
        try {
          const t = new Touch({
            clientX: cx,
            clientY: cy,
            identifier: 7,
            target: el,
          })
          const live = type === 'touchstart' ? [t] : []
          return new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            changedTouches: [t],
            composed: true,
            targetTouches: live,
            touches: live,
          })
        } catch {
          return null
        }
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: nothing outside this function is there
      const send = (target: Element, e: Event | null) => {
        if (e !== null) {
          target.dispatchEvent(e)
        }
      }
      send(el, pointer('pointerdown', x, y))
      if (onPhone) {
        send(el, touchEvent('touchstart', x, y))
      } else {
        send(el, mouse('mousedown', x, y))
      }
      await wait(after)
      const press = [...fresh(), ...fieldChanges()]
      if (location.href !== href) {
        press.push(`navigated to ${location.pathname}${location.search}`)
      }
      const lift = liftPoint()
      if (onPhone) {
        // A touch stays with the element it landed on: its moves and lift go there, wherever the finger is
        if (ending === 'cancel') {
          send(el, pointer('pointercancel', x, y))
          send(el, touchEvent('touchcancel', x, y))
        } else {
          send(el, pointer('pointermove', lift.x, lift.y))
          send(el, pointer('pointerup', lift.x, lift.y))
          send(el, touchEvent('touchend', lift.x, lift.y))
        }
      } else {
        const out = document.elementFromPoint(lift.x, lift.y) ?? document.body
        send(out, pointer('pointermove', lift.x, lift.y))
        send(out, mouse('mousemove', lift.x, lift.y))
        send(out, pointer('pointerup', lift.x, lift.y))
        send(out, mouse('mouseup', lift.x, lift.y))
      }
      await wait(after)
      const release = [...fresh(), ...fieldChanges()]
      if (
        location.href !== href &&
        !press.some((c) => c.startsWith('navigated'))
      ) {
        release.push(`navigated to ${location.pathname}${location.search}`)
      }
      return { gone: false, press, release }
    },
    {
      after: AFTER_MS,
      ending: end,
      frames: QUIET_FRAMES,
      index: n,
      limit: REST_LIMIT_MS,
      onPhone: touch,
      quiet: QUIET_MS,
    }
  )

const NONE: PressFindings = {
  actsOnPress: [],
  actsOnReleaseOutside: [],
  badPressOk: [],
  tested: 0,
  untested: 0,
}

export const pressNotes = (f: PressFindings): string[] => [
  ...f.actsOnPress.map((m) => `acts on the press: ${m}`),
  ...f.actsOnReleaseOutside.map(
    (m) => `acts though the press was taken back: ${m}`
  ),
  ...f.badPressOk.map((m) => `data-press-ok on a control that acts: ${m}`),
  ...(f.untested > 0
    ? [
        `${f.untested} more controls not pressed: the scan stops at ${MAX_TESTED}`,
      ]
    : []),
]

export const pressValues = (f: PressFindings) => ({
  actsOnPress: f.actsOnPress.length,
  actsOnReleaseOutside: f.actsOnReleaseOutside.length,
  badPressOk: f.badPressOk.length,
  pressTested: f.tested,
})

/** Whether a scan found a control acting when it may not */
export const foundActing = (f: PressFindings): boolean =>
  f.actsOnPress.length + f.actsOnReleaseOutside.length > 0

/** The control a finding names, up to its arrow */
const controlIn = (found: string) => found.split(' → ')[0]

const inBoth = (first: string[], second: string[]) => {
  const again = new Set(second.map(controlIn))
  return first.filter((found) => again.has(controlIn(found)))
}

/** What two visits both found: the same control, whatever changed with it */
export const foundTwice = (
  first: PressFindings,
  second: PressFindings
): PressFindings => ({
  ...first,
  actsOnPress: inBoth(first.actsOnPress, second.actsOnPress),
  actsOnReleaseOutside: inBoth(
    first.actsOnReleaseOutside,
    second.actsOnReleaseOutside
  ),
})

/** Any press may dismiss what is open (a menu, a list): closing a transient is allowed on the press, by the table. A
 * field the press empties or fills still counts (tryPress' field changes) */
const closes = (change: string) =>
  / (?:aria-expanded true → false|data-state open → closed)$/u.test(change)

/** Why a control's `data-press-ok` is wrong (it acts, or gives no reason), or null */
const misusedPressOk = (c: Candidate): string | null => {
  if (c.acting) {
    return `${c.label} (data-press-ok="${c.pressOk}")`
  }
  return c.pressOk?.trim() === ''
    ? `${c.label} (data-press-ok gives no reason)`
    : null
}

/** Presses every candidate on the page as it is now (the audit's last step: it may change the page) */
export const pressScan = async (
  page: Page,
  touch: boolean
): Promise<PressFindings> => {
  const findings: PressFindings = {
    actsOnPress: [],
    actsOnReleaseOutside: [],
    badPressOk: [],
    tested: 0,
    untested: 0,
  }
  const candidates = await prepare(page)
  findings.untested = await page.evaluate(() => window.__press?.untested ?? 0)
  let writes: string[] = []
  const onRequest = (request: Request) => {
    const { pathname } = new URL(request.url())
    // The app's own writes: the YouTube player's frame posts its own stats and logs as it plays, and Sentry's
    // envelopes (tunnelled through /api/<project>/envelope/) and the usage events' batches (/api/events, sent on a
    // timer) report, they don't act. /generation-check only asks whether a song would be taken, and a field holding
    // a new song's link sends it on its own to start the backend (src/lib/generation/stream.ts › warmGeneration),
    // whenever the link's lookup answers, press or not
    if (
      request.frame() === page.mainFrame() &&
      request.method() !== 'GET' &&
      request.method() !== 'HEAD' &&
      !/\/envelope\/?$|^\/api\/events$|\/generation-check$/u.test(pathname)
    ) {
      writes.push(`${request.method()} ${pathname}`)
    }
  }
  page.on('request', onRequest)
  const input = touch ? 'touch' : 'mouse'
  try {
    for (const c of candidates) {
      if (c.pressOk !== null) {
        const bad = misusedPressOk(c)
        if (bad !== null) {
          findings.badPressOk.push(bad)
        }
        continue
      }
      // A phone: a press a scroll took, then (only where a lift handler could act on it) one that slid off
      const ends: ('cancel' | 'outside')[] = touch ? ['cancel'] : ['outside']
      if (touch && c.lifts) {
        ends.push('outside')
      }
      for (const end of ends) {
        writes = []
        // oxlint-disable-next-line eslint/no-await-in-loop -- one press at a time
        const tried = await tryPress(page, c.n, touch, end)
        if (tried.gone) {
          break
        }
        if (end === ends[0]) {
          findings.tested += 1
        }
        // With a mouse, a menu or list trigger may also open on the press (press, drag, release picks an item)
        const popupOpens = (change: string) =>
          /^opened (?:menu|listbox|dialog) /u.test(change) ||
          (change.startsWith(`${c.label} `) &&
            /^ (?:aria-expanded|data-state) /u.test(
              change.slice(c.label.length)
            ))
        const allowed = (change: string) =>
          closes(change) || (!touch && c.popup && popupOpens(change))
        const onPress = tried.press.filter((ch) => !allowed(ch))
        const afterLift = [
          ...tried.release.filter((ch) => !closes(ch)),
          ...writes,
        ]
        const onPressNote = `${input}: ${c.label} → ${onPress.join('; ')}`
        // Each control once: a phone presses it twice (then a scroll, then a slide off)
        if (onPress.length > 0 && !findings.actsOnPress.includes(onPressNote)) {
          findings.actsOnPress.push(onPressNote)
        }
        // What already acted on the press isn't counted again for the lift that followed
        if (afterLift.length > 0 && onPress.length === 0) {
          findings.actsOnReleaseOutside.push(
            `${input} ${end === 'cancel' ? 'press then scroll' : 'press, slide off, lift'}: ${c.label} → ${afterLift.join('; ')}`
          )
        }
        const changed = [...tried.press, ...tried.release]
        if (changed.some((ch) => ch.startsWith('opened'))) {
          // Close what the press opened (the top layer only), so the next candidate sees the page as it was
          // oxlint-disable-next-line eslint/no-await-in-loop -- one press at a time
          await page.keyboard.press('Escape')
        }
        if (changed.some((ch) => ch.startsWith('navigated'))) {
          // A press that navigated leaves the page it was auditing: stop here, the finding is made
          return findings
        }
      }
    }
  } finally {
    page.off('request', onRequest)
  }
  return findings
}

/** The scan in the views that have it: the website and the installed app (Safari has the same engine as the app) */
export const pressScanIn = async (
  page: Page,
  surface: Surface
): Promise<PressFindings> =>
  surface.kind === 'desktop' || surface.installed === true
    ? await pressScan(page, surface.kind === 'phone')
    : NONE

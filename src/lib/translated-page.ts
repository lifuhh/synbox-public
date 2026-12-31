// A browser's page translation (Chrome's, for one) takes each text node out of the page and puts <font> elements with
// the translated words in its place. React still holds the old node: removing it, or adding something before it, threw,
// and the whole app fell to its crash screen (Sentry, 2026-12-28). Such a node's stand-in is acted on instead. Only a
// text node that is in no element counts: any other mismatch is a bug of ours and still throws
const takenOut = (node: Node | null): node is Text =>
  node instanceof Text && node.parentNode === null

// Which <font> stands for which text isn't recorded anywhere, so only a lone one is certain
const standInOf = (parent: Node) => {
  const fonts = [...parent.childNodes].filter(
    ({ nodeName }) => nodeName === 'FONT'
  )
  return fonts.length === 1 ? fonts[0] : null
}

export const surviveTranslation = () => {
  const page = Node.prototype
  // oxlint-disable-next-line typescript/unbound-method -- each is called on its node below
  const { insertBefore: insert, removeChild: remove } = page

  page.removeChild = function removeChild<T extends Node>(
    this: Node,
    child: T
  ): T {
    const gone = takenOut(child) ? standInOf(this) : child
    if (gone !== null) {
      remove.call(this, gone)
    }
    return child
  }

  page.insertBefore = function insertBefore<T extends Node>(
    this: Node,
    node: T,
    before: Node | null
  ): T {
    insert.call(this, node, takenOut(before) ? standInOf(this) : before)
    return node
  }
}

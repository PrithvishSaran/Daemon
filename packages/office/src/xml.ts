/**
 * A small strict XML reader for OOXML parts: elements, attributes and text, nothing else. It throws on
 * malformed input, so parsing a part is also its well-formedness check. Prefixes are kept in names
 * (`w:p`, `a:t`): OOXML producers use the standard ones.
 */

export interface XmlElement {
  readonly name: string
  readonly attrs: Readonly<Record<string, string>>
  readonly children: ReadonlyArray<XmlElement | string>
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }

export function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x')) return String.fromCodePoint(Number.parseInt(body.slice(2), 16))
    if (body.startsWith('#')) return String.fromCodePoint(Number.parseInt(body.slice(1), 10))
    const named = ENTITIES[body]
    if (named === undefined) throw new Error(`unknown entity ${whole}`)
    return named
  })
}

const ATTR = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g

export function parseXml(text: string): XmlElement {
  const stack: Array<{ name: string, attrs: Record<string, string>, children: Array<XmlElement | string> }> = []
  let root: XmlElement | null = null
  let i = 0
  const fail = (why: string): never => {
    const line = text.slice(0, i).split('\n').length
    throw new Error(`${why} (line ${line})`)
  }
  while (i < text.length) {
    const lt = text.indexOf('<', i)
    const chunk = lt === -1 ? text.slice(i) : text.slice(i, lt)
    if (chunk.length > 0) {
      if (stack.length > 0) stack.at(-1)!.children.push(decode(chunk))
      else if (chunk.trim() !== '') fail('text outside the root element')
    }
    if (lt === -1) break
    i = lt
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i)
      if (end === -1) fail('unclosed processing instruction')
      i = end + 2
    } else if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i)
      if (end === -1) fail('unclosed comment')
      i = end + 3
    } else if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i)
      if (end === -1) fail('unclosed CDATA')
      stack.at(-1)?.children.push(text.slice(i + 9, end))
      i = end + 3
    } else if (text.startsWith('<!', i)) {
      const end = text.indexOf('>', i)
      if (end === -1) fail('unclosed declaration')
      i = end + 1
    } else if (text.startsWith('</', i)) {
      const end = text.indexOf('>', i)
      if (end === -1) fail('unclosed end tag')
      const name = text.slice(i + 2, end).trim()
      const open = stack.pop()
      if (open === undefined || open.name !== name) fail(`</${name}> closes ${open === undefined ? 'nothing' : `<${open.name}>`}`)
      const element: XmlElement = open!
      if (stack.length === 0) root = element
      else stack.at(-1)!.children.push(element)
      i = end + 1
    } else {
      const end = tagEnd(text, i)
      if (end === -1) fail('unclosed start tag')
      const selfClosing = text[end - 1] === '/'
      const body = text.slice(i + 1, selfClosing ? end - 1 : end)
      const name = /^[^\s/>]+/.exec(body)?.[0]
      if (name === undefined) fail('a tag with no name')
      const attrs: Record<string, string> = {}
      for (const m of body.slice(name!.length).matchAll(ATTR)) attrs[m[1]!] = decode(m[3] ?? m[4] ?? '')
      if (root !== null && stack.length === 0) fail('a second root element')
      const element = { name: name!, attrs, children: [] as Array<XmlElement | string> }
      if (selfClosing) {
        if (stack.length === 0) root = element
        else stack.at(-1)!.children.push(element)
      } else {
        stack.push(element)
      }
      i = end + 1
    }
  }
  if (stack.length > 0) fail(`<${stack.at(-1)!.name}> is never closed`)
  if (root === null) fail('no root element')
  return root!
}

/** The `>` that ends a start tag, skipping any inside quoted attribute values. */
function tagEnd(text: string, from: number): number {
  let quote: string | null = null
  for (let j = from + 1; j < text.length; j++) {
    const c = text[j]!
    if (quote !== null) { if (c === quote) quote = null } else if (c === '"' || c === '\'') quote = c
    else if (c === '>') return j
  }
  return -1
}

export function elements(node: XmlElement): XmlElement[] {
  return node.children.filter((c): c is XmlElement => typeof c !== 'string')
}

export function child(node: XmlElement, name: string): XmlElement | undefined {
  return elements(node).find(c => c.name === name)
}

export function childrenNamed(node: XmlElement, name: string): XmlElement[] {
  return elements(node).filter(c => c.name === name)
}

/** Every descendant with this name, in document order (not descending into matches). */
export function findAll(node: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = []
  const walk = (n: XmlElement) => {
    for (const c of elements(n)) {
      if (c.name === name) found.push(c)
      else walk(c)
    }
  }
  walk(node)
  return found
}

export function find(node: XmlElement, name: string): XmlElement | undefined {
  for (const c of elements(node)) {
    if (c.name === name) return c
    const deep = find(c, name)
    if (deep !== undefined) return deep
  }
  return undefined
}

/** An element being edited: the same shape as a parsed one, writable. */
export interface MutableElement {
  name: string
  attrs: Record<string, string>
  children: Array<MutableElement | string>
}

export function mutable(node: XmlElement): MutableElement {
  return node as MutableElement
}

export function el(name: string, attrs: Record<string, string> = {}, children: Array<MutableElement | string> = []): MutableElement {
  return { name, attrs, children }
}

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;')

/** The element as XML text, with the standard declaration in front when `declaration` is set. */
export function serialize(node: XmlElement, declaration = true): string {
  const write = (n: XmlElement | string): string => {
    if (typeof n === 'string') return escapeText(n)
    const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
    return n.children.length === 0 ? `<${n.name}${attrs}/>` : `<${n.name}${attrs}>${n.children.map(write).join('')}</${n.name}>`
  }
  return `${declaration ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' : ''}${write(node)}`
}

/** All text below a node, in order. */
export function textOf(node: XmlElement | string): string {
  return typeof node === 'string' ? node : node.children.map(textOf).join('')
}

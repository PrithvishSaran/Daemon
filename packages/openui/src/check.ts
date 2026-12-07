import { readFileSync } from 'node:fs'

/**
 * The openui-lang check behind `show_ui`, from what `renderer/build.mjs` ships in `lib/`: OpenUI's own
 * parser (bundled, so the host needs no OpenUI package) over the library's JSON schema, and the
 * openui-lang guide for the system prompt. A program that would draw a broken card is refused with
 * the exact problems, so the model fixes it and calls again (OpenUI Cloud's correction step, here).
 */

interface ValidationError {
  readonly component: string
  readonly path: string
  readonly message: string
  readonly statementId?: string
  readonly severity?: 'warning'
}

interface ParseResult {
  readonly root: unknown
  readonly meta: {
    readonly unresolved: readonly string[]
    readonly orphaned: readonly string[]
    readonly statementCount: number
    readonly errors: readonly ValidationError[]
  }
}

interface Parser {
  parse(input: string): ParseResult
}

const lib = (file: string) => new URL(`../lib/${file}`, import.meta.url)

const { root, schema } = JSON.parse(readFileSync(lib('schema.json'), 'utf8')) as { root: string, schema: unknown }
const { createParser } = await import(lib('lang-core.mjs').href) as { createParser: (schema: unknown, root?: string) => Parser }
const parser = createParser(schema, root)

/** The openui-lang guide (syntax, the component library, rules, worked examples) for `show_ui`'s argument. */
export const OPENUI_GUIDE = readFileSync(lib('prompt.md'), 'utf8')

export interface Checked {
  readonly statements: number
  /** What keeps the card from drawing as written; empty when it draws. */
  readonly problems: readonly string[]
}

export function checkProgram(program: string): Checked {
  const result = parser.parse(program)
  const problems = [
    ...result.root === null ? [`nothing to draw: the program must define \`root = ${root}(...)\``] : [],
    ...result.meta.errors
      .filter(error => error.severity !== 'warning')
      .map(error => `${error.statementId === undefined ? '' : `${error.statementId}: `}${error.component}${error.path === '' ? '' : ` ${error.path}`}: ${error.message}`),
    ...result.meta.unresolved.map(name => `${name} is used but never defined`),
    ...result.meta.orphaned.map(name => `${name} is defined but nothing reachable from root uses it, so it would not show`),
  ]
  return { statements: result.meta.statementCount, problems }
}

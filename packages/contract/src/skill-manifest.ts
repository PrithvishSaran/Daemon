import { parse } from 'yaml'

/** Check the fields the pinned dsh filesystem provider reads before publishing a GitHub skill. */
export function skillName(file: Buffer): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file).replaceAll('\r\n', '\n')
  const front = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  if (!front || !front[2]!.trim()) throw new Error('SKILL.md needs YAML frontmatter and instructions')
  const data = parse(front[1]!, { maxAliasCount: 0 }) as Record<string, unknown> | null
  if (!data || typeof data.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name) ||
      typeof data.description !== 'string' || !data.description.trim()) {
    throw new Error('Expected a lowercase kebab-case name and a description in SKILL.md')
  }
  if (data.name === 'daemon') throw new Error('The daemon skill is built in')
  for (const key of ['modelInvocable', 'userInvocable', 'disableModelInvocation']) {
    if (Object.hasOwn(data, key)) throw new Error('Unsupported skill field ' + key)
  }
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    if (Object.hasOwn(data, key) && (typeof data[key] === 'object' || !/^(true|false|yes|no|on|off|1|0)$/i.test(String(data[key])))) {
      throw new Error('Invalid skill field ' + key)
    }
  }
  return data.name
}

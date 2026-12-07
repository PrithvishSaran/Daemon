import { readFileSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { KernelClient } from '@daemon/core'
import { replaceOnce, unifiedDiff } from './diff.ts'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'

/**
 * `propose_edit(repo, path, old, new)` on the owner's Desk: str_replace semantics,
 * built into a patch here, then checked, stored and sent by the kernel as the request's one `result`
 * (the `.patch` attached, Apply / Discard buttons). Nothing is written to the checkout until the
 * owner presses Apply, and then by the kernel, from the exact attached bytes.
 */
export function proposeEditTool(kernel: KernelClient, current: () => CurrentMessage | undefined, editableRepos: () => readonly string[], onProposed: (triggerId: string) => void): RawTool {
  return {
    name: 'propose_edit',
    description: 'Propose a small text edit to a file in one of the owner\'s editable repositories. `old` must match exactly once. The owner gets the patch with Apply / Discard buttons; that message is your whole reply to this request.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository folder name or path, from the editable list in your rules.' },
        path: { type: 'string', description: 'File path relative to the repository root, with /.' },
        old: { type: 'string', description: 'The exact text to replace (include enough context to be unique).' },
        new: { type: 'string', description: 'The replacement text.' },
        summary: { type: 'string', description: 'One line: what the edit does.' },
      },
      required: ['repo', 'path', 'old', 'new', 'summary'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const message = current()
      if (!message) throw new Error('there is no request to answer')
      const repo = findRepo(String(args.repo), editableRepos())
      const path = String(args.path).replaceAll('\\', '/')
      const file = resolve(repo, path)
      const rel = relative(repo, file)
      if (isAbsolute(path) || rel.startsWith('..') || isAbsolute(rel)) throw new Error('the path must stay inside the repository')
      const before = readFileSync(file, 'utf8')
      const after = replaceOnce(before, String(args.old), String(args.new))
      const patch = unifiedDiff(rel.replaceAll('\\', '/'), before, after)
      const { editId } = await kernel.call('edits.propose', { triggerId: message.triggerId, repo, path: rel.replaceAll('\\', '/'), summary: String(args.summary), patch })
      onProposed(message.triggerId)
      return { proposed: true, editId, note: 'The owner has the patch with Apply / Discard buttons. Do not send another message for this request.' }
    },
  }
}

function findRepo(repo: string, editable: readonly string[]): string {
  const wanted = repo.toLowerCase()
  const match = editable.find(r => resolve(r).toLowerCase() === resolve(repo).toLowerCase() || basename(resolve(r)).toLowerCase() === wanted)
  if (!match) throw new Error(`${repo} is not an editable repository (Policy gateway.edits.editableRepos: ${editable.map(r => basename(r)).join(', ') || 'none'})`)
  return resolve(match)
}

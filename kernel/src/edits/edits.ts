import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

/**
 * Edits from chat. The Desk proposes a patch; the kernel checks it against an
 * `editableRepos` checkout, stores it, and sends it as one `result` item with the `.patch` attached
 * and Apply / Discard buttons. Apply runs `git apply` on exactly the stored bytes (sha256-checked),
 * as the owner, in this model-free process: what the owner saw attached is what gets applied.
 */

export class EditRefused extends Error {
  readonly code: 'not-owner' | 'not-editable' | 'bad-path' | 'bad-patch' | 'too-large'

  constructor(code: EditRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface EditProposal {
  readonly triggerId: string
  readonly repo: string
  readonly path: string
  readonly summary: string
  readonly patch: string
}

export interface ProposedEdit {
  readonly editId: string
  readonly threadId: string
  readonly envelopeId: string
  readonly text: string
  readonly patchPath: string
  readonly buttons: Array<{ id: string, label: string }>
}

const MAX_PATCH_BYTES = 256 * 1024
const GIT_TIMEOUT_MS = 20_000

export class Edits {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly patchDir: string
  private readonly now: () => Date

  constructor(db: DatabaseSync, ledger: Ledger, osHome: string, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.patchDir = join(osHome, 'patches')
    this.now = now
  }

  /** Validates and stores a proposal; the caller sends `text` with the patch and buttons. */
  propose(p: EditProposal, editableRepos: readonly string[]): ProposedEdit {
    const trigger = this.db.prepare('SELECT thread_id, envelope_id, sender_class FROM triggers WHERE trigger_id = ?').get(p.triggerId)
    if (!trigger || trigger.sender_class !== 'owner') throw new EditRefused('not-owner', 'only the owner can ask for edits')
    const repo = resolveRepo(p.repo, editableRepos)
    const file = checkedPath(repo, p.path)
    const bytes = Buffer.byteLength(p.patch)
    if (bytes > MAX_PATCH_BYTES) throw new EditRefused('too-large', `the patch is ${bytes} bytes; the limit is ${MAX_PATCH_BYTES}`)
    if (!p.patch.startsWith(`diff --git a/${file} b/${file}\n`)) throw new EditRefused('bad-patch', `the patch must change exactly ${file}`)

    const editId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)
    mkdirSync(this.patchDir, { recursive: true })
    const patchPath = join(this.patchDir, `edit-${editId}.patch`)
    writeFileSync(patchPath, p.patch)
    try {
      git(repo, ['apply', '--check', patchPath])
    } catch (error) {
      throw new EditRefused('bad-patch', `git apply --check failed: ${firstLine(error)}`)
    }
    this.db.prepare(`
      INSERT INTO edits (edit_id, trigger_id, thread_id, repo, path, summary, patch_path, patch_sha256, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)
    `).run(editId, p.triggerId, String(trigger.thread_id), repo, file, p.summary, patchPath, sha256(p.patch), this.now().toISOString())
    this.ledger.append({ kind: 'edit.proposed', actor: 'desk', subject: editId, data: { repo, path: file } })
    return {
      editId,
      threadId: String(trigger.thread_id),
      envelopeId: String(trigger.envelope_id),
      text: `Proposed edit to ${basename(repo)}/${file}: ${p.summary}\nThe patch is attached. Apply it to your checkout?`,
      patchPath,
      buttons: [{ id: `e:${editId}:apply`, label: 'Apply' }, { id: `e:${editId}:discard`, label: 'Discard' }],
    }
  }

  linkOutboxItem(editId: string, itemId: string): void {
    this.db.prepare('UPDATE edits SET outbox_item_id = ? WHERE edit_id = ?').run(itemId, editId)
  }

  /**
   * An Apply or Discard press. Only the owner decides, once. Returns the reply to send, or `null`
   * when the press is not about an edit.
   */
  press(buttonArgs: string, senderClass: string, actor: string): { editId: string, text: string } | 'ignored' | null {
    const m = /^e:([0-9a-f]{12}):(apply|discard)$/.exec(buttonArgs)
    if (!m) return null
    const [, editId, action] = m as unknown as [string, string, 'apply' | 'discard']
    if (senderClass !== 'owner') {
      this.ledger.append({ kind: 'edit.refused', actor, subject: editId, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    return transaction(this.db, () => {
      const edit = this.db.prepare('SELECT repo, path, patch_path, patch_sha256, state FROM edits WHERE edit_id = ?').get(editId)
      if (!edit || edit.state !== 'proposed') return 'ignored'
      const at = this.now().toISOString()
      const where = `${basename(String(edit.repo))}/${String(edit.path)}`
      if (action === 'discard') {
        this.db.prepare("UPDATE edits SET state = 'discarded', decided_at = ? WHERE edit_id = ?").run(at, editId)
        this.ledger.append({ kind: 'edit.discarded', actor, subject: editId })
        return { editId, text: `Discarded; ${where} is unchanged.` }
      }
      const patch = existsSync(String(edit.patch_path)) ? readFileSync(String(edit.patch_path), 'utf8') : ''
      let state: 'applied' | 'failed' = 'applied'
      let text = `Applied to ${where}.`
      if (sha256(patch) !== edit.patch_sha256) {
        state = 'failed'
        text = 'Not applied: the stored patch no longer matches the one I sent.'
      } else {
        try {
          git(String(edit.repo), ['apply', String(edit.patch_path)])
        } catch (error) {
          state = 'failed'
          text = `Not applied: ${firstLine(error)}`
        }
      }
      this.db.prepare('UPDATE edits SET state = ?, result = ?, decided_at = ? WHERE edit_id = ?').run(state, text, at, editId)
      this.ledger.append({ kind: `edit.${state}`, actor, subject: editId })
      return { editId, text }
    })
  }
}

/** `repo` names an `editableRepos` entry by path or folder name; nothing else is editable. */
function resolveRepo(repo: string, editableRepos: readonly string[]): string {
  // Windows paths compare case-insensitively with either slash; POSIX paths as written.
  const key = (path: string): string => (process.platform === 'win32' ? path.toLowerCase().replaceAll('/', '\\') : path).replace(/[\\/]+$/, '')
  const wanted = key(repo)
  const match = editableRepos.find((r) => {
    const configured = key(resolve(r))
    return configured === key(resolve(wanted)) || basename(configured) === wanted
  })
  if (!match) throw new EditRefused('not-editable', `${repo} is not in Policy gateway.edits.editableRepos`)
  return realpathSync(resolve(match))
}

/** A relative path inside the checkout, to an existing file, outside `.git`; returned with `/`. */
function checkedPath(repo: string, path: string): string {
  if (isAbsolute(path) || path.includes('\0')) throw new EditRefused('bad-path', 'the path must be relative to the repository')
  const full = resolve(repo, normalize(path))
  const rel = relative(repo, full)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new EditRefused('bad-path', 'the path leaves the repository')
  const posix = rel.replaceAll('\\', '/')
  if (posix === '.git' || posix.startsWith('.git/')) throw new EditRefused('bad-path', 'edits inside .git are refused')
  if (!existsSync(full) || realpathSync(full) !== full) throw new EditRefused('bad-path', `${posix} does not exist (or is a link)`)
  return posix
}

/**
 * The owner's global `core.autocrlf` would make `git apply` rewrite every line ending of the file;
 * turning it off applies the stored bytes exactly (a repository's own `.gitattributes` still holds).
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
}

function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr
  return (stderr || (error instanceof Error ? error.message : String(error))).split('\n')[0]!.slice(0, 200)
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

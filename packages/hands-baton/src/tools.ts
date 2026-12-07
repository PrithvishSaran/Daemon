import { HANDS_SHELL } from '@daemon/contract'

/**
 * The baton tools a hands-world worker sees. Each one is a POST to the kernel's
 * baton RPC with the leg's bearer; the kernel validates and stores, so the worker *proposes* and
 * never writes durable state itself. There is no tool for `passes`, and a signed contract
 * cannot be changed.
 */

export interface BatonTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>, exec: { readonly signal: AbortSignal }) => Promise<unknown>
}

export interface BatonEndpoint {
  readonly url: string
  readonly bearer: string
  readonly fetch?: typeof fetch
}

type BatonPath = 'read' | 'progress' | 'handoff' | 'contract' | 'task' | 'evidence' | 'verdict' | 'compacted' | 'flush' | 'run'

export async function call(endpoint: BatonEndpoint, path: BatonPath, body: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await (endpoint.fetch ?? fetch)(`${endpoint.url}/${path}`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${endpoint.bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const value = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as { error?: string }
  if (!response.ok) throw new Error(value.error ?? `baton call failed with HTTP ${response.status}`)
  return value
}

const json = (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
const open = { type: 'object', additionalProperties: true }

/** The contract tool takes flat criteria (no `oneOf`); this builds the kernel's `check` shape from them. */
function contractBody(args: Record<string, unknown>): unknown {
  const criteria = Array.isArray(args.criteria) ? args.criteria as Array<Record<string, unknown>> : []
  return {
    ...typeof args.init === 'string' ? { init: args.init } : {},
    criteria: criteria.map(({ id, text, kind, command, expectExit, expectOutput, timeoutSeconds, rubric, covers }) => ({
      id, text, ...covers === undefined ? {} : { covers },
      check: kind === 'command'
        ? { kind, command, ...expectExit === undefined ? {} : { expectExit }, ...expectOutput === undefined ? {} : { expectOutput }, ...timeoutSeconds === undefined ? {} : { timeoutSeconds } }
        : { kind, rubric },
    })),
  }
}

/** Planner and build-leg tools of a campaign: propose, never decide `passes`. */
function campaignTools(endpoint: BatonEndpoint): BatonTool[] {
  return [
    {
      name: 'baton_contract_propose',
      description: 'Planner leg only: propose the campaign\'s done contract before any building. Each criterion needs a check: kind "command" (a ' + HANDS_SHELL + ' command run in the working folder; it passes when its exit code equals expectExit, default 0, and its output contains expectOutput if given) or kind "rubric" (judged by the checker; use only when no command can test it). covers lists the requester\'s criteria (numbered from 0) the criterion proves; every requester criterion must be covered. A checker reviews and freezes the contract.',
      parameters: {
        type: 'object',
        properties: {
          criteria: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Short id: lowercase letters, digits, dashes.' },
                text: { type: 'string', description: 'What must be true.' },
                kind: { type: 'string', enum: ['command', 'rubric'] },
                command: { type: 'string', description: `kind command: the ${HANDS_SHELL} command to run.` },
                expectExit: { type: 'integer', description: 'kind command: the passing exit code (default 0).' },
                expectOutput: { type: 'string', description: 'kind command: text the output must contain (optional).' },
                timeoutSeconds: { type: 'integer', description: 'kind command: time limit (default 300).' },
                rubric: { type: 'string', description: 'kind rubric: how the checker judges it.' },
                covers: { type: 'array', items: { type: 'integer' }, description: 'Requester criteria (from 0) this proves.' },
              },
              required: ['id', 'text', 'kind'],
              additionalProperties: false,
            },
          },
          init: { type: 'string', description: 'A setup command every leg runs first (optional).' },
        },
        required: ['criteria'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'contract', contractBody(args), exec.signal),
    },
    {
      name: 'baton_task_add',
      description: 'Add one task to the campaign\'s ledger: small enough for one leg. Tasks start not passing; only the checker marks them passing.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What the task delivers, at most 200 characters.' },
          priority: { type: 'integer', description: '1 (first) to 5 (last); default 3.' },
          criteria: { type: 'array', items: { type: 'string' }, description: 'Contract criterion ids it serves.' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'task', args, exec.signal),
    },
    {
      name: 'baton_task_evidence',
      description: 'Record the evidence for a task you worked on: each entry a command you ran and the output you observed. This does not mark the task passing.',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'The task id, e.g. t3.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Command plus observed output, one per entry.' },
        },
        required: ['taskId', 'evidence'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'evidence', args, exec.signal),
    },
    {
      name: 'baton_run',
      description: 'Run one command criterion of the signed contract in this worktree, outside your sandbox, exactly as the checker will (' + HANDS_SHELL + ', at most 240 s). Returns the exit code, the output tail and whether it meets the criterion. Use it when your own shell cannot run a check, e.g. a test runner that starts child processes.',
      parameters: {
        type: 'object',
        properties: { criterion: { type: 'string', description: 'The contract criterion id, e.g. tests.' } },
        required: ['criterion'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'run', { criterion: args.criterion }, exec.signal),
    },
  ]
}

/** The checker's one baton tool: its verdict, judged by code in the kernel. */
function checkerTools(endpoint: BatonEndpoint): BatonTool[] {
  return [{
    name: 'checker_verdict',
    description: 'Your verdict, one item per contract criterion, as your last action. result "pass" only with a reproduction: a ' + HANDS_SHELL + ' command run in the working folder and a short piece of its output (reproductionObserved) that shows the criterion holds. Code re-runs every reproduction and decides executable criteria itself; a pass that does not reproduce counts as a fail.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string', description: 'The contract criterion id.' },
              result: { type: 'string', enum: ['pass', 'fail'] },
              evidence: { type: 'string', description: 'What you checked and saw; for a fail, what is wrong.' },
              reproductionCommand: { type: 'string', description: 'For a pass: the command that shows it.' },
              reproductionObserved: { type: 'string', description: 'For a pass: text its output contains (at most 200 characters).' },
            },
            required: ['criterion', 'result', 'evidence'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: { schema: open, render: json },
    execute: (args, exec) => {
      const items = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>> : []
      return call(endpoint, 'verdict', {
        items: items.map(({ reproductionCommand, reproductionObserved, ...item }) => ({
          ...item,
          ...typeof reproductionCommand === 'string' ? { reproduction: { command: reproductionCommand, observed: typeof reproductionObserved === 'string' ? reproductionObserved : '' } } : {},
        })),
      }, exec.signal)
    },
  }]
}

/**
 * The tools for a child's baton role: every worker gets read/progress/handoff, a campaign worker
 * also the ledger tools; a checker gets only its verdict.
 */
export function batonTools(endpoint: BatonEndpoint, role: 'worker' | 'campaign' | 'checker' = 'worker'): BatonTool[] {
  if (role === 'checker') return checkerTools(endpoint)
  return [...workerTools(endpoint), ...role === 'campaign' ? campaignTools(endpoint) : []]
}

function workerTools(endpoint: BatonEndpoint): BatonTool[] {
  return [
    {
      name: 'baton_flush',
      description: 'Save the durable facts you would lose if your context were compacted now: decisions, file paths, commands that worked, what is half-done and the next step. Replaces the previous flush; the next leg reads it.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'The facts, at most 8000 characters.' } },
        required: ['text'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'flush', { text: args.text }, exec.signal),
    },
    {
      name: 'baton_read',
      description: 'Read this Ticket\'s baton: its scope, the done criteria, unseen notes from the requester, the recent progress log and the previous handoff. Start every leg with it.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: open, render: json },
      execute: (_args, exec) => call(endpoint, 'read', {}, exec.signal),
    },
    {
      name: 'baton_progress_append',
      description: 'Append one entry to the Ticket\'s progress log: what you did, what you learned, what comes next. Append-only; keep it short.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'The entry, at most 4000 characters.' } },
        required: ['text'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'progress', { text: args.text }, exec.signal),
    },
    {
      name: 'baton_handoff',
      description: 'Your last action in a leg: say whether the work is done, should continue, or is blocked on a person, with evidence. List the inbox note ids you read in inboxSeen, and every source you could not read in unreadable (never treat an unreadable source as empty).',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['continue', 'done', 'blocked'] },
          summary: { type: 'string', description: 'What was done and the outcome, for the requester. At most 2000 characters.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Commands run with their observed output, file paths, links.' },
          next: { type: 'array', items: { type: 'string' }, description: 'What the next leg should do.' },
          blocker: { type: 'string', description: 'Why it is blocked (status blocked).' },
          humanAction: { type: 'string', description: 'One concrete question for the person (status blocked).' },
          approval: {
            type: 'object',
            description: 'Status blocked: the one outside action you need approved, e.g. action "fetch" with the URL as target.',
            properties: { action: { type: 'string', description: 'Lowercase action name, e.g. fetch, github-comment.' }, target: { type: 'string', description: 'What it acts on.' } },
            required: ['action', 'target'],
            additionalProperties: false,
          },
          inboxSeen: { type: 'array', items: { type: 'string' }, description: 'Inbox note ids you read and took into account.' },
          unreadable: { type: 'array', items: { type: 'string' }, description: 'Sources you could not read, by name.' },
        },
        required: ['status', 'summary'],
        additionalProperties: false,
      },
      output: { schema: open, render: json },
      execute: (args, exec) => call(endpoint, 'handoff', args, exec.signal),
    },
  ]
}

import { type Plan, type Pressure, WORKLOADS, judge, pressure } from './judge.ts'
import { type MachineReading, readMachine } from './read.ts'
import { contextNote, summary } from './render.ts'

/**
 * What an agent gets: the `machine_resources` tool, and a short note on the machine at the start of a
 * turn. The note repeats only when pressure changes or it has gone stale, so ordinary steps leave the
 * prompt cache untouched.
 */

const SAMPLE_TTL_MS = 15_000
const NOTE_REFRESH_MS = 30 * 60_000

interface ResourceTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>) => Promise<unknown>
}

interface PreStep {
  readonly agent: { readonly session: object }
  readonly step: number
  readonly signal: AbortSignal
}
type Decision = { kind: string, messages?: readonly unknown[] }

export interface ResourceHost {
  readonly tools: { register(tool: ResourceTool): () => void }
  on(event: 'agent/pre-step', listener: (step: PreStep, next: () => Promise<Decision>) => Promise<Decision>, options?: { prepend?: boolean }): () => void
}

const number = (description: string) => ({ type: 'number', minimum: 0, description })

/** The tool every agent gets; `read` is replaceable so tests need no real machine. */
export function machineTool(read: () => Promise<MachineReading> = readMachine): ResourceTool {
  return {
    name: 'machine_resources',
    description: 'Reads this machine right now: available RAM, CPU load, free disk and GPUs. Describe work you plan to run and it also answers whether that fits (fits, tight or too-heavy), with reasons. Call it before heavy work: large builds, containers, ML, video, or several browsers at once.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workload: { type: 'string', enum: Object.keys(WORKLOADS), description: 'A typical kind of work, when you have no measured numbers.' },
        count: { type: 'integer', minimum: 1, description: 'How many of that workload run at the same time.' },
        memoryMb: number('Peak RAM the work needs, in MB. Overrides the workload\'s typical figure.'),
        cores: number('CPU cores the work wants. Overrides the workload\'s typical figure.'),
        diskMb: number('Disk space the work will write, in MB.'),
        gpuMemoryMb: number('GPU memory the work needs, in MB.'),
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => {
      const reading = await read()
      const plan = args as Plan
      const planned = Object.values(plan).some(value => value !== undefined)
      return {
        summary: summary(reading),
        pressure: pressure(reading),
        reading,
        ...planned ? { plan: judge(reading, plan) } : {},
      }
    },
  }
}

/** Registers the tool and the context note on `host`. `makeNote` builds the host's message from the note's text. */
export function applyMachineContext(host: ResourceHost, makeNote: (text: string) => unknown, read: () => Promise<MachineReading> = readMachine): void {
  // Coalesce concurrent first steps. An explicit tool request still takes a fresh sample.
  let sample: { at: number, reading: Promise<MachineReading> } | undefined
  function recentReading(): Promise<MachineReading> {
    if (sample && Date.now() - sample.at < SAMPLE_TTL_MS) return sample.reading
    const reading = read()
    sample = { at: Date.now(), reading }
    void reading.catch(() => { if (sample?.reading === reading) sample = undefined })
    return reading
  }
  host.tools.register(machineTool(read))
  const noted = new WeakMap<object, { at: number, level: Pressure }>()
  host.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (step !== 1 || decision.kind === 'reject' || signal.aborted) return decision
    // The optional note must not block a turn when a machine probe fails.
    const reading = await recentReading().catch(() => null)
    if (!reading || signal.aborted) return decision
    const level = pressure(reading)
    const last = noted.get(agent.session)
    if (last !== undefined && last.level === level && Date.now() - last.at < NOTE_REFRESH_MS) return decision
    noted.set(agent.session, { at: Date.now(), level })
    return { ...decision, messages: [...decision.messages ?? [], makeNote(contextNote(reading))] }
  }, { prepend: true })
}

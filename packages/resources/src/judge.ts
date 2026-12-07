import type { MachineReading } from './read.ts'

/** Typical peak footprints, used when the agent names a kind of work and gives no numbers of its own. */
export const WORKLOADS = {
  'browser': { memoryMb: 450, cores: 1 },
  'node-build': { memoryMb: 1500, cores: 2 },
  'test-suite': { memoryMb: 1500, cores: 2 },
  'database': { memoryMb: 1000, cores: 1 },
  'docker-build': { memoryMb: 3000, cores: 2 },
  'rust-build': { memoryMb: 4000, cores: 4 },
  'video-encode': { memoryMb: 2000, cores: 4 },
  'ml-inference': { memoryMb: 6000, cores: 4 },
  'ml-training': { memoryMb: 12000, cores: 4 },
} as const

export type Workload = keyof typeof WORKLOADS

export interface Plan {
  readonly workload?: Workload
  /** How many run at once; multiplies a named workload's footprint. */
  readonly count?: number
  readonly memoryMb?: number
  readonly cores?: number
  readonly diskMb?: number
  readonly gpuMemoryMb?: number
}

export type Verdict = 'fits' | 'tight' | 'too-heavy'
export type Pressure = 'ok' | 'tight' | 'critical'

export interface Judgement {
  readonly verdict: Verdict
  readonly needs: { readonly memoryMb: number, readonly cores: number, readonly diskMb: number, readonly gpuMemoryMb: number }
  readonly reasons: readonly string[]
  readonly advice: string
}

const RESERVE_SHARE = 0.1
const RESERVE_MIN_MB = 512
/** Past this many runnable tasks per core a machine is queueing work rather than doing it. */
const OVERLOAD_PER_CORE = 1.5

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

/** Memory kept back for the system and daemon itself. */
export function reserveMb(reading: MachineReading): number {
  return Math.max(RESERVE_MIN_MB, Math.round(reading.memory.totalMb * RESERVE_SHARE))
}

/** How strained the machine is before any new work starts. */
export function pressure(reading: MachineReading): Pressure {
  const { availableMb, totalMb } = reading.memory
  const load = reading.cpu.loadPerCore ?? reading.cpu.busyPct / 100
  if (availableMb < Math.max(400, totalMb * 0.08) || load >= 2) return 'critical'
  if (availableMb < Math.max(1024, totalMb * 0.2) || load >= 1) return 'tight'
  return 'ok'
}

function needsOf(plan: Plan): Judgement['needs'] {
  const typical = plan.workload ? WORKLOADS[plan.workload] : undefined
  const count = Math.max(1, Math.floor(plan.count ?? 1))
  return {
    memoryMb: plan.memoryMb ?? (typical?.memoryMb ?? 0) * count,
    cores: plan.cores ?? (typical?.cores ?? 0) * count,
    diskMb: plan.diskMb ?? 0,
    gpuMemoryMb: plan.gpuMemoryMb ?? 0,
  }
}

/** Whether `plan` fits this reading. A resource the plan does not mention is not judged. */
export function judge(reading: MachineReading, plan: Plan): Judgement {
  const needs = needsOf(plan)
  const heavy: string[] = []
  const tight: string[] = []
  const { availableMb, totalMb, swapFreeMb } = reading.memory
  const spare = availableMb - reserveMb(reading)

  if (needs.memoryMb > 0) {
    if (needs.memoryMb > totalMb) heavy.push(`needs ${gb(needs.memoryMb)} of RAM, more than this machine has in total (${gb(totalMb)})`)
    else if (needs.memoryMb > availableMb) heavy.push(`needs ${gb(needs.memoryMb)} of RAM and only ${gb(availableMb)} is available`)
    else if (needs.memoryMb > spare) tight.push(`${gb(needs.memoryMb)} of RAM leaves under ${gb(reserveMb(reading))} for everything else${swapFreeMb === 0 ? ', and this machine has no swap' : ''}`)
  }
  if (needs.cores > 0) {
    const load = reading.cpu.loadPerCore ?? reading.cpu.busyPct / 100
    const after = load + needs.cores / reading.cpu.cores
    if (needs.cores > reading.cpu.cores) tight.push(`wants ${needs.cores} CPU cores and this machine has ${reading.cpu.cores}, so it will run slower than usual`)
    else if (after > OVERLOAD_PER_CORE) tight.push(`the CPU is already ${reading.cpu.busyPct}% busy, so this will queue behind other work`)
  }
  if (needs.diskMb > 0 && reading.disk !== null) {
    if (needs.diskMb > reading.disk.freeMb) heavy.push(`needs ${gb(needs.diskMb)} of disk and only ${gb(reading.disk.freeMb)} is free`)
    else if (needs.diskMb > reading.disk.freeMb * 0.8) tight.push(`would use most of the ${gb(reading.disk.freeMb)} of free disk`)
  }
  if (needs.gpuMemoryMb > 0) {
    const best = Math.max(0, ...reading.gpus.map(gpu => gpu.memoryFreeMb))
    if (reading.gpus.length === 0) heavy.push('needs a GPU and this machine has none')
    else if (needs.gpuMemoryMb > best) heavy.push(`needs ${gb(needs.gpuMemoryMb)} of GPU memory and only ${gb(best)} is free`)
  }

  if (heavy.length > 0) {
    return { verdict: 'too-heavy', needs, reasons: [...heavy, ...tight], advice: 'Do not start this as planned. Tell the owner what it needs and what this machine has, and offer a lighter way: smaller batches, fewer parallel jobs, or another machine.' }
  }
  if (tight.length > 0) {
    return { verdict: 'tight', needs, reasons: tight, advice: 'It can run, but carefully: limit parallelism, run one heavy step at a time, and mention the risk to the owner if it could disturb other work.' }
  }
  return { verdict: 'fits', needs, reasons: [], advice: 'This machine has room for it.' }
}

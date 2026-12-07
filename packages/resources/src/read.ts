import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { arch, availableParallelism, cpus, freemem, loadavg, platform, totalmem } from 'node:os'

/** One live reading of this machine. Every size is in megabytes. */
export interface MachineReading {
  readonly at: string
  readonly platform: string
  readonly arch: string
  readonly memory: {
    readonly totalMb: number
    /** What a new process can really get: reclaimable cache counts, a container's limit caps it. */
    readonly availableMb: number
    readonly swapFreeMb: number
    readonly limitedBy: 'machine' | 'cgroup'
  }
  readonly cpu: {
    readonly cores: number
    readonly model: string
    /** Share of all cores in use, 0-100. */
    readonly busyPct: number
    /** Runnable tasks per core over the last minute; null where the OS has no load average. */
    readonly loadPerCore: number | null
  }
  readonly disk: { readonly path: string, readonly freeMb: number, readonly totalMb: number } | null
  readonly gpus: readonly GpuReading[]
}

export interface GpuReading {
  readonly name: string
  readonly memoryTotalMb: number
  readonly memoryFreeMb: number
  readonly busyPct: number
}

const MB = 1_048_576
const CPU_SAMPLE_MS = 120
const GPU_TIMEOUT_MS = 1500

/** `MemAvailable` and `SwapFree` from `/proc/meminfo`, in MB; null when the kernel does not report them. */
export function parseMeminfo(text: string): { availableMb: number, swapFreeMb: number } | null {
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)
    return match ? Math.round(Number(match[1]) / 1024) : null
  }
  const availableMb = field('MemAvailable')
  return availableMb === null ? null : { availableMb, swapFreeMb: field('SwapFree') ?? 0 }
}

/** The cgroup v2 folder of this process, from `/proc/self/cgroup` (`0::/path`). */
export function cgroupPath(text: string): string | null {
  const match = /^0::(\/.*)$/m.exec(text)
  return match ? `/sys/fs/cgroup${match[1] === '/' ? '' : match[1]}` : null
}

/** A cgroup's memory room in MB, or null when it sets no limit (`max`) or cannot be read. */
export function cgroupRoomMb(max: string, current: string): { limitMb: number, roomMb: number } | null {
  const limit = Number(max.trim())
  const used = Number(current.trim())
  if (!Number.isFinite(limit) || !Number.isFinite(used) || limit <= 0) return null
  return { limitMb: Math.round(limit / MB), roomMb: Math.max(0, Math.round((limit - used) / MB)) }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function readMemory(): MachineReading['memory'] {
  const totalMb = Math.round(totalmem() / MB)
  const proc = platform() === 'linux' ? parseMeminfo(readText('/proc/meminfo') ?? '') : null
  const machine = { totalMb, availableMb: proc?.availableMb ?? Math.round(freemem() / MB), swapFreeMb: proc?.swapFreeMb ?? 0, limitedBy: 'machine' as const }
  if (platform() !== 'linux') return machine
  const dir = cgroupPath(readText('/proc/self/cgroup') ?? '')
  if (dir === null || !existsSync(`${dir}/memory.max`)) return machine
  const room = cgroupRoomMb(readText(`${dir}/memory.max`) ?? 'max', readText(`${dir}/memory.current`) ?? '0')
  if (room === null || room.roomMb >= machine.availableMb) return machine
  return { totalMb: Math.min(totalMb, room.limitMb), availableMb: room.roomMb, swapFreeMb: machine.swapFreeMb, limitedBy: 'cgroup' }
}

function cpuTimes(): { idle: number, total: number } {
  let idle = 0
  let total = 0
  for (const { times } of cpus()) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

async function readCpu(): Promise<MachineReading['cpu']> {
  const cores = availableParallelism()
  const before = cpuTimes()
  await new Promise(resolve => setTimeout(resolve, CPU_SAMPLE_MS))
  const after = cpuTimes()
  const spent = after.total - before.total
  const busyPct = spent <= 0 ? 0 : Math.round(100 * (1 - (after.idle - before.idle) / spent))
  const load = loadavg()[0] ?? 0
  return {
    cores,
    model: cpus()[0]?.model.trim() ?? 'unknown',
    busyPct: Math.min(100, Math.max(0, busyPct)),
    loadPerCore: platform() === 'win32' ? null : Math.round((load / cores) * 100) / 100,
  }
}

function readDisk(path: string): MachineReading['disk'] {
  try {
    const stat = statfsSync(path)
    return { path, freeMb: Math.round((stat.bavail * stat.bsize) / MB), totalMb: Math.round((stat.blocks * stat.bsize) / MB) }
  } catch {
    return null
  }
}

/** Rows of `nvidia-smi --format=csv,noheader,nounits`: name, total MB, free MB, busy %. */
export function parseNvidiaSmi(text: string): GpuReading[] {
  return text.split('\n').flatMap((line) => {
    const [name, total, free, busy] = line.split(',').map(cell => cell.trim())
    if (!name || total === undefined || free === undefined || busy === undefined) return []
    const row = { name, memoryTotalMb: Number(total), memoryFreeMb: Number(free), busyPct: Number(busy) }
    return Number.isFinite(row.memoryTotalMb) && Number.isFinite(row.memoryFreeMb) && Number.isFinite(row.busyPct) ? [row] : []
  })
}

/** Set once `nvidia-smi` is missing, so a machine with no GPU never spawns it again. */
let noGpuTool = false

function readGpus(): Promise<GpuReading[]> {
  if (noGpuTool) return Promise.resolve([])
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,utilization.gpu', '--format=csv,noheader,nounits'], { timeout: GPU_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') noGpuTool = true
      resolve(error ? [] : parseNvidiaSmi(String(stdout)))
    })
  })
}

/** Reads the machine now. `diskPath` is the folder the work would write to. */
export async function readMachine(diskPath: string = process.cwd()): Promise<MachineReading> {
  const [cpu, gpus] = await Promise.all([readCpu(), readGpus()])
  return { at: new Date().toISOString(), platform: platform(), arch: arch(), memory: readMemory(), cpu, disk: readDisk(diskPath), gpus }
}

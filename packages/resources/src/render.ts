import { type Pressure, pressure } from './judge.ts'
import type { MachineReading } from './read.ts'

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

const PRESSURE_WORDS: Readonly<Record<Pressure, string>> = {
  ok: 'room to work',
  tight: 'getting tight',
  critical: 'under heavy pressure',
}

/** One sentence an agent or a person can read at a glance. */
export function summary(reading: MachineReading): string {
  const { memory, cpu, disk, gpus } = reading
  const parts = [
    `${gb(memory.availableMb)} of ${gb(memory.totalMb)} RAM available${memory.limitedBy === 'cgroup' ? ' (container limit)' : ''}`,
    `${cpu.cores} CPU cores ${cpu.busyPct}% busy`,
    ...disk === null ? [] : [`${gb(disk.freeMb)} disk free`],
    gpus.length === 0 ? 'no GPU' : gpus.map(gpu => `${gpu.name} with ${gb(gpu.memoryFreeMb)} free`).join(', '),
  ]
  return `${parts.join(', ')}: ${PRESSURE_WORDS[pressure(reading)]}.`
}

/** The note added to a session's context. */
export function contextNote(reading: MachineReading): string {
  return [
    `Machine you are running on (${reading.platform} ${reading.arch}), read just now: ${summary(reading)}`,
    'Before heavy work (large builds, containers, ML, video, several browsers at once), call machine_resources with what you plan to run. If it answers too-heavy, tell the owner before starting and offer a lighter way.',
  ].join('\n')
}

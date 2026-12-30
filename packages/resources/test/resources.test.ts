import { describe, expect, it, vi } from 'vitest'
import { judge, pressure, readMachine, summary } from '../src/index.ts'
import { applyMachineContext, machineTool, type ResourceHost } from '../src/agent.ts'
import { type MachineReading, cgroupPath, cgroupRoomMb, parseMeminfo, parseNvidiaSmi } from '../src/read.ts'

const machine = (over: { availableMb?: number, totalMb?: number, busyPct?: number, loadPerCore?: number | null, cores?: number, freeMb?: number, gpus?: MachineReading['gpus'], swapFreeMb?: number } = {}): MachineReading => ({
  at: '2026-11-18T00:00:00.000Z',
  platform: 'linux',
  arch: 'x64',
  memory: { totalMb: over.totalMb ?? 8192, availableMb: over.availableMb ?? 6000, swapFreeMb: over.swapFreeMb ?? 0, limitedBy: 'machine' },
  cpu: { cores: over.cores ?? 2, model: 'test', busyPct: over.busyPct ?? 10, loadPerCore: over.loadPerCore === undefined ? 0.1 : over.loadPerCore },
  disk: { path: '/', freeMb: over.freeMb ?? 50_000, totalMb: 100_000 },
  gpus: over.gpus ?? [],
})

describe('reading the machine', () => {
  it('takes MemAvailable, not MemFree, so reclaimable cache counts as room', () => {
    expect(parseMeminfo('MemTotal: 8000000 kB\nMemFree: 300000 kB\nMemAvailable: 6291456 kB\nSwapFree: 1048576 kB\n')).toEqual({ availableMb: 6144, swapFreeMb: 1024 })
    expect(parseMeminfo('MemTotal: 8000000 kB\n')).toBeNull()
  })

  it('finds a cgroup limit and treats "max" as no limit', () => {
    expect(cgroupPath('0::/system.slice/daemonapp.service\n')).toBe('/sys/fs/cgroup/system.slice/daemonapp.service')
    expect(cgroupPath('0::/\n')).toBe('/sys/fs/cgroup')
    expect(cgroupRoomMb('max\n', '1048576\n')).toBeNull()
    expect(cgroupRoomMb('2147483648\n', '1073741824\n')).toEqual({ limitMb: 2048, roomMb: 1024 })
  })

  it('reads nvidia-smi rows and skips broken ones', () => {
    expect(parseNvidiaSmi('RTX 4090, 24564, 20000, 12\nbroken line\n')).toEqual([{ name: 'RTX 4090', memoryTotalMb: 24564, memoryFreeMb: 20000, busyPct: 12 }])
  })

  it('returns a live reading of this machine', async () => {
    const reading = await readMachine()
    expect(reading.memory.totalMb).toBeGreaterThan(0)
    expect(reading.memory.availableMb).toBeGreaterThan(0)
    expect(reading.cpu.cores).toBeGreaterThan(0)
    expect(summary(reading)).toContain('RAM available')
  })
})

describe('judging planned work', () => {
  it('passes work with room to spare', () => {
    expect(judge(machine(), { workload: 'browser' })).toMatchObject({ verdict: 'fits', needs: { memoryMb: 450, cores: 1 } })
  })

  it('multiplies a workload by how many run at once', () => {
    expect(judge(machine({ availableMb: 3000 }), { workload: 'browser', count: 8 }).verdict).toBe('too-heavy')
    expect(judge(machine(), { workload: 'browser', count: 3 }).needs).toMatchObject({ memoryMb: 1350, cores: 3 })
  })

  it('calls work too heavy when it cannot fit, and says why', () => {
    const result = judge(machine(), { workload: 'ml-training' })
    expect(result.verdict).toBe('too-heavy')
    expect(result.reasons[0]).toContain('more than this machine has in total')
    expect(result.advice).toContain('Tell the owner')
  })

  it('warns when work fits only by eating the reserve', () => {
    const result = judge(machine({ availableMb: 3200 }), { memoryMb: 3000 })
    expect(result.verdict).toBe('tight')
    expect(result.reasons[0]).toContain('no swap')
  })

  it('stays tight, not refused, when the CPU is short but the job can still finish', () => {
    expect(judge(machine({ cores: 2 }), { cores: 4 }).verdict).toBe('tight')
    expect(judge(machine({ loadPerCore: 1.4, busyPct: 90 }), { cores: 1 }).verdict).toBe('tight')
  })

  it('refuses disk and GPU needs the machine cannot meet', () => {
    expect(judge(machine({ freeMb: 100 }), { diskMb: 500 }).verdict).toBe('too-heavy')
    expect(judge(machine(), { gpuMemoryMb: 4000 }).reasons[0]).toContain('has none')
    expect(judge(machine({ gpus: [{ name: 'g', memoryTotalMb: 8000, memoryFreeMb: 1000, busyPct: 0 }] }), { gpuMemoryMb: 4000 }).verdict).toBe('too-heavy')
  })

  it('names how strained the machine already is', () => {
    expect(pressure(machine())).toBe('ok')
    expect(pressure(machine({ availableMb: 1200 }))).toBe('tight')
    expect(pressure(machine({ availableMb: 300 }))).toBe('critical')
    expect(pressure(machine({ loadPerCore: 2.5 }))).toBe('critical')
    expect(pressure(machine({ loadPerCore: null, busyPct: 100 }))).toBe('tight')
  })
})

describe('what an agent sees', () => {
  it('the tool reads the machine, and judges only when given a plan', async () => {
    const tool = machineTool(async () => machine())
    expect(await tool.execute({})).not.toHaveProperty('plan')
    expect(await tool.execute({ workload: 'ml-training' })).toMatchObject({ pressure: 'ok', plan: { verdict: 'too-heavy' } })
  })

  function rig(read: () => Promise<MachineReading>) {
    let listener!: Parameters<ResourceHost['on']>[1]
    applyMachineContext({ tools: { register: () => () => {} }, on: (_event, fn) => { listener = fn; return () => {} } }, text => ({ text }), read)
    const session = {}
    const signal = new AbortController().signal
    return async (step: number) => {
      const decision = await listener({ agent: { session }, step, signal }, async () => ({ kind: 'continue', messages: [] }))
      return decision.messages?.length ?? 0
    }
  }

  it('adds the note once per session, on a first step, and again when pressure changes', async () => {
    const clock = vi.spyOn(Date, 'now')
    try {
      let reading = machine()
      const read = vi.fn(async () => reading)
      const step = rig(read)
      expect(await step(1)).toBe(1)
      expect(await step(2)).toBe(0)
      expect(await step(1)).toBe(0)
      expect(read).toHaveBeenCalledTimes(1)
      reading = machine({ availableMb: 300 })
      clock.mockReturnValue(Date.now() + 16_000)
      expect(await step(1)).toBe(1)
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('continues without a note when sampling fails and shares the next in-flight sample', async () => {
    const read = vi.fn(async () => machine()).mockRejectedValueOnce(new Error('unavailable'))
    const step = rig(read)
    expect(await step(1)).toBe(0)
    expect(await Promise.all([step(1), step(1)])).toEqual([1, 0])
    expect(read).toHaveBeenCalledTimes(2)
  })
})

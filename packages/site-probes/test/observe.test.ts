import { describe, expect, it } from 'vitest'
import { observeSession } from '../src/observe.ts'

const call = (id: string, name: string, command: string, time: number) => ({ type: 'tool/call', time, data: { callId: id, name, arguments: JSON.stringify({ command }) } })
const result = (id: string, text: string, time: number, isError = false) => ({ type: 'tool/result', time, data: { message: { toolCallId: id, content: [{ type: 'text', text }], isError } } })

describe('reading a leg\'s outcomes', () => {
  it('keeps clean shell lines with their time, and reads limits and missing tools by fixed patterns', () => {
    const observation = observeSession([
      call('a', 'pwsh', 'pnpm run test', 1000), result('a', '# pass 12\n# fail 0', 5200),
      call('b', 'pwsh', 'node --test', 6000), result('b', 'Error: spawn EPERM\n    at ChildProcess.spawn', 6100),
      call('c', 'pwsh', 'pwsh -c "x"', 7000), result('c', "pwsh : The term 'pwsh' is not recognized as the name of a cmdlet, function, script file", 7100),
      call('d', 'pwsh', 'node --test', 8000), result('d', 'TAP version 13\nnot ok 1 - tests', 8100),
      call('e', 'write', 'notes.txt', 9000), result('e', 'Error: [sandbox: file access denied under workspace-write mode]', 9100, true),
      call('f', 'pwsh', 'git status\nrm -rf x', 9500), result('f', 'clean', 9600),
    ])
    expect(observation.commands).toEqual([{ line: 'pnpm run test', ms: 4200 }])
    expect(observation.limits.sort()).toEqual(['child-process-refused', 'write-outside-workspace'])
    expect(observation.missing).toEqual(['pwsh'])
  })
})

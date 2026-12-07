import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { expect } from 'vitest'
import type { MemoryTool } from '../src/tools.ts'

/**
 * Runs a tool as dsh does: the result must match the tool's declared output schema (dsh rejects it
 * otherwise, `INVALID_TOOL_OUTPUT`), and the model sees what `render` makes of it.
 */
export async function runTool(tool: MemoryTool, args: Record<string, unknown>): Promise<string> {
  const value = await tool.execute(args)
  expect(validateJsonSchemaValue(tool.output.schema as never, value)).toEqual([])
  return tool.output.render(args, value).map(part => part.text).join('')
}

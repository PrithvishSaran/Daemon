import { describe, expect, it } from 'vitest'
import { Activity, isStalled } from '../src/watchdog.ts'

describe('watchdog signals', () => {
  it('a stall needs silence past the limit and no second signal', () => {
    const quiet = { lastAt: 0, toolsInFlight: 0, streamsOpen: 0, now: 10_000, stallMs: 10_000 }
    expect(isStalled(quiet)).toBe(true)
    expect(isStalled({ ...quiet, now: 9_999 })).toBe(false)
    expect(isStalled({ ...quiet, toolsInFlight: 1 })).toBe(false)
    expect(isStalled({ ...quiet, streamsOpen: 1 })).toBe(false)
  })

  it('tracks tool calls from start to completion or failure, and refreshes the heartbeat on every update', () => {
    const activity = new Activity()
    activity.lastAt = 0
    activity.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'pwsh', status: 'in_progress' })
    activity.update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'read', status: 'pending' })
    expect(activity.toolsInFlight).toBe(2)
    expect(activity.lastAt).toBeGreaterThan(0)
    activity.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })
    activity.update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'in_progress' })
    expect(activity.toolsInFlight).toBe(1)
    activity.update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed' })
    expect(activity.toolsInFlight).toBe(0)
  })
})

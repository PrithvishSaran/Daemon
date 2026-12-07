import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { LEARNING_MODES } from '@daemon/contract'
import { stringify } from 'yaml'
import { type SetupContext, policyInbox } from '../context.ts'
import type { Prompter } from '../terminal.ts'

/**
 * How daemon learns at night (`learner.mode`): low, efficient, high, custom or off, written through
 * the Policy inbox like every other setup change. Custom asks for the budget and the limits.
 */

type Choice = 'off' | 'low' | 'efficient' | 'high' | 'custom'

export async function chooseLearning(ctx: SetupContext, ui: Prompter): Promise<void> {
  ui.say('Nightly learning replays daemon\'s own finished work and keeps a lesson only when the replays prove it helps. It spends your allowance.')
  const choice = await ui.choose<Choice>('How should daemon learn at night?', [
    { value: 'efficient', label: `${LEARNING_MODES.efficient.label} (recommended): ${LEARNING_MODES.efficient.blurb}` },
    { value: 'low', label: `${LEARNING_MODES.low.label}: ${LEARNING_MODES.low.blurb}` },
    { value: 'high', label: `${LEARNING_MODES.high.label}: ${LEARNING_MODES.high.blurb}` },
    { value: 'custom', label: 'Custom: your own daily budget and limits' },
    { value: 'off', label: 'Off: no nightly learning (lessons from /wrong still work)' },
  ])
  writeLearningChoice(ctx, choice === 'custom' ? await customPatch(ui) : patchFor(choice))
  ui.say(choice === 'off' ? 'Nightly learning will be off.' : `Nightly learning will run in ${choice} mode. The kernel applies it within seconds; ask daemon in chat how it learns to see it.`)
}

export function patchFor(choice: Exclude<Choice, 'custom'>): Record<string, unknown> {
  return choice === 'off' ? { learner: { enabled: false } } : { learner: { enabled: true, mode: choice } }
}

async function customPatch(ui: Prompter): Promise<Record<string, unknown>> {
  const cap = await number(ui, 'Daily learning budget in weekly-% (blank for no cap):', { min: 0.01, max: 100, blankIsNull: true })
  const seeds = await number(ui, 'Seeds per replay arm (3 or more):', { min: 3, max: 10, integer: true })
  const editBudget = await number(ui, 'Lessons tested per night:', { min: 1, max: 20, integer: true })
  const replayMinutes = await number(ui, 'Minutes per replay:', { min: 5, max: 120, integer: true })
  return { caps: { learningDailyPct: cap }, learner: { enabled: true, mode: 'custom', seeds, editBudget, replayMinutes } }
}

async function number(ui: Prompter, question: string, o: { min: number, max: number, integer?: boolean, blankIsNull?: boolean }): Promise<number | null> {
  for (;;) {
    const answer = (await ui.ask(`${question} `)).trim()
    if (answer === '' && o.blankIsNull === true) return null
    const value = Number(answer)
    if (Number.isFinite(value) && value >= o.min && value <= o.max && (o.integer !== true || Number.isInteger(value))) return value
    ui.say(`Give ${o.integer === true ? 'a whole number' : 'a number'} from ${o.min} to ${o.max}.`)
  }
}

function writeLearningChoice(ctx: SetupContext, patch: Record<string, unknown>): void {
  const inbox = policyInbox(ctx.paths)
  if (existsSync(inbox)) throw new Error(`${inbox} is still waiting for the kernel; start the kernel, then try again`)
  mkdirSync(dirname(inbox), { recursive: true })
  writeFileSync(inbox, stringify(patch))
}

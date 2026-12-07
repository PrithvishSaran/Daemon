/**
 * Example routine and watch files for model-facing tool descriptions, shared by the
 * Desk's `routine_propose` / `watch_propose` and the app's `daemon_routine_add` / `daemon_watch_add`.
 */

export const ROUTINE_EXAMPLE = [
  '---', 'id: morning-brief', 'title: Morning brief', 'timing: { kind: weekly, days: [mon, tue, wed, thu, fri], at: "07:30" }',
  'scope: Read my calendar and open Tickets and write a short brief of the day.', 'class: quick', 'deliverTo: { person: owner, severity: next }', '---',
  'Instructions for the worker, in plain words.',
].join('\n')

export const WATCH_EXAMPLE = [
  '---', 'id: daemon-suite', 'title: daemon test suite', 'site: daemon', 'timing: { kind: daily, at: "07:00" }',
  'probe: { kind: command, run: "pnpm check", timeoutSeconds: 600 }', 'expect: { exit: 0 }', 'deliver: { severity: digest }', '---',
  'Why this watch exists (for the owner; never shown to a model).',
].join('\n')

export const ROUTINE_FORMAT = 'timing kinds: daily {at}, weekly {days, at}, every {minutes ≥ 5}, cron {cron: {expression}}, at {at: ISO time}, on-watch (runs only when a watch names it in `then`).'

export const WATCH_FORMAT = [
  'probe kinds: command {run, timeoutSeconds} in a site, git {check: uncommitted-age|unpushed-age} in a site, deps in a site, http {url}, tls {host}, disk {path?}, file-age {path}, github-checks {repo, branch}.',
  'expect: exit, outputMatches, number {max|min}, changed: false, maxDays, high, critical, status, maxMs, minDays, minGb, maxHours, state. Optional then: {routine: <an on-watch routine id>, maxPerWeek}. Never use severity interrupt unless the owner asked to be woken.',
].join(' ')

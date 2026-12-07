# @daemon/presets

## Summary

daemon's pickable agent presets and how a session hands work to the right one.

| Preset | id | For |
|---|---|---|
| daemon (default) | `daemon` | Changing daemon itself (platforms, settings, routines, watches) or work that needs every tool |
| Chat | `daemon-chat` | Talk, questions, planning; answers with interactive OpenUI cards (`@daemon/openui`) and the web. No shell or files |
| Code | `daemon-code` | Building and fixing software: shell, files with `apply_patch`, plan mode, subagents, web |
| Review | `daemon-review` | Read-only review: files (no write or edit), read-only commands, findings with file and line |
| Research | `daemon-research` | Web and file research with sources. No shell, no edits |
| Ops | `daemon-ops` | Machines and services, plus daemon's routines and watches; asks before changing anything |
| Batch | `daemon-batch` | dsh's `ptc` with daemon's persona: Code that writes scripts calling its tools in batches |
| Terminal | `daemon-terminal` | dsh's `minimal`: persistent shell sessions only (files and edits through the shell), lean prompt |
| Builder | `daemon-builder` | dsh's `cordis`: `tool-cordis` and dsh's authoring skills, for dsh and daemon plugins, presets and skills |

| Part | File | What it does |
|---|---|---|
| Catalog | `src/catalog.ts` | The nine presets (name, picker line, a few words on what each is for, what it cannot do, and its `reach`: which of daemon's tool families its bundle row mounts) and the ones kept out of the picker |
| Guide `@daemon/presets/guide` | `src/guide-plugin.ts`, `src/guide.ts` | In each preset with `config.preset`: the capability map as one system-prompt section, and the `suggest_preset` tool (`preset`, `reason`, `task`) for a task this one cannot do |
| Capability map | `src/capabilities.ts` | Sent on every turn, written for tokens (about 550 words, 750 on the daemon preset): what daemon is, the presets, every capability as "need → route" (the tool where this preset mounts it, otherwise what it is called and which preset has it, so nothing drops out), background memory and the rules. Detail (commands, file formats, every setting, plugin-building rules) stays in the on-demand `daemon` skill (`packages/console/skills/daemon/SKILL.md`). The test derives each preset's `reach` from `packages/bundle/cordis.patch.yml`, so the map cannot name a tool its preset lacks |
| Host row `daemon-presets` | `src/plugin.ts` | Keeps the picker to the nine: the registry's remote `list` leaves out dsh's web presets (`standard`, `ptc`, `minimal`, `cordis`) and daemon's internal lanes (Desk, Router, memory, memory ask, reflect), which stay registered |
| Browser half | `lib/client.js` | The suggestion card under the reply (`conversation.chat.turnTail`): the reason, the task, and "Open in <preset>", which opens a new chat in the current workspace on that preset with the task in the composer |

The presets themselves are rows in `packages/bundle/cordis.patch.yml`; `packages/bundle/test/presets.test.ts`
keeps them in step with the catalog and checks each preset's tool limits.

## Known limitations

- dsh fixes a chat's preset at its first turn, so a suggestion opens a new chat; the owner sends the
  task there.
- dsh has no "hidden" flag on a preset. The picker filter wraps the registry's remote `list` on this
  host; if dsh ever dispatches that call differently, the hidden rows show again (nothing else breaks).
- Review keeps a shell for `git diff` and tests; it is read-only by its tools for files and by its
  instructions for commands.

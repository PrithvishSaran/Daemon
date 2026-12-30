<p align="center">
  <img src="docs/images/logo.svg" width="112" height="112" alt="daemon logo">
</p>

<h1 align="center">daemon</h1>

<p align="center">
  <strong>An always-on, self-improving, all-purpose agent OS that works as your IT department.</strong><br>
  Built for long-running jobs: it watches your servers, sites and tests, works through tasks for hours
  on a locked-down worker account, and learns from every correction. Nine chat modes, from Chat and
  Code to Research and Ops. On your server or PC.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-e9e6df?style=flat-square&labelColor=0b0b0a" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/runs%20on-Windows%20%7C%20Linux-e9e6df?style=flat-square&labelColor=0b0b0a" alt="Runs on Windows and Linux">
  <img src="https://img.shields.io/badge/node-24-e9e6df?style=flat-square&labelColor=0b0b0a" alt="Node 24">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/built%20on-DeepSeek%20Harness-e9e6df?style=flat-square&labelColor=0b0b0a" alt="Built on DeepSeek Harness"></a>
</p>

<p align="center">
  <a href="https://prithvishsaran.github.io/Daemon/">Site</a> ·
  <a href="https://prithvishsaran.github.io/Daemon/guide/">How it works</a> ·
  <a href="#install">Install</a> ·
  <a href="#everyday-commands">Commands</a> ·
  <a href="#use-a-skill-from-github">Skills</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="docs/images/demo.gif" width="900" alt="daemon in under a minute: the home screen, then it remembers you in a new chat, takes messages from chat platforms, has nine chat modes, runs a big job as a campaign with a checker, watches itself, and installs with one command">
</p>

daemon is built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).
It runs on your server or your PC as a background service. Reach it from its web app and from
Telegram, Discord, Slack, email and GitHub.

## What it does

- **Runs in the background.** A supervisor starts the kernel, the dsh host and the worker, and restarts
  any that stop (backoff from 5 s to 5 min). `daemon autostart on` starts it when you log in. Routines
  run on their schedule, and watches check things by code, telling you once when something fails and
  again when it recovers.
- **Remembers you.** It learns about you in the background from your chats, with secrets redacted.
  `/remember` pins a fact, `/forget` removes one, and a night review (03:30 by default) updates what it
  knows.
- **Edits itself, with your approval.** Changes to its own settings and patches to its code arrive as
  cards with Apply and Discard. "Draft a fix" works on a copy of daemon's own code and lists every changed
  and sensitive file before anything lands.
- **Improves itself.** Say `/wrong`, give a thumbs down or `/teach` a rule: daemon drafts a lesson, and
  once you keep it the house rule runs on trial. With nightly learning on, finished work becomes skills,
  admitted only after replays and gates (02:30 by default). Evolve, off by default, searches for better
  skills against held-out replays behind its own safety gate.
- **Does real work.** Background tasks run on a worker and a separate checker signs them off. You follow
  them in the app's Runs page, in the worker's own words, and download the files they made. Work runs on
  the server or on a PC linked to it.
- **One agent, nine chat modes.** Pick a mode per chat; each one has only the tools its job needs, and a
  mode that cannot do a task offers to open it in the one that can.

  | Mode | For |
  |---|---|
  | **daemon** | Changing daemon itself, or work that needs every tool |
  | **Chat** | Talk, questions and planning, answered with interactive cards and the web |
  | **Code** | Building and fixing software: shell, files, plans, subagents |
  | **Review** | Read-only review with findings by file and line |
  | **Research** | Web and file research with sources |
  | **Ops** | Machines and services, routines and watches; asks before changing anything |
  | **Batch** | Code that writes scripts calling its tools in batches |
  | **Terminal** | Persistent shell sessions with a lean prompt |
  | **Builder** | Plugins, modes and skills for daemon itself |

- **Keeps to a budget.** Model use is counted in weekly-% of your subscription allowance; caps are
  optional.

The web app's pages: Overview, Inbox, Runs, Activity, Learning, Automations, Browser and Computer.

<table>
  <tr>
    <td width="33%"><img src="docs/images/automations.png" alt="The Automations page: a weekday routine, an open incident, and nine built-in checks daemon runs on itself"></td>
    <td width="33%"><img src="docs/images/learning.png" alt="The Learning page: facts daemon learned about you from your chats, and the nightly learning setting"></td>
    <td width="33%"><img src="docs/images/browser.png" alt="The Browser page: daemon's own browser open on a page, which you can watch and take over"></td>
  </tr>
  <tr>
    <td align="center"><b>Automations</b>: routines, watches and the checks daemon runs on itself</td>
    <td align="center"><b>Learning</b>: what daemon knows about you, and where each fact came from</td>
    <td align="center"><b>Browser</b>: its own browser, which you can watch and take over</td>
  </tr>
</table>

## Install

One command. Nothing to install first: no git, no Node, no build. It downloads the newest release,
checks its SHA-256, and fetches Node 24 into daemon's own folder if yours is older.

Windows (PowerShell):

```powershell
irm https://github.com/PrithvishSaran/daemon/releases/latest/download/get.ps1 | iex
```

Linux:

```sh
curl -fsSL https://github.com/PrithvishSaran/daemon/releases/latest/download/get.sh | sh
```

Then, in a new terminal:

```sh
daemon setup     # sign in to a model: ChatGPT/Codex, Claude, OpenRouter, Copilot, or any API key
daemon start     # prints the link to open the app
```

Run the same command again, or `daemon update`, to update. daemon goes to `%LOCALAPPDATA%\daemon` on
Windows and `~/.local/share/daemon` on Linux (`DAEMON_PREFIX` picks another folder):

```
daemon/              <- the install folder
  daemon/            <- daemon itself
  deepseek-harness/  <- DeepSeek Harness at the tested commit, with daemon's patches, already built
  .tools/            <- Node and pnpm, when the installer fetched them
```

On a Linux server with no desktop, daemon's private browser also needs Chromium's system libraries,
once: `sudo npx playwright install-deps chromium`.

### From source (for contributors)

You need git. The installer clones the pinned DeepSeek Harness, applies `harness/patches` and builds it
(several minutes). Pick a short folder: on Windows, deep paths hit the 260-character limit.

```powershell
git clone https://github.com/PrithvishSaran/daemon C:\daemon\daemon
powershell -ExecutionPolicy Bypass -File C:\daemon\daemon\install.ps1
```

```sh
git clone https://github.com/PrithvishSaran/daemon ~/daemon/daemon && ~/daemon/daemon/install.sh
```

A source install updates with `daemon update` (a fast-forward of its branch).

### Making a release

Push a tag `v*`. `.github/workflows/release.yml` runs `daemon dev pack`, which writes `daemon.tar.gz`,
its `.sha256`, `release.json` and the two `get` scripts. It then installs that archive on fresh Ubuntu
and Windows runners with `get.sh` / `get.ps1` and starts daemon on each, and only then publishes the
GitHub release. One archive serves both systems: the harness build output is the same everywhere, and
each machine's native packages come from npm at install.

## Everyday commands

| Command | What it does |
|---|---|
| `daemon start` / `stop` / `restart` | Run daemon in the background |
| `daemon status` | What is running, and the app's link |
| `daemon open` | Open the app in your browser |
| `daemon setup` | Model sign-ins, chat platforms, who you are |
| `daemon update` | Install the newest release (or pull, for a source install) and restart; your data is kept |
| `daemon autostart on` | Start daemon when you log in (no admin rights needed) |
| `daemon doctor` | Check the install; each gap comes with the command that fixes it |

## Use a skill from GitHub

*In versions after v0.1.0, or from source.*

In a **daemon** or **Ops** chat, paste a public GitHub link and ask to preview the skill. Review
the pinned source and the file list before asking to install it. The chat tool uses the app's usual
approval settings. Full access allows changes without a separate approval prompt.

From the CLI, preview a repository, a skill folder, or a link to its `SKILL.md` file.

```sh
daemon skill install "https://github.com/OWNER/REPO/tree/main/skills/NAME" --dry-run
```

The preview prints a commit-pinned link. Use that link for the install.

```sh
daemon skill install "PINNED_URL"
```

Open a new **daemon**, **Code**, **Review**, **Ops**, **Batch** or **Builder** chat and name the
skill. Its invocation settings still apply. **Chat**, **Research**, **Terminal** and the messaging
Desk lack the skill tool. Background workers have separate homes. The messaging command `/skills`
shows the learned library, which is separate from these installed files.

- Choose one directory containing a UTF-8 `SKILL.md` with YAML fields `name` (lowercase kebab-case)
  and `description`, followed by instructions. For a collection, use the specific folder link.
  Use a commit link for branches with slashes in their names.
- The installer copies that directory, including references, assets and scripts, under
  `$DAEMON_HOME/skills/<name>` (default `~/.daemon/skills/<name>`). It checks downloaded files
  against the GitHub tree. It runs no downloaded scripts and installs no tools or dependencies.
  Review third-party instructions and code before use. A matching hash establishes file identity only.
- Each import accepts up to 128 regular files, 16 MiB total, and a 256 KiB manifest. Links,
  submodules, private repositories and incomplete GitHub trees are unsupported.
  An existing destination or same-name flat Markdown file stops the install. To disable or replace
  an import, move its directory outside the skills folder and start a new chat.
- A plugin, MCP server, model-specific hook or external service may require its own setup.

## Your data

Everything daemon knows lives in **`~/.daemon`** (set `DAEMON_HOME` to move it): chats, memory,
settings, routines, the database. Model sign-ins live in the credential store you choose in
`daemon setup` (`~/.daemon/.credentials.yaml`, or the one your own dsh uses, `~/.dsh/.credentials.yaml`).

`daemon install` and `daemon update` only ever add files that are missing there; they never replace
your settings or sign-ins. `daemon update` copies the database to `~/.daemon/backups/pre-update-*`
before new code runs. Deleting the install folder leaves your data in place, and a fresh install into
the same folder picks it up again.

## Develop

daemon is TypeScript run directly by Node's type stripping: no build step. Write erasable syntax only
and import with `.ts` extensions.

```sh
pnpm install
pnpm check        # tsc --noEmit (strict; also the lint) + vitest
```

A harness checkout the installer did not create is yours: `daemon install` uses it as it is and never
fetches, resets or rebuilds it. To ship harness changes, commit them in your checkout and run
`daemon dev export-harness` (add `--pin <upstream commit>` after rebasing onto a newer upstream); commit
the rewritten `harness/patches` with your daemon change.

| Path | What it is | Runs as |
|---|---|---|
| `installer/` | The `daemon` command: install, update, start/stop, autostart | plain Node program |
| `harness/` | The pinned upstream harness commit and daemon's patches on top of it | data |
| `packages/contract` | The kernel's public contract: paths, RPC framing and handshake, method and Policy schemas | library |
| `kernel/` | Model-free process, the **only** writer of `os.db` | plain Node program |
| `packages/core` | Host side: kernel RPC client, read-only `os.db` handle, message-source declarations | library (dsh host) |
| `supervisor/` | Starts the kernel, then the dsh host; health, restart, STOP file, logs | plain Node program |
| `packages/bundle` | The dsh bundle and the `daemon` profile template | dsh bundle |
| `packages/setup` | `daemon setup` | CLI |

The engineering docs for each component (what it owns, how to use it, what a model sees of it, and
its known limits) are in [`docs/`](docs/README.md).
The design and research documents daemon was built from (architecture, memory, self-improvement,
security, every decision and the implementation plan) are in [`docs/design/`](docs/design/00-README.md).

### Rules

- One writer: only `kernel/` opens `os.db` read-write. Everything else uses kernel RPC or a
  read-only handle; `kernel/test/single-writer.test.ts` fails the suite otherwise.
- Every tunable lives in a Policy revision, never in code.
- Budgets are in weekly-% of the subscription allowance, never raw tokens or dollars.
- The harness is never edited in place by daemon's code: changes to it travel as `harness/patches`.

## License and responsibility

daemon is released under the [MIT License](LICENSE): use it, change it, and run or deploy your own
version, privately or commercially, as long as the license text travels with it. It comes **as is,
with no warranty**, and the authors are not liable for how it is used.

When you run daemon, you run it with your own model sign-ins, API keys, bot tokens and servers. What
your install does with them, what it costs you, and what your agents do on your machines and accounts
is your responsibility, not the daemon project's. Keep your keys in daemon's credential store, never in
this repository or in an issue.

daemon is built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), MIT licensed by
DeepSeek; release archives include its license file.

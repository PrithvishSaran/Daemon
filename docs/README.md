# daemon engineering docs

One page per component: what it owns, how to use it, what a model sees of it, and its known limits.
Code paths in each page are relative to that component's folder (shown in the second column).

## Core

| Doc | Folder | What it is |
|---|---|---|
| [Kernel](core/kernel.md) | `kernel/` | The model-free process and the only writer of `os.db` |
| [Supervisor](core/supervisor.md) | `supervisor/` | Starts and restarts everything else; logs and `state.json` |
| [Contract](core/contract.md) | `packages/contract` | Paths, RPC framing and handshake, every method and the Policy schema |
| [Host core](core/host-core.md) | `packages/core` | The kernel client and read-only `os.db` handle used inside the dsh host |
| [Bundle](core/bundle.md) | `packages/bundle` | The dsh bundle and the `daemon` profile it installs |
| [Setup](core/setup.md) | `packages/setup` | `daemon setup`: model sign-ins, chat platforms, the owner |
| [Console](core/console.md) | `packages/console` | daemon inside its app: Settings > Daemon, the sidebar pages, the agent tools |

## Agents

| Doc | Folder | What it is |
|---|---|---|
| [Desk](agents/desk.md) | `packages/desk` | The conversation lane: one session per chat burst, replies through the outbox |
| [Router](agents/router.md) | `packages/router` | Judges group messages against the owner's rules |
| [Gateway (host side)](agents/gateway.md) | `packages/gateway` | Approval and question answerers, host chat commands |
| [Memory](agents/memory.md) | `packages/memory` | Recall, the trust filter and the owner's memory tools |
| [Presets](agents/presets.md) | `packages/presets` | The nine pickable agent presets |
| [OpenUI cards](agents/openui.md) | `packages/openui` | Interactive cards in the app's chat |
| [Step guard](agents/step-guard.md) | `packages/step-guard` | Stops a runaway model reply |
| [Office](agents/office.md) | `packages/office` | Word, Excel and PowerPoint files |
| [Models](agents/models.md) | `packages/models` | Keeps the model picker equal to what the signed-in ChatGPT account offers |

## Work

| Doc | Folder | What it is |
|---|---|---|
| [Relay](work/relay.md) | `packages/relay` | Runs Tickets as legs in the hands world |
| [Hands daemon](work/hands-daemon.md) | `hands-daemon/` | The worker account, its daemon, and the boot audit |
| [Hands baton](work/hands-baton.md) | `packages/hands-baton` | The baton tools a worker sees |
| [Broker](work/broker.md) | `packages/broker` | The model broker: workers never hold the real grant |
| [Budget](work/budget.md) | `packages/budget` | The weekly-% quota unit and how it is learned |

## Machines and browser

| Doc | Folder | What it is |
|---|---|---|
| [Site link](machines/site-link.md) | `site-link/` | What runs on a linked machine |
| [Link](machines/link.md) | `packages/link` | The wire between a brain and its sites |
| [Site probes](machines/site-probes.md) | `packages/site-probes` | Read-only measurements of a folder |
| [Resources](machines/resources.md) | `packages/resources` | RAM, CPU, disk and GPU, and whether a job fits |
| [Browser](machines/browser.md) | `packages/browser` | Every browser agents use, and the rules around them |

## Chat platforms

| Doc | Folder | What it is |
|---|---|---|
| [Telegram](channels/telegram.md) | `packages/adapter-telegram` | Bot API long polling |
| [Discord](channels/discord.md) | `packages/adapter-discord` | The Gateway WebSocket |

## Design docs

The design and research documents daemon was built from are in [`design/`](design/00-README.md):
requirements, architecture, memory, self-improvement, security, the implementation plan, every
decision and the questions behind it.

| Doc | What it covers |
|---|---|
| [00](design/00-README.md) | Index, build status and what changed during the build |
| [01](design/01-requirements.md) | Requirements |
| [02](design/02-architecture.md) | System architecture |
| [03](design/03-gateway.md) | Gateway |
| [04](design/04-attention-and-routing.md) | Attention and routing |
| [05](design/05-relay-runtime.md) | Relay runtime |
| [06](design/06-memory.md) | Memory |
| [07](design/07-self-improvement.md) | Self-improvement (the Ratchet Loop on dsh) |
| [08](design/08-data-model.md) | Data model |
| [09](design/09-security-and-trust.md) | Security and trust |
| [10](design/10-operations.md) | Operations |
| [11](design/11-dsh-integration-map.md) | dsh integration map |
| [12](design/12-implementation-plan.md) | Implementation plan |
| [13](design/13-decisions.md) | Decision log |
| [15](design/15-sources.md) | Sources |
| [16](design/16-short-loop.md) | The short loop |
| [17](design/17-service-desk.md) | The service desk |
| [18](design/18-one-brain-many-machines.md) | One brain, many machines |
| [19](design/19-reach.md) | Reach: a hosted brain works live in the owner's PC |

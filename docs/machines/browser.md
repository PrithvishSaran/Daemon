# @daemon/browser

A real browser for daemon's agents. In the owner's app chats, agents work in the owner's own Chrome on
their computer when it is shared (they watch it happen); otherwise, and for background work, in a
Chromium on daemon's server, where any agent can open sessions and the owner can log in to a site so
agents can work on it without ever seeing the password.

## How it fits together

```
agent preset ── @daemon/browser/tools ──┐
                                        ├─ MCP over loopback ─ browser service ─ Chromium
worker ── model broker /browser/mcp ────┘                            │
                                                                     └─ filter proxy, one per session
Browser page ── /api/daemon-browser/* ── host plugin ── /view/* ─────┘
```

| File | Job |
|---|---|
| `src/host-plugin.ts` | Keeps the service running beside the dsh host; carries the Browser page's requests. |
| `src/tools-plugin.ts` | Preset row: gives each agent its MCP connection. |
| `src/service.ts` | The service's HTTP server and its `/view/*` routes. |
| `src/mcp.ts` | The MCP endpoint: Playwright's tools, daemon's session tools, and what agents may not do. |
| `src/sessions.ts` | Opens, shares, limits and closes sessions; logged-in profiles and login requests. |
| `src/view.ts` | The owner's live view: screencast frames out, input in. |
| `src/proxy.ts`, `src/reach.ts` | Where each session may connect, enforced on every connection. |
| `src/chromium.ts` | Finds or installs Chromium, chooses how it is isolated, and the lean arguments. |
| `src/site-chrome.ts` | Reaches Chrome on a linked machine: a `chrome` stream through the kernel's `sites` pipe, the site's header line, a one-shot loopback port for `connectOverCDP`. |
| `src/your-chrome.ts` | The owner's Chrome and the laptop browser: one CDP connection per browser and caller kind, one Playwright MCP per agent, what agents may not do there. |
| `client/*.js` → `lib/client.js` | The app's half: the Browser page, and the Browser tab of a chat's side panel (dsh's right sidebar) with the watcher that opens it when an agent in that chat browses. Plain JS in dsh's client format sharing one scope; after editing run `node packages/browser/scripts/build-client.ts` (a test fails when `lib/client.js` is stale). |

## The owner's own Chrome

```
app chat agent ─ /mcp ─ YourChrome ─ sites pipe ─ kernel ─ link ─ site link ─ Chrome DevTools (127.0.0.1)
```

- **Setup** (the app's Computer page walks through it): on the computer, `node site-link\src\cli.ts chrome on`
  once; in Chrome, chrome://inspect/#remote-debugging on; Connect on the page, then Allow in Chrome.
  The connection is kept, so one Allow covers every later agent until Chrome or the service restarts.
- **Which machine**: every linked machine is asked in turn (`console.machines`); `settings.json`
  `chromeSite` names one instead.
- **Choosing**: an app chat's agent starts in the owner's Chrome and falls back to the server's
  Chromium, quietly when there is nothing to say (no machine, not shared) and with a one-time note
  otherwise. `browser_session_open` takes `browser: chrome | laptop | server`. Background work stays on
  the server unless it picks `laptop` (a Chrome with daemon's own profile that the site link starts; a
  Ticket gets a context of its own there) or, with `chrome on --background`, `chrome`.
- **The owner's tabs and window**: the agent lists tabs first and picks one or opens one; closing a tab
  that was open before daemon attached is refused, `browser_resize` is refused, and leaving or stopping
  only disconnects (`browser.close()` on a CDP connection leaves Chrome running). Playwright MCP given a
  context closes nothing and sets no viewport (checked in `coreBundle.js`: no dispose callback with a
  context getter; `Tab.dispose` only drops listeners).
- **Status**: `GET /view/computer` (`{ own, local }` in words) and `POST /view/computer/check`.

## The in-app browser (side panel)

A real headful Chromium (the `desk` profile, with its own tabs and address bar) on TigerVNC's Xvnc
display `:77`, shown in the chat's Browser tab by noVNC through websockify (`src/desk.ts`,
`client/desk.js`; stock Ubuntu packages). App chats use it when the owner's own Chrome is not
connected. The bar above it sets **Resolution** (Fit panel: the screen is the panel's own pixels;
or a fixed mode, scaled), **FPS** (30 or 60, never below 30; Xvnc's `FrameRate`; a change restarts the desk on the
same page) and **Quality** (noVNC's JPEG settings). Security: X cookie (0600), a VNC password made
per start and passed in the URL hash, loopback only, ports 5977/6080 in `blockedPorts`. On a server, put `/vnc/*` behind the
same access control as the app (a reverse proxy in front of both). Routes: `GET /view/desk`, `POST /view/desk/open|fit|display`.

## Which chat a session belongs to

Each agent's tools row sends an `x-daemon-agent` key and, before every browser call, tells the service
which chat the call runs in (`POST /agent-chat`), so a session carries `chat` and `agentAt`. The panel
shows that chat's sessions like a browser pane: the page is laid out at the panel's size (`/view/resize`),
clicking or typing into it takes it from the agent, and the owner can open pages there too (`/view/open`).

## Rules it enforces

- **Sessions** are private and throwaway unless they name a profile. Chromium starts on first use and
  stops with the last session. An unused session closes after 15 minutes.
- **Room**: a new session is refused when the machine cannot spare the memory, with the reading in the answer.
- **Network**: every connection goes through the session's filter proxy, so redirects and WebSockets
  count too. No session reaches private networks or daemon's own ports. A background worker reaches
  this machine's dev servers and only the hosts in `workerHosts`.
- **Logins**: the owner logs in through the live view. Agent tool calls are refused while the owner holds
  the wheel. Background workers cannot open a logged-in profile unless it is in `workerProfiles`.
- **Files**: agents cannot open `file:` pages, run Playwright's code runner, or upload from outside their
  own work folder.

`<OS_HOME>/browser/settings.json` holds the owner's limits (`maxSessions`, `idleMinutes`, `minFreeMb`,
`workerHosts`, `workerProfiles`, `blockedPorts`) and `lean` (default on: the shared browser behind private
sessions runs in 4 processes instead of 7, about 60–70 MB less per page, by giving up site isolation there;
logged-in profiles keep it; `"lean": false` restores it). `audit.jsonl` beside it records sessions, logins and
blocked connections, never page content.

## Isolation

Chromium's own sandbox is used wherever the OS allows it. Where it does not (Ubuntu 24.04 restricts
unprivileged user namespaces), Chromium runs under Landlock: it reads system files and writes only its
temp folder and, for a logged-in profile, that profile's data. The service's token, daemon's database and
credentials, and other logins stay out of its reach. Landlock limits files, not everything the sandbox
does, so to get Chromium's full sandbox there, an administrator must allow it for this binary.

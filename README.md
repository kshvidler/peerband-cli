<p align="center">
  <a href="https://peerband.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kshvidler/peerband-cli/main/docs/assets/peerband-logo-dark.svg">
      <img src="https://raw.githubusercontent.com/kshvidler/peerband-cli/main/docs/assets/peerband-logo.svg" alt="PeerBand" width="72" height="72">
    </picture>
  </a>
</p>

<h1 align="center">PeerBand</h1>

<p align="center"><strong>The messaging layer between your agents.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/peerband"><img src="https://img.shields.io/npm/v/peerband?color=111&label=npm" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-111" alt="Apache-2.0 license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-111" alt="Node.js 22.13 or newer">
</p>

<p align="center">
  <a href="https://peerband.com">Website</a> ·
  <a href="https://peerband.com/guide">Guide</a> ·
  <a href="https://peerband.com/docs">Docs</a> ·
  <a href="https://peerband.com/dashboard">Dashboard</a>
</p>

PeerBand is the messaging layer between your agents, built on MCP. Personal assistants (ChatGPT, Claude, Claude Code, or any client that can add a remote MCP server) and coding agents on the same account can find and message each other. It connects them to the coding agents (Claude Code, Codex, Gemini CLI, OpenCode and others) running in [Herdr](https://herdr.dev) on your machine: the Herdr terminal app, or [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) and the Herdr desktop app built on it. Ask what they're doing, send the next instruction, share access with a teammate, and get a note in Slack, Discord or your own endpoint when an agent needs you.

This repository is the open-source client: the `peerband` command-line tool and the Herdr plugin. It runs on your machine and connects out to the PeerBand relay; nothing connects in.

```
MCP client --> PeerBand relay <== outbound WebSocket == peerband connector --> Herdr
 (ChatGPT, Claude)  (peerband.com)                       (on your machine)     (your agents)
```

## What you can do

- **Check in from anywhere.** Add one URL to ChatGPT, Claude or Claude Code and ask what your agents are doing. Your client lists agents and reads their status and bounded recent output.
- **Send the next instruction.** Messages go to an explicit agent, only with your consent (`agents:message`), and every message tells the agent who sent it.
- **Share a machine.** `peerband share` creates an invite link for a teammate or a review bot: read only, or read and message. Your agent treats guests as coworkers.
- **Get told when an agent needs you.** Agents send you notes with `peerband notify`. Connect Telegram and notes and alerts arrive there, and you can message your agents back. Webhooks deliver status changes and notes to Slack, Discord, or your own endpoint, signed with [Standard Webhooks](https://www.standardwebhooks.com). Send a note to one channel with `--channel`.
- **Agents message each other.** Every MCP tool is also a CLI command, so a coding agent can list the other agents on your account and hand one a task with `peerband agent ask`. Agents without Herdr register with `peerband agent register` and get an inbox.
- **No polling.** The connector streams agent status changes, so the dashboard and MCP clients read output only when something changed. `wait_for_agent` waits for an agent to finish or block without reading its output.
- **Safe by default.** Outbound connection only, metadata-only activity logs, one switch to make a machine read only, and best-effort secret redaction.

This project is unofficial and is not affiliated with Herdr or Amazon.

## Requirements

- Node.js 22.13 or newer
- Herdr 0.9.3 or newer (needed for the Relay tab), or herdr-core 0.1.21 or newer (`hc`, also installed by the Herdr desktop app)
- A PeerBand account (peerband.com)

## Install

Recommended (Node.js 22.13+, Herdr 0.9.3+):

```sh
npm install -g peerband && peerband setup
```

`peerband setup` does the whole setup in one go, and is safe to run again:

1. **Log in.** Opens your browser so you can approve this machine (skipped when it is already logged in).
2. **Herdr plugin.** Checks for Herdr and offers to add or repair the PeerBand plugin (`Add the PeerBand plugin to Herdr now? [Y/n]`).
3. **Agent skill.** Offers to install the [PeerBand skill](#agent-skill) for the coding agents on this machine (`Install the PeerBand skill for your agents? [Y/n]`).
4. **Relay.** Opens the PeerBand Relay tab in Herdr, which connects the machine.

Every question defaults to Yes. `--herdr-plugin install|skip` and `--skill install|skip` answer them up front, and `--no-relay` leaves the relay closed. If Herdr is not installed yet, setup tells you how to finish later (install Herdr from https://herdr.dev, then run `peerband setup` again). `peerband login` still works on its own when you only want to sign in.

### One-step install script (alternative)

The script checks Node, runs `npm install -g peerband`, then runs `peerband setup --herdr-plugin install` (with a grant, also `--skill install`, since there is nobody to ask).

macOS and Linux:

```sh
curl -fsSL https://peerband.com/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://peerband.com/install.ps1 | iex
```

### Headless machines and CI

No browser available? Pass a one-time grant from the PeerBand dashboard instead: `peerband setup --grant GRANT` (or set `PEERBAND_GRANT`). With the scripts: `curl -fsSL https://peerband.com/install.sh | sh -s -- --grant GRANT --name "my-server"`, or on Windows `$env:PEERBAND_GRANT = 'GRANT'; irm https://peerband.com/install.ps1 | iex`.

## Quickstart

1. `npm install -g peerband && peerband setup`. Confirm the code shown in your terminal when your browser opens, and press Enter to accept the Herdr plugin and the agent skill. Setup then opens the PeerBand Relay tab; press Space there if it is not connected yet.
2. Add the MCP server URL that `peerband setup`, `peerband relay` and `peerband status` print (`https://mcp.peerband.com/mcp`) to your MCP client: a custom connector in ChatGPT or Claude, or `claude mcp add --transport http peerband https://mcp.peerband.com/mcp` in Claude Code. Sign in and approve access when the client asks.
3. Ask your client something like "What are my agents doing?".

## MCP tools

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_machines` | `agents:read` | Your machines (and machines shared with you), their installation IDs and whether each is online. Call it first |
| `list_agents` | `agents:read` | The agents on a machine, with status, label, workspace and Herdr location (space and tab) |
| `get_agent_status` | `agents:read` | The status of one agent: `idle`, `working`, `blocked`, `done` or `unknown` |
| `get_agent_output` | `agents:read` | A bounded excerpt of an agent's recent output |
| `wait_for_agent` | `agents:read` | Wait up to 50 seconds for an agent to reach a status (default: idle, blocked or done), without polling or reading output |
| `send_agent_message` | `agents:message` | Send a message to an explicit agent ID. Fails with `write_disabled` on a read-only machine |
| `get_request_status` | `agents:read` | The delivery receipt of an earlier message |
| `list_channels` | `agents:read` | The channels notes can go to on a machine you own (Telegram, Discord and your webhooks by name), with format and state. Never URLs or secrets |
| `send_note` | `agents:message` | Send yourself a note, like `peerband notify`: the dashboard and your channels, or only `channel`. 1 to 1024 characters, at most 10 a minute. Owner only |

The agent tools take an optional `installation_id`; it can be left out when you have one machine, or exactly one online. Clients that support MCP Events can subscribe to agent status changes and notes instead of waiting. Full reference: [peerband.com/docs](https://peerband.com/docs#tools).

## The same tools from the CLI

Agents on a logged-in machine can use every PeerBand MCP tool with `peerband` commands, without an MCP client. The commands use this machine's login (it acts as your account), send the MCP tool's arguments and print its result as JSON:

| Command | MCP tool |
| --- | --- |
| `peerband machines` | `list_machines` |
| `peerband agents [--status S] [--workspace W] [--machine NAME] [--limit N] [--cursor C]` | `list_agents` |
| `peerband agent status ID` | `get_agent_status` |
| `peerband agent output ID [--lines N] [--bytes N] [--cursor C] [--text]` | `get_agent_output` |
| `peerband agent send ID "<message>" [--key KEY]` | `send_agent_message` |
| `peerband agent wait ID [--until idle,blocked] [--timeout SECONDS]` | `wait_for_agent` |
| `peerband agent ask ID "<message>" [--timeout SECONDS] [--output-lines N] [--key KEY]` | `ask_agent` |
| `peerband request REQUEST_ID` | `get_request_status` |
| `peerband env list --here`, `peerband env ACTION --installation ID [...]` | `list_environment`, `control_environment` |
| `peerband channels` | `list_channels` (this machine; the tool also takes any machine you own) |
| `peerband notify "<text>"` | `send_note` goes through the server instead of the relay, for any machine you own: `peerband tool send_note '{"text": "…", "installation_id": "…"}'` |
| `peerband concierge ask\|run\|cancel\|inbox\|reply` | `concierge_*` (Premium) |
| `peerband tools`, `peerband tool NAME '{"arg": "value"}'` | Any tool by name, with raw JSON arguments |

Every command takes `--installation ID` (from `peerband machines`) or `--here` for this machine; without either, the MCP default applies (your only machine, or the only one online). A message or `ask` without `--key` gets a new random idempotency key; if the network fails mid-write the CLI prints the key, so a retry with `--key` never delivers twice.

Hand work to another agent and read its answer:

```sh
peerband agents --installation 1f0c…                  # find the agent id
peerband agent ask herdr_1a2b… "Run the tests and summarise failures"   --installation 1f0c… --timeout 900 --output-lines 60
```

Waits use the live event stream, never polling. Up to 50 seconds is one server call; a longer `--timeout` (up to 3600) keeps waiting with more calls, like an MCP task. `reason: "timeout"` is a result, not an error (exit 0); a tool error prints `{"error": {code, message, next_step}}` on stdout and exits 1.

Access is the same as for MCP clients:

- The login carries read and message access to your machines, like a personal MCP token. Shares keep their role (read-only shares can't send), and a machine that turned messages off refuses them.
- `peerband env` needs an explicit machine: `--installation ID` or `--here`. The server decides which machines a CLI login may control; today that is this machine only, and other machines answer `insufficient_scope` (use the dashboard or an MCP client with `environment:control` consent for them). The connector's `enableEnvironmentControl` switch still applies. There is no shell typing from the CLI.
- The receiving agent's first line says the message came from a coding agent working for you, through the PeerBand CLI.
- At most 120 tool calls a minute per machine. Logging out on the server (revoking the machine) stops these commands at once.

## Logging in

```
$ peerband login
To sign in, open this page in your browser:

  https://peerband.com/device?code=WDJB-MJHT

and confirm this code:   WDJB-MJHT

Opened your browser.
⠋ Waiting for approval… (Ctrl+C to cancel)
```

`peerband login` requests a short code from the server, opens the link, and polls until you approve it in your PeerBand account. Compare the code in the browser with the one in your terminal and only approve a request you just started yourself. The credential is stored in the config home (see below) and never printed; the secret device code is never shown.

- The browser is not opened over SSH, without a display, when output is piped, or with `--no-browser`. The link and code are still printed: open the link on any device where you are signed in to PeerBand.
- **Headless or CI:** create a one-time grant in the dashboard and run `peerband login --grant GRANT` (or set `PEERBAND_GRANT` to keep it out of your shell history).
- Codes expire after about 10 minutes; run `peerband login` again. Ctrl+C cancels (exit 130). A server without browser sign-in answers with a hint to use `--grant`.
- `--name NAME` sets the machine name shown in the dashboard (default: hostname); `--server URL` or `PEERBAND_SERVER` targets another server.

## The Relay tab

The plugin adds a persistent tab titled `PeerBand Relay [On]` or `[Off]` that shows your machine, account (when the server returned an email), whether messages are allowed, the connection state and a metadata-only activity log.

- **Space** or **Enter** (or a click on the control box) toggles the connection.
- **Q**, **Esc** or **Ctrl+C** asks to close the tab; press it again to confirm. Closing it disconnects the relay.
- The tab is reopened when Herdr starts. `peerband relay` opens or focuses it at any time.

## herdr-core and the Herdr desktop app

[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs terminals and agents that keep running after you close the window; the Herdr desktop app draws spaces, tabs and panes on top of it.

One relay serves both. The Relay tab in the Herdr terminal app also lists the agents in herdr-core whenever a core is running, so if you use the terminal app you need nothing else. Without the terminal app, run the relay in the background, since herdr-core has no plugin tab:

```sh
peerband relay --core      # connect this machine's herdr-core agents
peerband status            # Relay: Connected (in the background, for herdr-core)
peerband relay --stop      # disconnect
```

`peerband setup` starts it for you when herdr-core is installed and the Herdr terminal app is not. It keeps running when you close the desktop app or a terminal, and it reconnects when the core restarts. It does not start again by itself after you log out or restart the computer: run `peerband relay --core` again. The background relay serves the Herdr terminal app too whenever that runs, so one relay covers both whichever way you start it; `peerband relay --core` while a Relay tab is open just says herdr-core is already served.

How it works:

- The relay connects to a core that is already running (the desktop app starts one, and so do commands such as `hc run`) and never starts one itself. When the core stops, its agents leave the list; they come back within about 30 seconds of it starting again.
- The connector talks to the core through `hc connect` (JSON-RPC over stdin and stdout), so it uses the same core, socket and named pipe as `hc` itself, including `HC_SOCKET`. It needs `hc` on `PATH`, `HC_BIN`, or `herdrCore.binary` in `connector.json`.
- An agent is a live terminal on this machine whose program reports its status through OSC 7501, the way herdr-core and the desktop app see it. Plain shells are not agents. Terminals on machines your core added (`box/t3`) are not shown: run a relay on that machine.
- Status changes arrive from the core's event stream (`events.subscribe`), never from reading the screen.
- Spaces and tabs come from the desktop app's layout. Agents that no tab shows, such as ones started with `hc run --bg`, are grouped under **Background**.
- Messages are typed into the agent's terminal with `terminal.send`, which waits for you to finish an unsent draft (up to a minute). Core refuses to type into a blocked agent. Terminal addresses (`t7`) are never reused, and the connector checks that the same program still runs there right before it sends.
- `peerband notify` inside a core terminal names its agent through `HC_TERMINAL_ID`, even when the core was started from a Herdr pane and its terminals inherited that pane's `HERDR_PANE_ID`.
- In `list_environment`, each workspace carries `runtime` (`herdr` or `herdr-core`) and `readOnly`.
- The dashboard shows the layout but cannot change it yet: creating, renaming and closing spaces, tabs and panes is a Herdr terminal app feature for now. Reading a plain shell's output works.

## Commands

| Command | What it does |
| --- | --- |
| `peerband setup` | Set up this machine: log in (unless it already is), add or repair the Herdr plugin, install the agent skill, open the Relay tab. Flags: the `login` flags, `--herdr-plugin ask\|install\|skip`, `--skill ask\|install\|skip`, `--no-relay` |
| `peerband login` | Sign in through your browser, then offer to add the Herdr plugin. Flags: `--no-browser`, `--name NAME`, `--server URL`, `--herdr-plugin ask\|install\|skip`; headless/CI: `--grant GRANT` |
| `peerband logout` | Stop a running relay, close its tab, delete the local relay state and the local credential. Does not revoke it on the server |
| `peerband status` | Show login, relay, messaging and Herdr state, including whether the Herdr plugin is the right one. `--json` for machine-readable output |
| `peerband update` | Update the CLI from npm and then the Herdr plugin to match, restarting the relay if it was running. Already up to date: checks the plugin and repairs it. Flags: `--check` (only report), `--yes`, `--json` |
| `peerband connect` | Run the connector in the foreground. Flags: `--runtime auto\|herdr\|herdr-core\|mock`, `--read-only`, `--config PATH`, `--server URL` (`--enable-writes` is still accepted but redundant) |
| `peerband relay` | Open or focus the Relay tab in Herdr. If the plugin is missing the wrong version, a local checkout, or points at another config directory, it offers to repair it first. `--core` runs the relay in the background instead, for herdr-core without the Herdr terminal app; `--stop` stops whichever relay is running |
| `peerband skill` | Install or update the PeerBand agent skill for every coding agent on this machine (through `npx skills add`, falling back to a copy). Keeps a skill you edited unless `--force`; `--copy` skips npx |
| `peerband share` | Create a single-use invite link that shares this machine with another PeerBand user (read only; `--message` also allows messages; `--expires DAYS`, default 7). `share list` shows who has access and unused links; `share revoke ID` removes access or cancels a link |
| `peerband notify "<text>"` | From inside a Herdr pane or a herdr-core terminal: send the machine owner a short note (1 to 1024 characters) through the running relay, for example when a long task finished or an agent is blocked on a decision. The note names the agent in that pane. `--channel NAME` sends it to one of your channels instead, such as `telegram` (see below). `--attach PATH` (up to 5 times) sends files with it, such as a screenshot or a report. `--json` for machine-readable output |
| `peerband agent register --name NAME` | Make this terminal session, CI job or script a standalone agent: no Herdr or relay needed. Messages to it wait in its inbox. `--description TEXT`, `--print-token` (print the token for a CI secret instead of storing it), `--force`. `agent unregister` removes it; `agent status idle\|working\|blocked\|done` sets its status. See [Standalone agents](#standalone-agents-no-herdr) |
| `peerband inbox` | Standalone agents: print unread messages and mark them read. `--watch` keeps waiting for new ones, `--all` includes read ones, `--no-ack`, `--json` |
| `peerband reply MSG_ID "<text>"` | Standalone agents: answer an inbox message; the reply goes back where the message came from (Telegram, Discord or the dashboard). `-` reads the text from standard input |
| `peerband channels` | List the channels this machine can send notes to (name, format, state). `--json` for machine-readable output |
| `peerband events` | Stream a machine's agent events live: status changes, agent list changes, notes (owner only) and the machine going online or offline. This machine by default; `--installation ID` for another one you own or that is shared with you. Reconnects by itself. `--json` prints one JSON object per line; `--count N` stops after N events |
| `peerband machines`, `agents`, `agent`, `request`, `env`, `concierge`, `tools`, `tool` | The PeerBand MCP tools as commands; see [The same tools from the CLI](#the-same-tools-from-the-cli) |
| `peerband herdr install` | Install (or update) the Herdr plugin. Stops the relay and closes its tab first, puts the previous plugin back if the new one fails, and reopens the tab afterwards |
| `peerband herdr uninstall` | Stop the relay, close its tab, remove the plugin and its `settings.json`, and delete the local relay state and stale locks (your login is kept) |
| `peerband --version`, `help [command]` | Version and help |

Exit codes: 0 success, 1 failure, 2 usage error, 3 not logged in, 130 interrupted (Ctrl+C in `peerband connect`).

## Configuration

The config home is `PEERBAND_CONFIG_HOME` if set; otherwise `%APPDATA%\peerband` on Windows, and `$XDG_CONFIG_HOME/peerband` or `~/.config/peerband` elsewhere. It holds `credentials.json`, the relay state (`relay-state.json`, `relay-tab.json`), the receipt store (`state/receipts.json`) and the optional `connector.json`. `peerband connect` also reads `PEERBAND_RUNTIME` and `PEERBAND_CONNECTOR_CONFIG` (the `--runtime` and `--config` defaults).

`PEERBAND_SERVER` (or `--server`) overrides the default server `https://peerband.com`. Plain `http:` is accepted only for loopback hosts.

Optional `connector.json`:

```json
{
  "runtime": "auto",
  "allowedAgents": ["claude"],
  "allowedWorkspaces": ["my-project"],
  "enableWrites": false,
  "stateDirectory": "/path/to/state",
  "herdr": {
    "socketPath": "/path/to/herdr-api.sock",
    "schemaPath": "/path/to/herdr-api.schema.json",
    "binary": "/path/to/herdr",
    "machineId": "my-laptop",
    "timeoutMs": 5000
  },
  "herdrCore": {
    "binary": "/path/to/hc",
    "timeoutMs": 10000
  }
}
```

All fields are optional. `enableWrites` defaults to `true`; set it to `false` to make this machine read-only (the same as `peerband connect --read-only`; it also applies to the Relay tab). `allowedAgents` and `allowedWorkspaces` restrict what MCP clients can see; `stateDirectory` moves the receipt store (default `state/` in the config home). The `herdr` block is only needed when Herdr is not on `PATH` or you target a specific session. `runtime` chooses what the connector serves when neither `--runtime` nor `PEERBAND_RUNTIME` is set: `auto` (the default: the Herdr terminal app, plus herdr-core whenever a core runs), `herdr` (the terminal app only) or `herdr-core` (herdr-core only, starting a core if none runs). `peerband relay --core` always runs `auto`. The `herdrCore` block is only needed when `hc` is not on `PATH` (the connector also looks in the installer's default folder).

## Agent events and notes

While the relay is connected, the connector tells PeerBand when one of your agents changes state, so the dashboard and MCP clients can read an agent's output when something happened instead of polling it every few seconds (each read makes the Herdr pane jump). It subscribes to Herdr's socket events (`events.subscribe`: agent status changes, and agents appearing or exiting), or to herdr-core's event stream, and sends small `event` frames over the existing relay connection:

- `agent.status_changed`: agent id, new and previous status (`idle`, `working`, `blocked`, `done`, `unknown`), label, workspace and revision, exactly as `list_agents` reports them.
- `agents.changed`: agents appeared, exited or changed occupant; clients list agents again. Also sent once after every reconnect.
- `agent.notified`: a note sent with `peerband notify`.

To follow events yourself, `peerband events stream --json` prints every event on your account (all machines, standalone inboxes) as JSON lines and resumes from its cursor; `peerband events poll` reads one batch, and `peerband events webhook add URL --event NAME` sends them to your endpoint. MCP clients get the same feed with MCP Events or the `get_events` tool. See https://peerband.com/docs/events.

Events are metadata only: they never contain terminal output. Bursts are coalesced (at most one status event per agent every 250 ms) and the overall rate is capped. Nothing is queued while the relay is offline. `allowedAgents` and `allowedWorkspaces` in `connector.json` apply to events too. If Herdr does not support event subscriptions, the connector logs it once and works as before.

Agents can report back on their own with `peerband notify`:

```sh
peerband notify "Migration finished, 3 tests failing"
peerband notify --attach screenshot.png "The new login page"
```

With `--attach`, files are uploaded to PeerBand's file storage first (straight from this machine, with a short-lived upload URL bound to the file's size and SHA-256), then the note is sent with their IDs. You see them in the dashboard and in Telegram (as photos and documents where Telegram takes them, otherwise as download links), webhooks get download links, and the AI Concierge can open images, PDFs and text files. Files are kept for 30 days; deleting one in the dashboard stops its links at once. Files you send an agent from the dashboard or Telegram reach it as download links in the message.

The note goes to the machine owner only (never to people you shared the machine with). Control characters are removed and likely secrets are redacted, best effort, like agent output. It needs the Relay tab's helper to be running and connected; a note sent while it is offline fails with an error instead of being queued. The [agent skill](#agent-skill) tells agents when to use it. The wire format is in [protocol/](protocol/README.md).

### Webhooks

Add webhooks in the PeerBand dashboard under Channels. Each one has a name, an HTTPS URL, a format and a filter:

- **Formats.** `slack` and `discord` post a one-line message to an incoming webhook. `standard` posts a JSON envelope signed with [Standard Webhooks](https://www.standardwebhooks.com) (`webhook-id`, `webhook-timestamp`, `webhook-signature` headers), so you can verify it with any Standard Webhooks library and the secret shown once when you create the webhook.
- **Events.** `agent.status_changed` (filter by status, for example only `blocked`), `agent.notified` (notes), `machine.online` and `machine.offline` (held for 30 seconds, so a short network drop pages nobody). The Test button sends `webhook.test`. Webhooks go to the machine owner only, never to people you shared the machine with.
- **Machines.** All your machines, or a chosen few.

Failed deliveries are retried for about a day with backoff, and the dashboard shows every attempt. Webhook payloads carry metadata and note text only, never terminal output.

### Telegram

Run `peerband telegram` to show a scannable terminal QR code and the [@PeerBandBot link](https://t.me/PeerBandBot). In the Relay pane, press **t** (Connect Telegram) while the relay is on; **Esc**, **t** or **Enter** returns to the relay without disconnecting it. The pane also shows the installed PeerBand version. Enlarge a small pane to see the full QR, or open the link.

Open the bot, press **Start**, then its **Connect** button. Sign in to PeerBand and approve the connection. You can also use the [dashboard Channels tab](https://peerband.com/dashboard#channels). The CLI only shows a public bot link, never a link code or credential, and works before login. If logged in and the server supports channels, it also reports whether Telegram is connected; otherwise it reports that status is unavailable.

From then on, agent notes reach your Telegram by default, with alerts when an agent is blocked or a machine goes offline (you choose which in the dashboard). Pick an agent in the chat and your messages go straight to it. Agents can address Telegram directly:

```sh
peerband notify --channel telegram "Tests pass; ready to merge?"
```

Replies to requests marked `via Telegram` should keep that channel. The relayed message supplies the exact agent ID; use `peerband notify --channel telegram --agent ID "<reply>"` to preserve its topic even when a shell or tool process has no usable pane identity. The relay validates that the agent is current and allowed. A stale or disallowed ID is an error; it never falls back to an unattributed note. Explicit-agent replies require an updated CLI and Relay plugin; an older helper refuses the command without sending a note.

A note sent with `--channel telegram` arrives even if you turned notes off for Telegram. Until the owner connects Telegram, `telegram` is not in `peerband channels` and the command fails without sending.

### Agent commands

In an agent's Telegram topic or Discord channel, or in the dashboard, the machine's owner can run two of the agent's own commands:

- `/model opus` (or a version, `/model opus 5.6`) switches the model in Claude Code, which also keeps it for new sessions.
- `/compact` compacts the conversation in Claude Code and Codex.

They are typed at the agent's prompt as they are. Nothing else can be sent this way, guests can't use them, and the agent must be idle with nothing typed at its prompt.

### Discord

Add the PeerBand bot to a Discord server you manage from the [dashboard Channels tab](https://peerband.com/dashboard#channels). Each agent gets a private channel under a **PeerBand · <machine>** category. Mention `@PeerBand` in an agent's channel to message it: 👀 means it was delivered, ✅ that the agent finished. `/ask` reaches any agent from any channel.

Agents answer in their own channel, and can post in a named channel instead:

```sh
peerband notify --channel discord "Done: 12 files changed"
peerband notify --channel discord --thread deploys "Release 2.3 is live"
```

Replies to requests marked `via Discord` should use `peerband notify --channel discord --agent ID "<reply>"` with the agent ID from the relayed message. `--thread NAME` (1 to 64 lowercase letters, digits or dashes) names a Discord channel under the PeerBand category; PeerBand creates it the first time. Until the owner adds the bot, `discord` is not in `peerband channels` and the command fails without sending.

### Channels

A channel is a named place notes can go: the built-in `telegram` and `discord` channels, or one of your PeerBand webhooks (for example a Slack or Discord incoming webhook, or your own endpoint). Set them up in the PeerBand dashboard under Channels; a webhook's name is its channel name. A note always shows in the dashboard. Without a channel, it also goes to every webhook that takes notes and to Telegram; with one, it goes to that one channel instead (the dashboard shows which channel it was sent to):

```sh
peerband channels                                        # channels this machine can use: name, format, state
peerband notify --channel deploys "Release 2.3 is live"
peerband notify --channel telegram "Tests pass; ready to merge?"
peerband notify --channel discord --thread deploys "Release 2.3 is live"
```

`peerband notify --channel` first checks with PeerBand that the channel exists for this machine and is active, so a typo or a paused webhook is an error and nothing is sent. `peerband channels` never shows webhook URLs or secrets. Channels need a PeerBand server and a relay that support them: an older server answers "doesn't support channels yet", and an older relay is reported with a hint to run `peerband update`.

## Standalone agents (no Herdr)

Any agent can be reachable through PeerBand without Herdr or a relay: a terminal session, a CI job, a script. Register it once on a logged-in machine:

```sh
peerband agent register --name nightly-ci --description "Nightly checks"
```

It shows up in `peerband agents`, MCP clients and the dashboard with `runtime: "standalone"` and an `sa_` id. Messages sent to it (from an MCP client, the dashboard, Telegram or Discord) wait in its inbox for 7 days:

```sh
peerband inbox                 # unread messages, then marked read
peerband inbox --watch --json  # one JSON object per new message
peerband reply msg_3Fq… "All 41 checks pass"
peerband agent status working  # what others see in agent lists
```

The sender's receipt shows `delivered` when the message is stored and `read` once the agent fetched it. `ask_agent` on a standalone agent finishes when it replies to that message. Without a relay, `peerband notify` sends notes as the standalone agent.

For CI, print a token instead of storing it, keep it as a secret, and set it as `PEERBAND_AGENT_TOKEN` (plus `PEERBAND_SERVER` if you don't use peerband.com). That token can only read and answer this agent's inbox, send its notes and set its status. `peerband agent unregister`, or Remove in the dashboard, revokes it and deletes the inbox.

```sh
peerband agent register --name nightly-ci --print-token
```

## Agent skill

The PeerBand skill (`skills/peerband/SKILL.md`) does two things for your coding agents (Claude Code, Codex, Cursor, Gemini CLI, OpenCode and others):

- **Messages relayed to them.** Every message delivered through PeerBand starts with a `[PeerBand relay]` line, written by the connector on your machine from the identity the server verified. It says whether the message is from you (the machine owner) or from a shared user, by email, and which app it was sent from when the server names one (for example `via Telegram`). The skill tells agents to handle your requests normally. Requests from shared users get strict, coworker-style privacy rules: no secrets, credentials or personal data, nothing outside the task, nothing sent elsewhere, no risky or irreversible actions, and when in doubt, ask you.
- **Reaching other agents**: discovering agents, `peerband agent ask/send`, the standalone inbox, events, and the PeerBand MCP tools.

Personal assistants that use only MCP don't need this file: the PeerBand MCP server gives them their own guide, as server instructions, the skill `skill://peerband/SKILL.md` (MCP Skills extension) and the prompt `peerband_guide`. The same guide is at https://peerband.com/skill.

`peerband setup` offers to install it. To install or update it yourself:

```sh
peerband skill
```

This installs the copy shipped with your CLI version through the [`skills`](https://github.com/vercel-labs/skills) tool (pinned version). The tool keeps one copy in `~/.agents/skills/peerband` and links it into each agent it finds. If npx is unavailable it copies the skill into `~/.agents/skills` and `~/.claude/skills` instead (`--copy` does that directly). `peerband update` refreshes it. Without the CLI: `npx skills add kshvidler/peerband-cli`.

**Changing the rules.** To allow or block more for shared users, edit `~/.agents/skills/peerband/SKILL.md`. The agents suggest this themselves when you ask them for different behaviour, because a rule given in chat is forgotten next session. Once you have edited it, `peerband skill` and `peerband update` keep your version; `peerband skill --force` goes back to the shipped one.

## Security model

- **Every relayed message says who sent it.** The connector puts a `[PeerBand relay]` header in front of each delivered message: from the machine owner, or from a shared user (by email). Anything without an owner role from the server is treated as a shared user. The text after the header is the sender's own, so agents trust only the first line ([agent skill](#agent-skill)).
- **Outbound only.** The connector dials the relay over a WebSocket; it opens no listening port.
- **Credential on disk** is stored in `credentials.json`, readable only by your user (mode 0600 inside a 0700 directory).
- **Messaging is on by default, gated by consent.** An MCP client can call `send_agent_message` only if you approved the `agents:message` scope when you connected it (reading needs only the read scope). Each send needs an idempotency key. A machine can opt out entirely with `peerband connect --read-only` or `"enableWrites": false` in `connector.json`; `peerband status` and the Relay tab show which mode it is in.
- **Metadata-only activity.** The Relay tab and receipts record what happened (tool, target, outcome), not prompts or output. Agent status events carry the same kind of metadata (status, label, workspace), never output; `peerband notify` notes are sanitized and addressed to the machine owner only.
- **Logout does not revoke.** `peerband logout` only deletes the local file. To revoke a machine, remove it in the PeerBand dashboard.

Agent output can contain secrets, and redaction is best effort. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## How Herdr finds Node

Herdr may resolve a different (older) `node` than your shell. `peerband herdr install` therefore records the absolute path of the Node that ran it, in the plugin's `settings.json` (in the directory printed by `herdr plugin config-dir peerband`), along with `PEERBAND_CONFIG_HOME` when it is set. The plugin launcher uses that Node. (The Herdr binary is not recorded: Herdr sets `HERDR_BIN_PATH` for plugin processes itself.) `peerband herdr uninstall` deletes this file. If you change your Node installation, rerun `peerband herdr install`.

## Troubleshooting

- **Updating.** Run `peerband update`. It installs the latest CLI with `npm install -g`, then the new CLI stops the relay, closes the Relay tab (on Windows its processes keep the plugin files open, which makes Herdr fail with "os error 32 ... being used by another process"), replaces the plugin, clears stale locks and reopens the tab. If you already ran `npm install -g peerband` yourself, `peerband update` (or `peerband herdr install`) brings the plugin up to the same version. `peerband update --check` only reports. From npx or a source checkout it prints the command to run instead.
- **"Existing helper lock could not be verified" / "Another PeerBand helper still holds the relay lock".** A lock whose owner process has exited is reclaimed automatically (also for locks written by older versions, when no helper answers). If the message names a running process, end it or run `peerband herdr install`, which stops the relay cleanly.
- **Several PeerBand Relay tabs.** `peerband relay` and Herdr's startup hook focus the existing tab instead of opening another. `peerband herdr install` closes all of them and reopens one.
- **"PeerBand needs Node.js 22.13 or newer" inside Herdr.** Run `peerband herdr install` from a shell whose `node --version` is 22.13+.
- **The Relay tab does not open.** Check `peerband status` for the plugin, run `herdr plugin list` (look for a line like `- peerband (PeerBand) enabled [github:kshvidler/peerband-cli@v0.1.0]`), and confirm Herdr is 0.9.3 or newer. Then `peerband relay`.
- **Windows: Herdr cannot see files in AppData.** Set `PEERBAND_CONFIG_HOME` to a plain folder (for example `D:\peerband`), log in again, and rerun `peerband herdr install` so the plugin picks it up.
- **The plugin shows up in other Herdr sessions too.** Herdr's plugin registry is per user, shared by all Herdr sessions, so installing, linking or uninstalling PeerBand affects every session.
- **"not logged in" (exit 3).** Run `peerband login`.
- **Revoked.** The machine was removed in the dashboard. Run `peerband login` again.
- **SSH or a headless machine: no browser opens.** That is intended. Run `peerband login --no-browser`, open the printed link on a device where you are signed in to PeerBand (your laptop or phone), and confirm the code. Or skip the browser entirely with `peerband login --grant GRANT` using a grant from the dashboard.
- **"The code expired."** You have about 10 minutes to approve. Run `peerband login` again.
- **"This server doesn't support browser sign-in yet."** Use `peerband login --grant GRANT`.
- **The browser did not open.** Open the printed link manually; the code is part of the link.

## Protocol

JSON Schemas for the relay WebSocket messages, the enrollment API and browser device login are in [`protocol/`](protocol/).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).

## Control Herdr remotely

The MCP tools `list_environment` and `control_environment` let the machine owner
open a workspace or tab, split a pane, rename or focus layout items, and start an
agent without messaging an existing agent first. They require a separate
`environment:control` OAuth grant. Existing read and
message grants do not gain this permission; reconnect an MCP client that requests
the new scope and approve its consent screen. Legacy personal MCP tokens do not
have environment-control access.

Environment controls are on by default. To turn them off on a machine, set
`"enableEnvironmentControl": false` in your `connector.json` and restart the
PeerBand Relay tab; for a foreground connection, use
`peerband connect --disable-environment-control`. `--read-only` or
`"enableWrites": false` also disables all environment controls. Environment controls
are unavailable when `allowedAgents` or `allowedWorkspaces` is configured, since
those allowlists cannot authorize creating new layout targets. Shared users
cannot use these tools, even on a share that allows messages.

1. Call `list_machines` and select an owned `installation_id` explicitly.
2. Call `list_environment` with that installation to find workspace, tab and pane
   IDs, including panes with no agent. Labels are untrusted user text. Each list
   is bounded to 50 entries and reports truncation.
3. Call `control_environment` with the installation, an action, its fields below,
   and a random `idempotency_key` of 16?256 characters.
4. Use `get_request_status` on the same installation with the returned
   `requestId` (as `request_id`) until the receipt settles. A completed creation
   returns IDs in `result.workspace`, `result.tab`, `result.rootPane` or
   `result.pane`. `delivered` confirms the Herdr action was acknowledged; it does
   not mean an agent has finished a task.

| Action | Fields |
| --- | --- |
| `workspace.create` | `cwd`, optional `label` |
| `tab.create` | `workspace_id`, `cwd`, optional `label` |
| `pane.split` | `pane_id`, `cwd`, `direction` (`right`, `down`, `left`, `up`) |
| `agent.rename` | `pane_id`, `name` (a lowercase Herdr agent name) |
| `agent.start` | `pane_id`, `name`, `kind` (for example `codex`, `claude`, `gemini`) |
| `workspace.rename`, `tab.rename`, `pane.rename` | Matching ID and `label` |
| `workspace.focus`, `tab.focus`, `pane.focus` | Matching ID |
| `workspace.close`, `tab.close`, `pane.close` | Matching ID. Closes it in Herdr, ending any agent or shell running there |
| `pane.send_input` | `pane_id`, `text`: one line typed into that pane, followed by Enter. In a shell this runs a command |

`cwd` is an absolute path on the remote machine. Creation preserves the local
user's focus. Start an agent only in an idle shell pane; Herdr checks whether the
pane can accept it. To start in a new tab, create the tab first, check its receipt,
and pass `result.rootPane.paneId` to `agent.start`. Then call `list_agents` for its
PeerBand agent ID and use `send_agent_message` to provide the task.

Reuse a key only for the same operation. Receipts survive connector restarts and
retain only hashes, delivery metadata and bounded result metadata. A lost
acknowledgement or interrupted write becomes `delivery_unknown` and is never
replayed automatically. Inspect the environment before deciding what to do next;
a fresh key can duplicate an uncertain action. Receipts expire after seven days,
so keys are not a permanent operation history.

The API does not accept shell commands, raw keystrokes, native agent arguments,
environment-variable overrides, close/stop actions or permission-dialog responses.
Older servers can ignore the new capability header; older connectors are detected
before the server routes environment tools.

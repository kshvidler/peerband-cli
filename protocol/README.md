# PeerBand client protocol

The `peerband` client talks to the PeerBand service over two interfaces. The service (backend) is **private and closed source**; these JSON Schemas (draft 2020-12) document the contract the open-source client implements so that you can audit exactly what leaves your machine.

| File | Describes |
| --- | --- |
| `enrollment-redeem.schema.json` | `POST /api/enrollments/redeem`: exchange a short-lived grant (from the PeerBand dashboard) for an installation credential. `$defs`: `request`, `response`, `errorResponse`. |
| `device-authorization.schema.json` | Browser sign-in: `POST /api/device/code` and `POST /api/device/token` (what `peerband login` sends and receives), plus the dashboard approval endpoints. `$defs`: `codeRequest`, `codeResponse`, `tokenRequest`, `tokenResponse`, `tokenError`, `rateLimited`, `requestStatus`, `decisionResponse`. |
| `relay-messages.schema.json` | Every WebSocket text frame on `wss://<server>/connections`, both directions, as a `oneOf` discriminated by `type`: `request`, `ping` (server to client), `pong`, `response`, `event` (client to server). |

## Device login summary

`peerband login` uses an RFC 8628 style flow:

1. `POST /api/device/code` with `{client: "peerband-cli", client_version, machine_name, platform}` returns a secret `device_code`, a short `user_code` (`XXXX-XXXX`), `verification_uri_complete`, `expires_in` and `interval`. The client shows the link and user code, and opens the link in a browser unless you are on SSH, headless or pass `--no-browser`.
2. You sign in to PeerBand in the browser and compare the code with your terminal before pressing Approve. The `device_code` is never displayed, logged or put in a URL.
3. The client polls `POST /api/device/token` every `interval` seconds. While waiting the server answers HTTP 400 `authorization_pending`; `slow_down` adds 5 seconds; `access_denied`, `expired_token` and `invalid_grant` end the attempt. Network errors and 5xx responses back off up to 30 seconds. On approval the response is the same as enrollment redemption (`installation_id`, `credential`, ...) and the code cannot be used again.
4. A server that answers 404 to `/api/device/code` does not support browser sign-in; the client suggests `peerband login --grant`.

The grant flow (`enrollment-redeem.schema.json`) remains available for headless machines and CI.

## Relay summary

1. The client opens `wss://<server>/connections` with `Authorization: Bearer <installation credential>` (never in the URL). Plain `ws://` is only accepted for loopback hosts.
2. The server sends `request` frames (`id`, `tool`, `args`, `principal`). The client runs them through its local policy layer (allow-lists, write opt-in, output sanitization, idempotent receipts) and answers with a `response` carrying exactly one of `result` or `error {code, message, next_step}`. `principal` is `{id, scopes, role, email, app}`: `role` is `owner` or `guest` (a shared user), `email` is the caller's account email when known, and `app` is the app the request was sent from (for example `Telegram`) when the server names one. The client starts every message it delivers to an agent with a `[PeerBand relay]` line naming the sender from these fields, plus `via <app>` for a short plain app name; a missing role counts as a guest.
3. The server sends `ping` after 20 s of silence; the client replies `pong`. The client closes the socket with code 4000 and reconnects if it hears nothing from the server for 75 s.
4. Limits: 64 KiB per frame, 32 outstanding requests, 15 s per request. Requests are never replayed; a write whose response is lost is reported as `delivery_unknown`.
5. Close codes 4001 (replaced), 4003, 4401 (auth) and HTTP 401/403 on upgrade mean the credential is revoked or superseded: the client stops reconnecting.
6. Agent events: the client sends `x-peerband-features: events` on the upgrade and then pushes `event` frames (`eventId`, `name`, `timestamp`, `data`) without being asked:
   - `agent.status_changed` `{agentId, status, previousStatus, label, workspace, revision}` when an agent's status changes (at most one per agent per 250 ms, latest wins, with an overall rate cap);
   - `agents.changed` `{}` when agents appear, exit or change occupant, and once after every (re)connect, so consumers re-list;
   - `agent.notified` `{agentId, text, audience: "owner", channel?}` for a note sent with `peerband notify` (1 to 1024 characters, sanitized and redacted like agent output). `channel` is set by `peerband notify --channel NAME`: the name (`^[a-z0-9][a-z0-9-]{0,31}$`) of one of the owner's webhook endpoints. The note is still published on the machine's event stream (so it shows in the dashboard); only webhook delivery changes: that one endpoint receives it instead of every endpoint that takes notes. The CLI checks the channel with `GET /api/installation/channels` (installation credential; returns `{channels: [{name, format, state, events}]}`, never URLs or secrets) before sending.
   Events are metadata only and never carry terminal output. They are sent only while the socket is open; nothing is queued while disconnected.

The client only reports metadata (tool, target id, outcome, latency) to its local activity log; message bodies and agent output are never logged.

`get_agent_output` normally reads recent terminal history. If Herdr rejects that read with `agent_not_idle`, the client retries once using the current visible screen without scrolling. That result includes the optional field `source: "visible"` and `truncated: true`, so consumers can explain that older history is unavailable in this excerpt. Output limits, sanitization and occupant checks still apply. Other read errors are returned without this retry.

## Versioning

The protocol has no explicit version field today. Changes are additive: new optional fields, new `tool` values and new frame types may appear, so implementations must ignore unknown fields and unknown frame types on received messages. The `event` frame is such an addition: servers that do not know it ignore it, and the `x-peerband-features` upgrade header tells servers that do which clients emit events. A breaking change would use a new endpoint path or a `hello` negotiation message and be documented here with a bump of the schema `$id`. Schemas are published with each client release in `protocol/`.

The tests in `test/protocol.test.ts` validate messages produced by the real relay client against these schemas.

### Replies to agent-link guests (optional capability)

A connector that advertises `share-replies` in `x-peerband-features` labels
messages whose principal has `app: "PeerBand Share"` and a `thread` with the
exact reply command, `peerband notify --channel share --thread <thread> --agent <id>`.
The reply is an ordinary `agent.notified` event with `channel: "share"` and
`thread`. For connectors without the feature, the server adds the reply
command (without `--thread`) in front of the message text instead.

### Agent commands (optional capability)

A connector that advertises `agent-commands` in `x-peerband-features` accepts
`run_agent_command {agentId, command, model?, idempotencyKey}`. `command` is `model`
(Claude Code) or `compact` (Claude Code and Codex); `model` is `opus`, `sonnet`,
`haiku`, `fable` or a full id such as `claude-opus-5-6`. Nothing else is accepted. The
command is typed at the agent's prompt without a relay header, so the agent runs it.

It needs `principal.role: "owner"`, `agents:message` and writes enabled; agent and
workspace allowlists apply. The agent must be idle with nothing typed at its prompt
(`agent_busy`, `agent_blocked`, `prompt_not_empty`, `not_submitted`). The result is
`{outcome: "done"|"started"|"not_found"|"unconfirmed", model?}`, never terminal text. There
is no stored receipt; a repeated key gets the first answer while the connector runs.

### Environment control (optional capability)

A connector implementing environment tools advertises `environment-control` in
the comma-separated `x-peerband-features` upgrade header, alongside `events` when
available. A server must check this feature before routing `list_environment` or
`control_environment`. The standard request/response envelope and 15-second
request deadline are unchanged. Old servers can ignore the header value.

Both tools require `principal.role: "owner"`, `environment:control` in the verified
principal's scopes, and local environment control not being turned off (`enableEnvironmentControl` defaults to true). Read-only
mode and configured agent/workspace allowlists deny both tools. The server must
resolve ownership and require an explicit installation before dispatch. Guest
shares never grant environment authority.

`list_environment` takes `{}` and returns `workspaces`, `tabs`, `panes` (at most 50
each), with corresponding `workspacesTruncated`, `tabsTruncated`,
`panesTruncated` booleans. Rows carry only selected, bounded metadata: IDs, labels,
paths, agent kind and state. No terminal contents, argv, tokens or environment
variables leave the machine through these tools.

`control_environment` accepts camelCase arguments, as listed in the README action
table (`workspaceId`, `tabId`, `paneId`, `idempotencyKey` on the wire). The connector
independently validates the action-specific fields and the installed Herdr schema.
Creation always sends `focus: false`; agent startup never accepts native arguments.
A write returns a durable receipt, queried through `get_request_status`; successful
receipts include bounded metadata in `result`, with camelCase result IDs. Receipt
states and uncertainty rules match message delivery. Neither the relay nor the
connector retries a mutation after disconnection or startup reconciliation.

Connectors may additionally return an `actions` array from `list_environment`.
Clients should require `agent.rename` in that list before offering agent-name
changes. This action takes `{paneId, name, idempotencyKey}` and addresses Herdr
by the explicit pane ID. Pane metadata includes the agent live `name` when known.
Clients should likewise require `workspace.close`, `tab.close` or `pane.close`
before offering to delete a space, tab or pane. Each takes only the matching
explicit ID and closes it in Herdr, ending whatever runs there.
Clients should require `pane.send_input` before offering to type into a pane. It
takes `{paneId, text, idempotencyKey}`: one line of at most 4096 characters with
no control characters, which the connector types into that pane followed by Enter.
In a plain shell this runs a command, so servers should expose it only where the
owner types it themselves (the dashboard), not to remote agents by default.

`read_pane` takes `{paneId, lines?, bytes?}` and returns the pane's recent text in
the same shape as `get_agent_output` (`text`, `truncated`, `observedAt`,
`untrusted`), for any pane in the layout, agents and plain shells alike. It needs
the same owner role, scope and local opt-in as the other environment tools.
Connectors without it answer `unsupported_capability`.
Older connectors omit `actions` and keep their existing environment controls.

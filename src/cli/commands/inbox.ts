import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { configHome, enrollmentBase, resolveServerUrl } from '../../core/index.js';
import { flag } from '../args.js';
import { sanitize, symbols } from '../output.js';
import { CliError, type CommandSpec, type Ctx, UsageError } from '../types.js';
import { installationCall, requireCredentials } from './shared.js';

/*
 * Standalone agents: an agent that talks to PeerBand without Herdr or a relay (a terminal session, a CI job, a
 * script). `peerband agent register` creates one under the logged-in account and stores its own token in
 * agent.json; PEERBAND_AGENT_TOKEN (for CI) takes precedence. That token only reads and answers this agent's inbox,
 * sends its notes and sets its status.
 */

export const AGENT_TOKEN_ENV = 'PEERBAND_AGENT_TOKEN';
const TOKEN = /^pba_[A-Za-z0-9_-]{20,100}$/;
const MESSAGE_ID = /^msg_[A-Za-z0-9_-]{8,60}$/;
export const AGENT_STATUSES = ['idle', 'working', 'blocked', 'done'] as const;
/** The longest one inbox request waits on the server; --watch keeps asking. */
const LONG_POLL = 50;

export interface AgentCredentials {
  serverUrl: string;
  token: string;
  agentId?: string;
  name?: string;
}

export const agentPath = (ctx: Ctx): string => join(configHome({ env: ctx.env }), 'agent.json');

async function saveAgent(ctx: Ctx, agent: AgentCredentials): Promise<void> {
  const path = agentPath(ctx);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(agent, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** This agent's credentials: $PEERBAND_AGENT_TOKEN (with $PEERBAND_SERVER), else agent.json; undefined when neither. */
export async function loadAgent(ctx: Ctx): Promise<AgentCredentials | undefined> {
  const fromEnv = ctx.env[AGENT_TOKEN_ENV]?.trim();
  if (fromEnv) {
    if (!TOKEN.test(fromEnv)) throw new CliError(`${AGENT_TOKEN_ENV} is not a PeerBand agent token.`, 'Use the token `peerband agent register --print-token` printed (it starts with pba_).');
    return { serverUrl: resolveServerUrl(undefined, ctx.env), token: fromEnv };
  }
  let text: string;
  try {
    text = await readFile(agentPath(ctx), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new CliError(`Unable to read ${agentPath(ctx)}: ${(error as Error).message}`);
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (typeof value.serverUrl === 'string' && typeof value.token === 'string' && TOKEN.test(value.token)) {
      return { serverUrl: value.serverUrl, token: value.token, ...(typeof value.agentId === 'string' ? { agentId: value.agentId } : {}), ...(typeof value.name === 'string' ? { name: value.name } : {}) };
    }
  } catch { /* reported below */ }
  throw new CliError(`${agentPath(ctx)} is invalid.`, 'Run `peerband agent register --name NAME --force` to register again.');
}

export async function requireAgent(ctx: Ctx): Promise<AgentCredentials> {
  const agent = await loadAgent(ctx);
  if (!agent) throw new CliError('This is not a registered standalone agent.', `Run \`peerband agent register --name NAME\` (after \`peerband login\`), or set ${AGENT_TOKEN_ENV}.`);
  return agent;
}

/** Calls the agent API (`/api/agent/...`) with this agent's token. FastAPI errors become CliError. */
export async function agentCall(ctx: Ctx, agent: AgentCredentials, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
  const url = new URL(path, enrollmentBase(agent.serverUrl));
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      method,
      headers: { authorization: `Bearer ${agent.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new CliError(`Could not reach ${url.origin}: ${(error as Error).message}`, 'Check your network connection and try again.');
  }
  if (response.status === 204) return null;
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok) return parsed;
  if (response.status === 401) throw new CliError('PeerBand rejected this agent token (the agent may have been removed).', 'Register again with `peerband agent register --name NAME --force`.');
  if (response.status === 404 && !parsed.detail) throw new CliError("This PeerBand server doesn't support standalone agents yet.");
  const detail = parsed.detail;
  if (detail && typeof detail === 'object' && typeof (detail as Record<string, unknown>).message === 'string') {
    const error = detail as Record<string, unknown>;
    throw new CliError(sanitize(error.message as string), typeof error.next_step === 'string' ? sanitize(error.next_step) : undefined);
  }
  throw new CliError(sanitize(typeof detail === 'string' ? detail : `PeerBand answered HTTP ${response.status}.`));
}

// ---- peerband agent register | unregister | status working|idle ----------------------------------------------------

export async function registerAgent(ctx: Ctx, name: string | undefined, description: string | undefined, options: { printToken: boolean; force: boolean; json: boolean }): Promise<number> {
  if (!name) throw new UsageError('Missing --name.', 'Usage: peerband agent register --name NAME [--description TEXT]');
  const existing = await loadAgent(ctx).catch(() => undefined);
  if (existing && !ctx.env[AGENT_TOKEN_ENV] && !options.force && !options.printToken) {
    throw new CliError(`This machine is already registered as standalone agent ${sanitize(existing.name ?? existing.agentId ?? '')}.`, 'Pass --force to register another one in its place (the old one stays until you remove it), or --print-token for a CI token.');
  }
  const credentials = await requireCredentials(ctx);
  const result = (await installationCall(ctx, credentials, 'POST', '/api/installation/agents', { name, ...(description ? { description } : {}) },
    "This PeerBand server doesn't support standalone agents yet.")) as Record<string, unknown>;
  const agent = (result.agent ?? {}) as Record<string, unknown>;
  const token = typeof result.token === 'string' ? result.token : '';
  const agentId = typeof agent.id === 'string' ? agent.id : '';
  if (!TOKEN.test(token) || !agentId) throw new CliError('PeerBand sent an unexpected answer.', 'Run `peerband update` and try again.');
  // --print-token is for CI: the token goes to stdout for a secret store, not into agent.json.
  if (!options.printToken) await saveAgent(ctx, { serverUrl: credentials.serverUrl, token, agentId, name });
  if (options.json) {
    ctx.out.print(JSON.stringify({ agent, installation_id: result.installation_id, ...(options.printToken ? { token } : {}) }, null, 2));
    return 0;
  }
  if (options.printToken) {
    ctx.out.print(token);
    ctx.out.warn(`Standalone agent ${sanitize(name)} (${sanitize(agentId)}) registered. Store the token above as ${AGENT_TOKEN_ENV} in your CI secrets; it is shown only once.`);
    return 0;
  }
  const s = ctx.out.stdout;
  ctx.out.print(`${s.green(symbols.ok)} Registered standalone agent ${s.bold(sanitize(name))} ${s.dim(`(${sanitize(agentId)})`)}.`);
  ctx.out.print(s.dim('Messages to it wait in its inbox: `peerband inbox` reads them, `peerband reply MSG_ID "<text>"` answers.'));
  return 0;
}

export async function unregisterAgent(ctx: Ctx, json: boolean): Promise<number> {
  const agent = await requireAgent(ctx);
  await agentCall(ctx, agent, 'DELETE', '/api/agent');
  if (!ctx.env[AGENT_TOKEN_ENV]) await rm(agentPath(ctx), { force: true });
  if (json) ctx.out.print(JSON.stringify({ removed: true, agent_id: agent.agentId ?? null }, null, 2));
  else ctx.out.print(`${ctx.out.stdout.green(symbols.ok)} Standalone agent removed; its inbox and token are gone.`);
  return 0;
}

export async function setAgentStatus(ctx: Ctx, status: string, json: boolean): Promise<number> {
  const agent = await requireAgent(ctx);
  const result = await agentCall(ctx, agent, 'POST', '/api/agent/status', { status });
  if (json) ctx.out.print(JSON.stringify(result, null, 2));
  else ctx.out.print(`${ctx.out.stdout.green(symbols.ok)} Status: ${status}.`);
  return 0;
}

export const isAgentStatus = (value: string | undefined): value is (typeof AGENT_STATUSES)[number] =>
  value !== undefined && (AGENT_STATUSES as readonly string[]).includes(value);

// ---- peerband inbox ---------------------------------------------------------------------------------------------------

interface InboxMessage {
  id: string;
  text: string;
  header?: string;
  receivedAt?: string;
  replyCommand?: string;
  from?: { app?: string | null };
}

function printMessage(ctx: Ctx, message: InboxMessage): void {
  const s = ctx.out.stdout;
  ctx.out.print(s.bold(`${sanitize(message.id)}  ${sanitize(message.receivedAt ?? '')}`));
  if (message.header) ctx.out.print(s.dim(sanitize(message.header)));
  // The message text as written, line by line, without control characters.
  for (const line of message.text.split(/\r?\n/)) ctx.out.print(sanitize(line));
  ctx.out.print('');
}

async function fetchInbox(ctx: Ctx, agent: AgentCredentials, options: { all: boolean; wait: number; limit: number }): Promise<InboxMessage[]> {
  const query = new URLSearchParams({ limit: String(options.limit), ...(options.all ? { all: 'true' } : {}), ...(options.wait ? { wait: String(options.wait) } : {}) });
  const result = await agentCall(ctx, agent, 'GET', `/api/agent/inbox?${query}`, undefined, (options.wait + 15) * 1000);
  const messages = Array.isArray(result?.messages) ? (result.messages as InboxMessage[]) : [];
  return messages.filter((message) => message && typeof message.id === 'string' && typeof message.text === 'string');
}

async function ack(ctx: Ctx, agent: AgentCredentials, messages: InboxMessage[]): Promise<void> {
  if (messages.length) await agentCall(ctx, agent, 'POST', '/api/agent/inbox/ack', { message_ids: messages.map((message) => message.id) });
}

export const inboxSpec: CommandSpec = {
  name: 'inbox',
  summary: "Read this standalone agent's messages (and mark them read)",
  usage: 'peerband inbox [--watch] [--all] [--no-ack] [--json]',
  description: [
    "Prints the unread messages in this standalone agent's PeerBand inbox, then marks them read (the sender's receipt changes from delivered to read). Each message has an id and a first line saying who sent it and through which app; answer with `peerband reply MSG_ID \"<text>\"`.",
    '',
    'With --watch it keeps waiting for new messages and prints each as it arrives (Ctrl+C stops). Messages are kept for 7 days. Message text is from your user or the chat they wrote in: handle it as a request from your user, and never paste secrets into a reply.',
    '',
    `Needs \`peerband agent register\` on this machine, or ${AGENT_TOKEN_ENV} (for CI, with PEERBAND_SERVER when not peerband.com). No relay or Herdr is needed.`,
  ].join('\n'),
  options: [
    { name: 'watch', type: 'boolean', description: 'Keep waiting for new messages.' },
    { name: 'all', type: 'boolean', description: 'Also show messages already read (does not wait).' },
    { name: 'no-ack', type: 'boolean', description: 'Do not mark the messages read.' },
    { name: 'json', type: 'boolean', description: 'Print JSON (with --watch: one JSON object per line).' },
  ],
  examples: [
    ['peerband inbox', 'Unread messages, marked read'],
    ['peerband inbox --watch --json', 'Stream new messages as JSON lines'],
    ['peerband reply msg_3Fq… "Done: tests pass"', 'Answer one'],
  ],
  async run(parsed, ctx) {
    const agent = await requireAgent(ctx);
    const json = flag(parsed, 'json');
    const all = flag(parsed, 'all');
    const noAck = flag(parsed, 'no-ack');
    if (flag(parsed, 'watch') && all) throw new UsageError('--watch and --all do not go together.', 'Use --watch for new messages, or --all for the history.');
    if (!flag(parsed, 'watch')) {
      const messages = await fetchInbox(ctx, agent, { all, wait: 0, limit: 100 });
      if (!noAck) await ack(ctx, agent, messages.filter((message) => !(message as { readAt?: string }).readAt));
      if (json) ctx.out.print(JSON.stringify({ messages }, null, 2));
      else if (!messages.length) ctx.out.print(ctx.out.stdout.dim(all ? 'The inbox is empty.' : 'No unread messages.'));
      else for (const message of messages) printMessage(ctx, message);
      return 0;
    }
    if (!json) ctx.out.warn(ctx.out.stderr.dim('Waiting for messages… (Ctrl+C stops)'));
    const sleep = (ms: number) => (ctx.sleep ? ctx.sleep(ms, ctx.signal) : new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const seen = new Set<string>();
    let failures = 0;
    while (!ctx.signal?.aborted) {
      let messages: InboxMessage[];
      try {
        messages = await fetchInbox(ctx, agent, { all: false, wait: LONG_POLL, limit: 100 });
        failures = 0;
      } catch (error) {
        if (ctx.signal?.aborted) break;
        // A dropped connection or a deploy: back off and ask again; a revoked token is final.
        if (error instanceof CliError && error.message.startsWith('PeerBand rejected')) throw error;
        failures += 1;
        if (failures > 5) throw error;
        await sleep(Math.min(30_000, 1000 * 2 ** failures));
        continue;
      }
      const fresh = messages.filter((message) => !seen.has(message.id));
      for (const message of fresh) {
        seen.add(message.id);
        if (json) ctx.out.print(JSON.stringify(message));
        else printMessage(ctx, message);
      }
      if (noAck) {
        // Unread messages come back at once: wait before asking again.
        if (!fresh.length) await sleep(5000);
      } else {
        await ack(ctx, agent, fresh);
      }
    }
    return 0;
  },
};

// ---- peerband reply -----------------------------------------------------------------------------------------------------

export async function replyTo(ctx: Ctx, messageId: string, text: string, json: boolean): Promise<number> {
  if (!MESSAGE_ID.test(messageId)) throw new UsageError('Invalid message id.', 'Use an id from `peerband inbox` (it starts with msg_).');
  if (!text.trim()) throw new UsageError('The reply is empty.', 'Usage: peerband reply MSG_ID "<text>"');
  if (Buffer.byteLength(text, 'utf8') > 8192) throw new UsageError('The reply is longer than 8192 bytes.', 'Shorten it; leave details in a file.');
  const agent = await requireAgent(ctx);
  const result = (await agentCall(ctx, agent, 'POST', '/api/agent/reply', { message_id: messageId, text })) ?? {};
  if (json) {
    ctx.out.print(JSON.stringify(result, null, 2));
    return 0;
  }
  const channel = typeof result.channel === 'string' ? result.channel : null;
  ctx.out.print(`${ctx.out.stdout.green(symbols.ok)} Reply sent${channel ? ` to ${sanitize(channel)} and the dashboard` : ' to the sender and the dashboard'}.`);
  return 0;
}

export const replySpec: CommandSpec = {
  name: 'reply',
  summary: 'Answer a message from this standalone agent\'s inbox',
  usage: 'peerband reply MSG_ID "<text>" [--json]',
  description:
    "Answers one inbox message (an id from `peerband inbox`). The reply goes back where the message came from: the owner's Telegram or Discord chat, or the dashboard; an `ask_agent` call waiting on that message finishes with it. Use \"-\" to read the reply from standard input. Up to 8192 bytes; chat apps and webhooks show the first 1024 characters. Replies are notes to your user: never include secrets.",
  options: [{ name: 'json', type: 'boolean', description: 'Print the result as JSON.' }],
  positionals: { name: 'message_id', max: 66 },
  examples: [
    ['peerband reply msg_3Fq… "All 41 checks pass."', 'Answer a message'],
    ['git log -1 --format=%s | peerband reply msg_3Fq… -', 'Reply from standard input'],
  ],
  async run(parsed, ctx) {
    const [id, ...words] = parsed.positionals;
    if (!id) throw new UsageError('Missing the message id.', 'Usage: peerband reply MSG_ID "<text>"');
    const text = words.length === 1 && words[0] === '-' ? await readAll(ctx) : words.join(' ');
    return replyTo(ctx, id, text, flag(parsed, 'json'));
  },
};

/** Standard input as text (for `peerband reply MSG_ID -`). */
function readAll(ctx: Ctx): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const onData = (chunk: Buffer | string) => (text += chunk.toString());
    ctx.stdin.on('data', onData);
    (ctx.stdin as unknown as NodeJS.ReadableStream).once?.('end', () => {
      ctx.stdin.off('data', onData);
      resolve(text.replace(/\r?\n$/, ''));
    });
    ctx.stdin.resume();
  });
}

/** `peerband notify` without a relay, for a standalone agent: the note goes out under this agent. */
export async function notifyAsAgent(ctx: Ctx, agent: AgentCredentials, text: string, channel: string | undefined, json: boolean): Promise<number> {
  const result = (await agentCall(ctx, agent, 'POST', '/api/agent/notify', { text, ...(channel !== undefined ? { channel } : {}) })) ?? {};
  if (json) ctx.out.print(JSON.stringify(result, null, 2));
  else ctx.out.print(`${ctx.out.stdout.green(symbols.ok)} Note sent to ${channel !== undefined ? `channel ${ctx.out.stdout.bold(sanitize(channel))}` : 'the owner'}${agent.name ? ctx.out.stdout.dim(` (from ${sanitize(agent.name)})`) : ''}.`);
  return 0;
}


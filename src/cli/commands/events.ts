import { enrollmentBase, type Credentials } from '../../core/index.js';
import { flag, str } from '../args.js';
import { sanitize } from '../output.js';
import { CliError, type CommandSpec, type Ctx, UsageError } from '../types.js';
import { requireCredentials } from './shared.js';
import { installationArg } from './tools.js';

/*
 * `peerband events`: a machine's agent events, live, from GET /api/installation/events (server-sent events, by this
 * machine's credential). The same stream as the dashboard's: status changes, agent list changes, notes (owner only)
 * and the machine going online or offline. Metadata and note text only, never terminal output.
 */

export const NO_EVENTS_SUPPORT = "This PeerBand server doesn't stream events to the CLI yet.";

/** Waits before reconnecting after the stream drops: the server's `retry:` hint first, then longer, up to 30 s. */
const RETRY_MS = 3000;
const MAX_RETRY_MS = 30_000;

export interface StreamEvent { id?: string; data: Record<string, unknown> }

/** Splits server-sent events out of a text buffer; returns the complete events and the unfinished rest. */
export function parseSse(buffer: string): { events: StreamEvent[]; rest: string; retry?: number } {
  const normalized = buffer.replace(/\r\n?/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: StreamEvent[] = [];
  let retry: number | undefined;
  for (const block of blocks) {
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'id') id = value;
      else if (field === 'data') data.push(value);
      else if (field === 'retry' && /^\d{1,7}$/.test(value)) retry = Number(value);
    }
    if (!data.length) continue;
    try {
      const parsed = JSON.parse(data.join('\n')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push({ ...(id !== undefined ? { id } : {}), data: parsed as Record<string, unknown> });
    } catch {
      // Not ours; skip it.
    }
  }
  return { events, rest, ...(retry !== undefined ? { retry } : {}) };
}

const text = (value: unknown, max = 200): string => (typeof value === 'string' ? sanitize(value).slice(0, max) : '');

function time(value: unknown): string {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toTimeString().slice(0, 8) : '--:--:--';
}

/** One event as a line of text. Labels and notes are untrusted text from the machine, printed without control characters. */
export function describe(event: Record<string, unknown>): string {
  const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;
  const agent = text(data.label) || text(data.agentId);
  switch (event.name) {
    case 'agent.status_changed':
      return `${agent} (${text(data.agentId)}): ${data.previousStatus ? `${text(data.previousStatus)} → ` : ''}${text(data.status)}`;
    case 'agent.notified':
      return `note${data.agentId ? ` from ${text(data.agentId)}` : ''}${data.channel ? ` to ${text(data.channel)}` : ''}: ${text(data.text, 1024)}`;
    case 'agents.changed':
      return 'the agent list changed (run `peerband agents`)';
    case 'machine.online':
      return 'machine is online';
    case 'machine.offline':
      return 'machine is offline';
    default:
      return text(event.name);
  }
}

class StreamClosed extends Error {}
/** A failure worth retrying once the stream has worked: the network, or the server restarting. */
class Transient extends CliError {}

async function openStream(ctx: Ctx, credentials: Credentials, query: URLSearchParams, lastId: string | undefined, signal: AbortSignal): Promise<Response> {
  const url = new URL(`/api/installation/events${query.size ? `?${query}` : ''}`, enrollmentBase(credentials.serverUrl));
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      headers: { authorization: `Bearer ${credentials.credential}`, accept: 'text/event-stream', ...(lastId ? { 'last-event-id': lastId } : {}) },
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new StreamClosed();
    throw new Transient(`Could not reach ${url.origin}: ${(error as Error).message}`, 'Check your network connection and try again.');
  }
  if (response.ok) return response;
  if (response.status === 401) throw new CliError("PeerBand rejected this machine's credential (it may have been revoked).", 'Run `peerband login` again to sign in.');
  if (response.status === 404 || response.status === 405) throw new CliError(NO_EVENTS_SUPPORT, 'Use the dashboard for live updates for now.');
  const parsed = (await response.json().catch(() => ({}))) as { detail?: unknown };
  const detail = parsed.detail && typeof parsed.detail === 'object' ? (parsed.detail as Record<string, unknown>) : undefined;
  if (detail && typeof detail.message === 'string') throw new CliError(sanitize(detail.message), typeof detail.next_step === 'string' ? sanitize(detail.next_step) : undefined);
  if (response.status >= 500) throw new Transient(`PeerBand answered HTTP ${response.status}.`, 'Try again in a moment.');
  throw new CliError(`PeerBand answered HTTP ${response.status}.`, 'Try again in a moment.');
}

async function watch(ctx: Ctx, options: { installation?: string; here: boolean; json: boolean; count?: number }): Promise<number> {
  const credentials = await requireCredentials(ctx);
  const target = installationArg(credentials, options);
  const query = new URLSearchParams();
  if (typeof target.installation_id === 'string') query.set('installation_id', target.installation_id);
  const s = ctx.out.stdout;
  const sleep = (ms: number) => (ctx.sleep ? ctx.sleep(ms, ctx.signal) : new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastId: string | undefined;
  let retry = RETRY_MS;
  let delay = RETRY_MS;
  let seen = 0;
  let greeted = false;
  for (;;) {
    if (ctx.signal?.aborted) return 130;
    const abort = new AbortController();
    const stop = () => abort.abort();
    ctx.signal?.addEventListener('abort', stop, { once: true });
    try {
      const response = await openStream(ctx, credentials, query, lastId, abort.signal);
      if (!response.body) throw new CliError('PeerBand sent an empty event stream.', 'Try again; run `peerband update` if it keeps happening.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSse(buffer);
        buffer = parsed.rest;
        if (parsed.retry !== undefined) retry = Math.max(1000, parsed.retry);
        for (const event of parsed.events) {
          const name = event.data.name;
          if (event.id !== undefined) lastId = event.id;
          if (name === 'hello') {
            delay = retry;
            const hello = (event.data.data ?? {}) as Record<string, unknown>;
            if (options.json) ctx.out.print(JSON.stringify(event.data));
            else if (!greeted) {
              const machine = typeof target.installation_id === 'string' ? sanitize(target.installation_id) : 'this machine';
              ctx.out.print(s.dim(`Watching ${machine} (${text(hello.role)}, ${hello.online ? 'online' : 'offline'}). Press Ctrl+C to stop.`));
              if (hello.eventsSupported === false && hello.online) ctx.out.warn(s.dim("This machine's relay does not send events; run `peerband update` on it."));
            } else if (hello.replay === 'partial') ctx.out.warn(s.dim('Reconnected; some events were missed. Run `peerband agents` for the current state.'));
            greeted = true;
            continue;
          }
          if (name === 'access.revoked') {
            if (options.json) ctx.out.print(JSON.stringify(event.data));
            throw new CliError('Access to this machine ended (the share was removed or this machine was logged out).', 'Run `peerband machines` to see the machines you can watch.');
          }
          if (options.json) ctx.out.print(JSON.stringify(event.data));
          else ctx.out.print(`${s.dim(time(event.data.timestamp))}  ${describe(event.data)}`);
          seen += 1;
          if (options.count !== undefined && seen >= options.count) {
            abort.abort();
            return 0;
          }
        }
      }
    } catch (error) {
      if (error instanceof StreamClosed || ctx.signal?.aborted) return 130;
      // Once the stream has worked, network trouble and server restarts (deploys) are retried.
      if (error instanceof CliError && !(error instanceof Transient && greeted)) throw error;
      if (abort.signal.aborted) return 130;
      // The stream broke mid-way; reconnect below.
    } finally {
      ctx.signal?.removeEventListener('abort', stop);
    }
    if (!options.json) ctx.out.warn(s.dim(`The event stream closed; reconnecting in ${Math.round(delay / 1000)} s…`));
    await sleep(delay);
    delay = Math.min(MAX_RETRY_MS, delay * 2);
  }
}

export const spec: CommandSpec = {
  name: 'events',
  summary: "Stream a machine's agent events live",
  usage: 'peerband events [--installation ID | --here] [--json] [--count N]',
  description: [
    "Prints a machine's events as they happen: an agent's status changed (working, idle, blocked, done), the agent list changed, an agent or you sent the owner a note, or the machine went online or offline. It is the dashboard's live stream, by this machine's login, and it reconnects by itself (with the last event id, so nothing in the short replay window is lost).",
    '',
    'Without --installation it watches this machine. Notes are shown to the owner only; on a machine shared with you, you get status events only. Events carry metadata and note text, never terminal output: read that with `peerband agent output`. Labels and notes are untrusted text.',
    '',
    "--json prints one JSON object per line, as the server sent it: first a hello ({name: \"hello\", data: {eventsSupported, online, role, replay}}), then events ({eventId, name, timestamp, data, cursor}).",
  ].join('\n'),
  options: [
    { name: 'installation', type: 'string', valueName: 'ID', description: 'The machine to watch (installation_id from `peerband machines`). Default: this machine.' },
    { name: 'here', type: 'boolean', description: 'Watch this machine (the default).' },
    { name: 'json', type: 'boolean', description: 'One JSON object per line, for scripts.' },
    { name: 'count', type: 'string', valueName: 'N', description: 'Stop after N events (1 to 10000). Default: run until Ctrl+C.' },
  ],
  examples: [
    ['peerband events', "This machine's events, live"],
    ['peerband events --installation 1f0c… --json', 'Another machine, as JSON lines'],
    ['peerband events --count 1 --json', 'Wait for the next event, print it, and exit'],
  ],
  notes: ['Needs `peerband login`. Old relays do not send events; the hello line says so (`eventsSupported: false`).'],
  async run(parsed, ctx) {
    if (parsed.positionals.length) throw new UsageError(`Unexpected argument "${sanitize(parsed.positionals[0]!)}".`, 'Usage: peerband events [--installation ID | --here] [--json] [--count N]');
    const raw = str(parsed, 'count');
    const count = raw === undefined ? undefined : Number(raw);
    if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10_000)) throw new UsageError(`Invalid --count value "${sanitize(raw!)}".`, 'Use a whole number from 1 to 10000.');
    const installation = str(parsed, 'installation');
    if (installation !== undefined && !/^[^\u0000-\u001f\u007f]{1,256}$/.test(installation)) throw new UsageError('Invalid --installation value.', 'Use an installation_id from `peerband machines`.');
    return watch(ctx, { ...(installation !== undefined ? { installation } : {}), here: flag(parsed, 'here'), json: flag(parsed, 'json'), ...(count !== undefined ? { count } : {}) });
  },
};

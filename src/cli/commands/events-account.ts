import type { Credentials } from '../../core/index.js';
import { sanitize } from '../output.js';
import { CliError, type Ctx, UsageError } from '../types.js';
import { requireCredentials } from './shared.js';
import { callTool, printResult, ToolError, type ToolArgs, type ToolResult } from './tools.js';

/*
 * `peerband events poll | stream | webhook`: the account's events (every machine it owns or has a share on, and its
 * standalone agents) through the get_events and *_events tools, the same ones MCP clients without MCP Events use.
 * A cursor resumes where the last call stopped, across restarts of the CLI and of the server (24 hours of history).
 */

export const EVENT_NAMES = ['agent.status_changed', 'agent.notified', 'message.received', 'machine.online', 'machine.offline'] as const;
/** The server holds a get_events call open at most this long. */
export const MAX_WAIT_SECONDS = 50;

export interface FeedOptions {
  cursor?: string;
  names?: string[];
  machine?: string;
  agent?: string;
  maxAge?: number;
  max?: number;
}

const ID = /^[^\u0000-\u001f\u007f]{1,256}$/;

function feedArgs(options: FeedOptions): ToolArgs {
  return {
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    ...(options.names ? { names: options.names } : {}),
    ...(options.machine ? { machine_id: options.machine } : {}),
    ...(options.agent ? { agent_id: options.agent } : {}),
    ...(options.maxAge !== undefined ? { max_age_seconds: options.maxAge } : {}),
    ...(options.max !== undefined ? { max_events: options.max } : {}),
  };
}

export function parseNames(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(',').map((name) => name.trim()).filter(Boolean);
  const unknown = names.find((name) => !(EVENT_NAMES as readonly string[]).includes(name));
  if (!names.length || unknown !== undefined) throw new UsageError(`Unknown event name "${sanitize(unknown ?? raw)}".`, `Use any of: ${EVENT_NAMES.join(', ')}.`);
  return names;
}

export function parseCount(raw: string | undefined, flagName: string, low: number, high: number): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < low || value > high) throw new UsageError(`Invalid --${flagName} value "${sanitize(raw)}".`, `Use a whole number from ${low} to ${high}.`);
  return value;
}

export function parseId(raw: string | undefined, flagName: string): string | undefined {
  if (raw !== undefined && !ID.test(raw)) throw new UsageError(`Invalid --${flagName} value.`, flagName === 'machine' ? 'Use an installation_id from `peerband machines`.' : 'Use an agent id from `peerband agents`.');
  return raw;
}

const text = (value: unknown, max = 200): string => (typeof value === 'string' ? sanitize(value).slice(0, max).replace(/\s+/g, ' ') : '');

/** One account event as a line: its summary (built by the server from metadata), or the note text. */
export function describeAccountEvent(event: Record<string, unknown>): string {
  const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;
  const where = text(data.machineName) || text(data.machineId);
  switch (event.name) {
    case 'agent.notified':
      return `note from ${text(data.agentId) || 'an agent'} on ${where}: ${text(data.text, 1024)}`;
    case 'message.received':
      return `message for ${text(data.agentId)} on ${where}: ${text(data.preview, 300)}`;
    default:
      return text(data.summary, 300) || text(event.name);
  }
}

function time(value: unknown): string {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toTimeString().slice(0, 8) : '--:--:--';
}

async function getEvents(ctx: Ctx, credentials: Credentials, args: ToolArgs, waitSeconds: number): Promise<ToolResult> {
  return callTool(ctx, credentials, 'get_events', { ...args, ...(waitSeconds > 0 ? { wait_seconds: waitSeconds } : {}) }, (waitSeconds + 20) * 1000);
}

/** `peerband events poll`: one get_events call, printed as the tool's JSON result. */
export async function poll(ctx: Ctx, options: FeedOptions & { wait?: number }): Promise<number> {
  const credentials = await requireCredentials(ctx);
  try {
    printResult(ctx, await getEvents(ctx, credentials, feedArgs(options), options.wait ?? 0));
    return 0;
  } catch (error) {
    if (error instanceof ToolError) {
      printResult(ctx, { error: error.body });
      ctx.out.fail(error.message, error.hint);
      return 1;
    }
    throw error;
  }
}

const RETRY_MS = 3000;
const MAX_RETRY_MS = 30_000;

/**
 * `peerband events stream`: get_events in a loop, each call held open up to 50 s, so events print as they happen.
 * Resumes from the cursor after network trouble or a deploy. --json prints {eventId, name, timestamp, data, cursor}
 * per line; persist the last cursor and pass it back with --cursor to continue later without gaps.
 */
export async function stream(ctx: Ctx, options: FeedOptions & { json: boolean; count?: number }): Promise<number> {
  const credentials = await requireCredentials(ctx);
  const s = ctx.out.stdout;
  const sleep = (ms: number) => (ctx.sleep ? ctx.sleep(ms, ctx.signal) : new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let cursor = options.cursor;
  let seen = 0;
  let delay = RETRY_MS;
  let first = true;
  if (!options.json) ctx.out.print(s.dim('Watching every machine and agent on this account. Press Ctrl+C to stop.'));
  for (;;) {
    if (ctx.signal?.aborted) return 130;
    let result: ToolResult;
    try {
      // The first call (without a cursor) only fixes the starting point unless --max-age asks for history.
      result = await getEvents(ctx, credentials, feedArgs({ ...options, ...(cursor !== undefined ? { cursor } : {}) }), first && cursor === undefined && options.maxAge === undefined ? 0 : MAX_WAIT_SECONDS);
      delay = RETRY_MS;
    } catch (error) {
      if (ctx.signal?.aborted) return 130;
      if (error instanceof ToolError && error.body.code !== 'rate_limited') throw error;
      if (error instanceof CliError && !(error instanceof ToolError) && !error.message.startsWith('Could not reach') && !/HTTP 5\d\d/.test(error.message)) throw error;
      if (!options.json) ctx.out.warn(s.dim(`Lost the connection; retrying in ${Math.round(delay / 1000)} s…`));
      await sleep(delay);
      delay = Math.min(MAX_RETRY_MS, delay * 2);
      continue;
    }
    first = false;
    if (result.truncated === true && cursor !== undefined) ctx.out.warn(s.dim('Some events were missed (older than the 24 hours PeerBand keeps). Run `peerband agents` for the current state.'));
    const events = Array.isArray(result.events) ? (result.events as Record<string, unknown>[]) : [];
    for (const event of events) {
      if (options.json) ctx.out.print(JSON.stringify(event));
      else ctx.out.print(`${s.dim(time(event.timestamp))}  ${describeAccountEvent(event)}`);
      seen += 1;
      if (options.count !== undefined && seen >= options.count) return 0;
    }
    if (typeof result.cursor === 'string') cursor = result.cursor;
    if (result.has_more !== true && typeof result.next_poll_ms === 'number' && result.next_poll_ms > 0) await sleep(Math.min(result.next_poll_ms, 60_000));
  }
}

/** `peerband events webhook add | list | remove`: MCP Events webhook subscriptions (subscribe_events and friends). */
export async function webhook(ctx: Ctx, action: string | undefined, options: { url?: string; event?: string; secret?: string; ttl?: number; machine?: string; agent?: string; statuses?: string[] }): Promise<number> {
  const credentials = await requireCredentials(ctx);
  const filters: Record<string, unknown> = {
    ...(options.machine ? { machineId: options.machine } : {}),
    ...(options.agent ? { agentId: options.agent } : {}),
    ...(options.statuses ? { statuses: options.statuses } : {}),
  };
  const usage = 'Usage: peerband events webhook add URL --event NAME | list | remove URL --event NAME';
  let call: Promise<ToolResult>;
  if (action === 'list') {
    call = callTool(ctx, credentials, 'list_event_subscriptions', {});
  } else if (action === 'add' || action === 'remove') {
    if (!options.url) throw new UsageError('Missing the webhook URL.', usage);
    if (!options.event) throw new UsageError('Missing --event NAME.', `Use one of: ${EVENT_NAMES.join(', ')}.`);
    parseNames(options.event);
    const base = { name: options.event, url: options.url, ...(Object.keys(filters).length ? { arguments: filters } : {}) };
    call = action === 'add'
      ? callTool(ctx, credentials, 'subscribe_events', { ...base, ...(options.secret ? { secret: options.secret } : {}), ...(options.ttl !== undefined ? { ttl_seconds: options.ttl } : {}) }, 45_000)
      : callTool(ctx, credentials, 'unsubscribe_events', base);
  } else {
    throw new UsageError(action ? `Unknown webhook action "${sanitize(action)}".` : 'Missing the webhook action.', usage);
  }
  try {
    printResult(ctx, await call);
    return 0;
  } catch (error) {
    if (error instanceof ToolError) {
      printResult(ctx, { error: error.body });
      ctx.out.fail(error.message, error.hint);
      return 1;
    }
    throw error;
  }
}

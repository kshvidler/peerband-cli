import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { saveCredentials } from '../src/core/index.js';
import { describe as describeEvent, parseSse } from '../src/cli/commands/events.js';
import { cleanupAll, runCli, tempDir } from './cli-helpers.js';

afterEach(cleanupAll);

interface Opened { url: URL; headers: Headers }

async function loggedIn(): Promise<NodeJS.ProcessEnv> {
  const home = await tempDir();
  await saveCredentials({ serverUrl: 'https://peerband.com', installationId: 'inst-here', credential: 'machine-secret', machineName: 'work-box' }, join(home, 'credentials.json'));
  return { PEERBAND_CONFIG_HOME: home };
}

const sse = (data: unknown, id?: number) => `${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
const hello = (extra: Record<string, unknown> = {}) => sse({ eventId: 'h', name: 'hello', timestamp: 'x', data: { eventsSupported: true, online: true, role: 'owner', replay: 'none', ...extra } });
const status = (cursor: number, to = 'idle') => sse({ eventId: `e${cursor}`, name: 'agent.status_changed', timestamp: '2026-12-23T10:00:00Z', data: { agentId: 'a1', status: to, previousStatus: 'working', label: 'reviewer' }, cursor: String(cursor) }, cursor);

/** A server that answers each stream request with the next list of chunks (or an error status). */
function server(replies: Array<string[] | { status: number; body?: unknown }>, opened: Opened[] = []): typeof fetch {
  let n = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    opened.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
    const reply = replies[Math.min(n++, replies.length - 1)]!;
    if (!Array.isArray(reply)) return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split chunks mid-event, as a network would.
        for (const chunk of reply) for (const piece of [chunk.slice(0, 7), chunk.slice(7)]) controller.enqueue(encoder.encode(piece));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
}

const noSleep = { sleep: async () => {} };

describe('peerband events', () => {
  it('parses server-sent events across chunks and skips comments', () => {
    const first = parseSse('retry: 3000\ndata: {"name":"hello"}\n\n: keepalive\n\nid: 7\ndata: {"na');
    expect(first.events).toEqual([{ data: { name: 'hello' } }]);
    expect(first.retry).toBe(3000);
    const second = parseSse(`${first.rest}me":"x"}\r\n\r\n`);
    expect(second.events).toEqual([{ id: '7', data: { name: 'x' } }]);
    expect(second.rest).toBe('');
  });

  it('describes events as one clean line', () => {
    expect(describeEvent({ name: 'agent.status_changed', data: { agentId: 'a1', label: 'rev\u001b[31m', status: 'idle', previousStatus: 'working' } })).toBe('rev [31m (a1): working → idle');
    expect(describeEvent({ name: 'agent.notified', data: { agentId: null, text: 'Done\nnow', channel: 'deploys' } })).toBe('note to deploys: Done now');
    expect(describeEvent({ name: 'machine.offline', data: {} })).toBe('machine is offline');
  });

  it("streams this machine's events with the machine credential and prints JSON lines", async () => {
    const env = await loggedIn();
    const opened: Opened[] = [];
    const result = await runCli(['events', '--json', '--count', '2'], { env, overrides: { fetch: server([[hello(), ': keepalive\n\n', status(11), status(12, 'blocked')]], opened), ...noSleep } });
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as { name: string; cursor?: string });
    expect(lines.map((line) => line.name)).toEqual(['hello', 'agent.status_changed', 'agent.status_changed']);
    expect(lines[2]!.cursor).toBe('12');
    expect(opened[0]!.url.pathname).toBe('/api/installation/events');
    expect(opened[0]!.url.search).toBe('');
    expect(opened[0]!.headers.get('authorization')).toBe('Bearer machine-secret');
    expect(result.stdout + result.stderr).not.toContain('machine-secret');
  });

  it('watches another machine with --installation and prints readable lines', async () => {
    const env = await loggedIn();
    const opened: Opened[] = [];
    const result = await runCli(['events', '--installation', 'inst-2', '--count', '1'], { env, overrides: { fetch: server([[hello({ role: 'guest' }), status(3)]], opened), ...noSleep } });
    expect(result.code).toBe(0);
    expect(opened[0]!.url.searchParams.get('installation_id')).toBe('inst-2');
    expect(result.stdout).toContain('Watching inst-2 (guest, online)');
    expect(result.stdout).toContain('reviewer (a1): working → idle');
    const here = await runCli(['events', '--here', '--count', '1'], { env, overrides: { fetch: server([[hello(), status(3)]], opened), ...noSleep } });
    expect(here.code).toBe(0);
    expect(opened[1]!.url.searchParams.get('installation_id')).toBe('inst-here');
  });

  it('reconnects with the last event id when the stream drops', async () => {
    const env = await loggedIn();
    const opened: Opened[] = [];
    const fetch = server([[hello(), status(5)], [hello({ replay: 'complete' }), status(6)]], opened);
    const result = await runCli(['events', '--count', '2', '--json'], { env, overrides: { fetch, ...noSleep } });
    expect(result.code).toBe(0);
    expect(opened).toHaveLength(2);
    expect(opened[0]!.headers.get('last-event-id')).toBeNull();
    expect(opened[1]!.headers.get('last-event-id')).toBe('5');
  });

  it('stops when access ends, and reports server errors with their next step', async () => {
    const env = await loggedIn();
    const revoked = await runCli(['events'], { env, overrides: { fetch: server([[hello(), sse({ eventId: 'r', name: 'access.revoked', timestamp: 'x', data: {} })]]), ...noSleep } });
    expect(revoked.code).toBe(1);
    expect(revoked.stderr).toContain('Access to this machine ended');
    const forbidden = await runCli(['events', '--installation', 'nope'], { env, overrides: { fetch: server([{ status: 403, body: { detail: { code: 'forbidden', message: 'Installation is not owned by or shared with this account.', next_step: 'Run `peerband machines`.' } } }]) } });
    expect(forbidden.code).toBe(1);
    expect(forbidden.stderr).toContain('not owned by or shared with');
    const old = await runCli(['events'], { env, overrides: { fetch: server([{ status: 404 }]) } });
    expect(old.stderr).toContain("doesn't stream events");
    const rejected = await runCli(['events'], { env, overrides: { fetch: server([{ status: 401 }]) } });
    expect(rejected.stderr).toContain('peerband login');
  });

  it('checks its arguments', async () => {
    const env = await loggedIn();
    expect((await runCli(['events', '--count', '0'], { env })).code).toBe(2);
    expect((await runCli(['events', '--here', '--installation', 'x'], { env, overrides: { fetch: server([[hello()]]) } })).code).toBe(1);
  });
});

describe('peerband events poll | stream | webhook', () => {
  interface Call { tool: string; body: Record<string, unknown> }
  /** Answers POST /api/installation/tools/{tool} with the next reply for that tool. */
  function tools(replies: Record<string, Array<Record<string, unknown> | { status: number; body: unknown }>>, calls: Call[] = []): typeof fetch {
    const used: Record<string, number> = {};
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const tool = decodeURIComponent(new URL(String(input)).pathname.split('/').pop()!);
      calls.push({ tool, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      const list = replies[tool] ?? [{ status: 404, body: {} }];
      const reply = list[Math.min(used[tool] = (used[tool] ?? -1) + 1, list.length - 1)]!;
      if ('status' in reply && typeof reply.status === 'number' && 'body' in reply) return new Response(JSON.stringify(reply.body), { status: reply.status });
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
  }
  const event = (n: number) => ({ eventId: `e${n}`, name: 'agent.notified', timestamp: '2026-12-27T10:00:00Z', data: { agentId: 'a1', machineName: 'office', text: `note ${n}` }, cursor: `ep.${n}` });

  it('poll passes the cursor, filters and wait, and prints the tool result', async () => {
    const env = await loggedIn();
    const calls: Call[] = [];
    const result = await runCli(['events', 'poll', '--cursor', 'ep.4', '--wait', '30', '--names', 'agent.notified,machine.online', '--machine', 'inst-2'], { env, overrides: { fetch: tools({ get_events: [{ events: [event(5)], cursor: 'ep.5', truncated: false, has_more: false, next_poll_ms: 0 }] }, calls) } });
    expect(result.code).toBe(0);
    expect(calls[0]).toEqual({ tool: 'get_events', body: { cursor: 'ep.4', names: ['agent.notified', 'machine.online'], machine_id: 'inst-2', wait_seconds: 30 } });
    expect(JSON.parse(result.stdout).cursor).toBe('ep.5');
  });

  it('poll rejects unknown event names', async () => {
    const env = await loggedIn();
    const result = await runCli(['events', 'poll', '--names', 'agent.nope'], { env, overrides: { fetch: tools({}) } });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Unknown event name');
  });

  it('stream starts from now, then follows the cursor and prints JSON lines', async () => {
    const env = await loggedIn();
    const calls: Call[] = [];
    const fetch = tools({ get_events: [
      { events: [], cursor: 'ep.1', truncated: false, has_more: false, next_poll_ms: 5000 },
      { events: [event(2)], cursor: 'ep.2', truncated: false, has_more: false, next_poll_ms: 0 },
      { events: [event(3)], cursor: 'ep.3', truncated: false, has_more: false, next_poll_ms: 0 },
    ] }, calls);
    const result = await runCli(['events', 'stream', '--json', '--count', '2'], { env, overrides: { fetch, ...noSleep } });
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split('\n').map((line) => (JSON.parse(line) as { cursor: string }).cursor)).toEqual(['ep.2', 'ep.3']);
    expect(calls.map((c) => c.body)).toEqual([{}, { cursor: 'ep.1', wait_seconds: 50 }, { cursor: 'ep.2', wait_seconds: 50 }]);
  });

  it('stream retries after a server error and keeps its cursor', async () => {
    const env = await loggedIn();
    const calls: Call[] = [];
    const fetch = tools({ get_events: [
      { events: [event(1)], cursor: 'ep.1', truncated: false, has_more: false, next_poll_ms: 0 },
      { status: 502, body: {} },
      { events: [event(2)], cursor: 'ep.2', truncated: false, has_more: false, next_poll_ms: 0 },
    ] }, calls);
    const result = await runCli(['events', 'stream', '--cursor', 'ep.0', '--count', '2'], { env, overrides: { fetch, ...noSleep } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('note from a1 on office: note 2');
    expect(calls[2]!.body.cursor).toBe('ep.1');
  });

  it('webhook add, list and remove call the subscription tools', async () => {
    const env = await loggedIn();
    const calls: Call[] = [];
    const fetch = tools({
      subscribe_events: [{ id: 'sub_1', name: 'agent.status_changed', refresh_before: 'x', secret: 'whsec_abc' }],
      list_event_subscriptions: [{ subscriptions: [] }],
      unsubscribe_events: [{ removed: true, name: 'agent.status_changed' }],
    }, calls);
    const add = await runCli(['events', 'webhook', 'add', 'https://hooks.example/x', '--event', 'agent.status_changed', '--statuses', 'idle,blocked', '--ttl', '600'], { env, overrides: { fetch } });
    expect(add.code).toBe(0);
    expect(calls[0]).toEqual({ tool: 'subscribe_events', body: { name: 'agent.status_changed', url: 'https://hooks.example/x', arguments: { statuses: ['idle', 'blocked'] }, ttl_seconds: 600 } });
    expect((await runCli(['events', 'webhook', 'list'], { env, overrides: { fetch } })).code).toBe(0);
    expect((await runCli(['events', 'webhook', 'remove', 'https://hooks.example/x', '--event', 'agent.status_changed'], { env, overrides: { fetch } })).code).toBe(0);
    expect(calls.map((c) => c.tool)).toEqual(['subscribe_events', 'list_event_subscriptions', 'unsubscribe_events']);
    const missing = await runCli(['events', 'webhook', 'add', 'https://hooks.example/x'], { env, overrides: { fetch } });
    expect(missing.stderr).toContain('--event');
  });
});

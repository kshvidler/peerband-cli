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

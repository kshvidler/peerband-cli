import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveCredentials } from '../src/core/index.js';
import { cleanupAll, runCli, tempDir } from './cli-helpers.js';

afterEach(cleanupAll);

const TOKEN = 'pba_0123456789abcdefghijklmnopqrstuvwxyzABCD';
const MESSAGE = {
  id: 'msg_3FqA1b2C3d4E5f6G', agentId: 'sa_agent0123456789ab', text: 'Run the nightly checks\nthen report',
  from: { role: 'owner', app: 'Telegram' }, receivedAt: '2026-12-23T10:00:00Z', readAt: null, repliedAt: null,
  replyChannel: 'telegram', replyCommand: 'peerband reply msg_3FqA1b2C3d4E5f6G "<your reply>"',
  header: '[PeerBand inbox] From your user, the owner of this PeerBand account, sent through PeerBand via Telegram.',
};

interface Call { method: string; path: string; body: unknown; auth: string | null }

/** A PeerBand server: `reply(method, path, body, n)` answers the n-th call to that path. */
function server(reply: (method: string, path: string, body: unknown, n: number) => { status?: number; body?: unknown }, calls: Call[] = []): typeof fetch {
  const counts = new Map<string, number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as unknown : undefined;
    const path = url.pathname + url.search;
    calls.push({ method, path, body, auth: new Headers(init?.headers).get('authorization') });
    const n = (counts.get(url.pathname) ?? 0) + 1;
    counts.set(url.pathname, n);
    const { status = 200, body: out } = reply(method, url.pathname, body, n);
    return new Response(status === 204 ? null : JSON.stringify(out ?? {}), { status });
  }) as typeof fetch;
}

async function home(options: { loggedIn?: boolean; agent?: boolean } = {}): Promise<{ env: NodeJS.ProcessEnv; dir: string }> {
  const dir = await tempDir();
  if (options.loggedIn !== false) {
    await saveCredentials({ serverUrl: 'https://peerband.com', installationId: 'inst-here', credential: 'machine-secret' }, join(dir, 'credentials.json'));
  }
  if (options.agent) {
    await writeFile(join(dir, 'agent.json'), JSON.stringify({ serverUrl: 'https://peerband.com', token: TOKEN, agentId: 'sa_agent0123456789ab', name: 'ci-bot' }));
  }
  return { env: { PEERBAND_CONFIG_HOME: dir }, dir };
}

describe('standalone agents from the CLI', () => {
  it('registers with the machine login and stores the agent token', async () => {
    const { env, dir } = await home();
    const calls: Call[] = [];
    const fetch = server(() => ({ status: 201, body: { agent: { id: 'sa_agent0123456789ab', label: 'ci-bot' }, token: TOKEN, installation_id: 'sx_space' } }), calls);
    const result = await runCli(['agent', 'register', '--name', 'ci-bot', '--description', 'Nightly checks'], { env, overrides: { fetch } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Registered standalone agent ci-bot');
    expect(result.stdout + result.stderr).not.toContain(TOKEN);
    expect(calls).toEqual([{ method: 'POST', path: '/api/installation/agents', body: { name: 'ci-bot', description: 'Nightly checks' }, auth: 'Bearer machine-secret' }]);
    expect(JSON.parse(await readFile(join(dir, 'agent.json'), 'utf8'))).toMatchObject({ token: TOKEN, agentId: 'sa_agent0123456789ab', name: 'ci-bot' });
    // A second registration needs --force.
    const again = await runCli(['agent', 'register', '--name', 'other'], { env, overrides: { fetch } });
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('--force');
  });

  it('prints the token for CI with --print-token and does not store it', async () => {
    const { env, dir } = await home();
    const fetch = server(() => ({ status: 201, body: { agent: { id: 'sa_agent0123456789ab' }, token: TOKEN, installation_id: 'sx_space' } }));
    const result = await runCli(['agent', 'register', '--name', 'nightly', '--print-token'], { env, overrides: { fetch } });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(TOKEN);
    expect(result.stderr).toContain('PEERBAND_AGENT_TOKEN');
    expect(existsSync(join(dir, 'agent.json'))).toBe(false);
  });

  it('reads the inbox, prints each message with its header, and marks them read', async () => {
    const { env } = await home({ agent: true });
    const calls: Call[] = [];
    const fetch = server((_method, path) => (path === '/api/agent/inbox' ? { body: { agent_id: 'sa_agent0123456789ab', messages: [MESSAGE] } } : { body: { acked: [MESSAGE.id] } }), calls);
    const result = await runCli(['inbox'], { env, overrides: { fetch } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(MESSAGE.id);
    expect(result.stdout).toContain('[PeerBand inbox] From your user');
    expect(result.stdout).toContain('then report');
    expect(calls.map((call) => [call.method, call.path, call.body, call.auth])).toEqual([
      ['GET', '/api/agent/inbox?limit=100', undefined, `Bearer ${TOKEN}`],
      ['POST', '/api/agent/inbox/ack', { message_ids: [MESSAGE.id] }, `Bearer ${TOKEN}`],
    ]);
  });

  it('uses PEERBAND_AGENT_TOKEN without any login, and --no-ack leaves messages unread', async () => {
    const { env } = await home({ loggedIn: false });
    const calls: Call[] = [];
    const fetch = server(() => ({ body: { messages: [MESSAGE] } }), calls);
    const result = await runCli(['inbox', '--json', '--no-ack'], { env: { ...env, PEERBAND_AGENT_TOKEN: TOKEN }, overrides: { fetch } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).messages[0].id).toBe(MESSAGE.id);
    expect(calls).toHaveLength(1);
    const bad = await runCli(['inbox'], { env: { ...env, PEERBAND_AGENT_TOKEN: 'herdr_nope' }, overrides: { fetch } });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('not a PeerBand agent token');
  });

  it('streams new messages with --watch until stopped', async () => {
    const { env } = await home({ agent: true });
    const controller = new AbortController();
    const calls: Call[] = [];
    const fetch = server((_method, path, _body, n) => {
      if (path === '/api/agent/inbox/ack') {
        controller.abort();
        return { body: { acked: [MESSAGE.id] } };
      }
      return { body: { messages: n === 1 ? [MESSAGE] : [] } };
    }, calls);
    const result = await runCli(['inbox', '--watch', '--json'], { env, overrides: { fetch, signal: controller.signal } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim()).id).toBe(MESSAGE.id);
    expect(calls[0]!.path).toBe('/api/agent/inbox?limit=100&wait=50');
  });

  it('replies to a message, also as notify --reply-to', async () => {
    const { env } = await home({ agent: true });
    const calls: Call[] = [];
    const fetch = server(() => ({ body: { sent: true, messageId: MESSAGE.id, channel: 'telegram' } }), calls);
    const reply = await runCli(['reply', MESSAGE.id, 'All', '41', 'checks', 'pass.'], { env, overrides: { fetch } });
    expect(reply.code).toBe(0);
    expect(reply.stdout).toContain('Reply sent to telegram');
    const notify = await runCli(['notify', '--reply-to', MESSAGE.id, 'Done.'], { env, overrides: { fetch } });
    expect(notify.code).toBe(0);
    expect(calls.map((call) => call.body)).toEqual([{ message_id: MESSAGE.id, text: 'All 41 checks pass.' }, { message_id: MESSAGE.id, text: 'Done.' }]);
    expect((await runCli(['reply', 'not-an-id', 'x'], { env, overrides: { fetch } })).code).toBe(2);
    expect((await runCli(['notify', '--reply-to', MESSAGE.id, '--channel', 'telegram', 'x'], { env, overrides: { fetch } })).code).toBe(2);
  });

  it('sends notes as the agent with PEERBAND_AGENT_TOKEN, without a relay', async () => {
    const { env } = await home({ loggedIn: false });
    const calls: Call[] = [];
    const fetch = server(() => ({ body: { sent: true, agentId: 'sa_agent0123456789ab', eventId: 'e1', channel: 'telegram' } }), calls);
    const result = await runCli(['notify', '--channel', 'telegram', 'Nightly run is green'], { env: { ...env, PEERBAND_AGENT_TOKEN: TOKEN }, overrides: { fetch } });
    expect(result.code).toBe(0);
    expect(calls).toEqual([{ method: 'POST', path: '/api/agent/notify', body: { text: 'Nightly run is green', channel: 'telegram' }, auth: `Bearer ${TOKEN}` }]);
  });

  it('sets its own status, while agent status AGENT_ID still reads another agent', async () => {
    const { env } = await home({ agent: true });
    const calls: Call[] = [];
    const fetch = server((_method, path) => (path === '/api/agent/status' ? { body: { agentId: 'sa_x', status: 'working', changed: true } } : { body: { agent: { id: 'herdr_1' } } }), calls);
    expect((await runCli(['agent', 'status', 'working'], { env, overrides: { fetch } })).code).toBe(0);
    expect((await runCli(['agent', 'status', 'herdr_1'], { env, overrides: { fetch } })).code).toBe(0);
    expect(calls.map((call) => [call.path, call.body])).toEqual([
      ['/api/agent/status', { status: 'working' }],
      ['/api/installation/tools/get_agent_status', { agent_id: 'herdr_1' }],
    ]);
  });

  it('unregisters and forgets the token', async () => {
    const { env, dir } = await home({ agent: true });
    const calls: Call[] = [];
    const result = await runCli(['agent', 'unregister'], { env, overrides: { fetch: server(() => ({ status: 204 }), calls) } });
    expect(result.code).toBe(0);
    expect(calls).toEqual([{ method: 'DELETE', path: '/api/agent', body: undefined, auth: `Bearer ${TOKEN}` }]);
    expect(existsSync(join(dir, 'agent.json'))).toBe(false);
    const after = await runCli(['inbox'], { env, overrides: { fetch: server(() => ({})) } });
    expect(after.code).toBe(1);
    expect(after.stderr).toContain('not a registered standalone agent');
  });

  it('keeps asking a standalone agent with the same key until it replies', async () => {
    const { env } = await home();
    let now = 1_000_000;
    const calls: Call[] = [];
    const fetch = server((_method, _path, _body, n) => ({
      body: n < 3
        ? { reason: 'timeout', runtime: 'standalone', agent_id: 'sa_agent0123456789ab', installation_id: 'sx_space', waited_seconds: 50, delivery: { request_id: 'msg_1', state: 'delivered' } }
        : { reason: 'finished', runtime: 'standalone', agent_id: 'sa_agent0123456789ab', installation_id: 'sx_space', reply: { text: 'Done', untrusted: true }, delivery: { request_id: 'msg_1', state: 'read' } },
    }), calls);
    const result = await runCli(['agent', 'ask', 'sa_agent0123456789ab', 'Fix it', '--timeout', '600', '--key', 'key-0123456789abcdef'], {
      env, overrides: { fetch, now: () => now, sleep: async (ms: number) => void (now += ms) },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ reason: 'finished', reply: { text: 'Done' } });
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => (call.body as Record<string, unknown>).idempotency_key)).toEqual(Array(3).fill('key-0123456789abcdef'));
    expect((calls[1]!.body as Record<string, unknown>).installation_id).toBe('sx_space');
  });
});

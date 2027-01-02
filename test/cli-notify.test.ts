import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { saveCredentials } from '../src/core/index.js';
import { controlChannel, ownerRecordPath } from '../src/cli/herdr-js.js';
import { cleanupAll, runCli, startMockRelay, tempDir, DIST } from './cli-helpers.js';

afterEach(cleanupAll);
const execute = promisify(execFile);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A stand-in relay helper on the control channel: records the request line and answers with `reply`. */
async function fakeHelper(reply: ((request: Record<string, unknown>, socket: Socket) => void) | Record<string, unknown>) {
  const home = await tempDir();
  await mkdir(join(home, 'relay-helper.lock'), { recursive: true });
  await writeFile(ownerRecordPath(home), JSON.stringify({ token: 'secret-token' }));
  const channel = controlChannel(home);
  const received: Array<Record<string, unknown>> = [];
  const server = createServer((socket) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk.toString();
      if (!text.includes('\n')) return;
      const request = JSON.parse(text.slice(0, text.indexOf('\n'))) as Record<string, unknown>;
      received.push(request);
      if (typeof reply === 'function') reply(request, socket);
      else socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((done, fail) => server.once('error', fail).listen(channel, done));
  return {
    home,
    received,
    close: async () => {
      await new Promise((done) => server.close(done));
      await rm(channel, { force: true }).catch(() => undefined);
    },
  };
}

describe('peerband notify', () => {
  it('sends the herdr-core terminal id, separately when a Herdr pane id was inherited', async () => {
    const helper = await fakeHelper({ ok: true, sent: true, agentId: 'hc_abc', eventId: '7b0e7c1e-6f7e-4a59-9d55-2f8f3a3c1d11' });
    try {
      expect((await runCli(['notify', 'From core'], { env: { PEERBAND_CONFIG_HOME: helper.home, HC_TERMINAL_ID: 't4' } })).code).toBe(0);
      expect(helper.received[0]).toEqual({ token: 'secret-token', command: 'notify', text: 'From core', paneId: 't4' });
      expect((await runCli(['notify', 'Both'], { env: { PEERBAND_CONFIG_HOME: helper.home, HERDR_PANE_ID: 'w1:p2', HC_TERMINAL_ID: 't4' } })).code).toBe(0);
      expect(helper.received[1]).toEqual({ token: 'secret-token', command: 'notify', text: 'Both', paneId: 'w1:p2', terminalId: 't4' });
    } finally {
      await helper.close();
    }
  });

  it('sends the note and the calling Herdr pane over the control channel', async () => {
    const helper = await fakeHelper({ ok: true, sent: true, agentId: 'herdr_abc', eventId: '7b0e7c1e-6f7e-4a59-9d55-2f8f3a3c1d11' });
    try {
      const result = await runCli(['notify', 'Migration finished,', '3 tests failing'], { env: { PEERBAND_CONFIG_HOME: helper.home, HERDR_PANE_ID: 'w1:p2' } });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Note sent to the machine owner');
      expect(result.stdout).toContain('herdr_abc');
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify', text: 'Migration finished, 3 tests failing', paneId: 'w1:p2' }]);
      const json = await runCli(['notify', '--json', 'Build green'], { env: { PEERBAND_CONFIG_HOME: helper.home } });
      expect(JSON.parse(json.stdout)).toEqual({ sent: true, agentId: 'herdr_abc', eventId: '7b0e7c1e-6f7e-4a59-9d55-2f8f3a3c1d11' });
      expect(helper.received[1]).toEqual({ token: 'secret-token', command: 'notify', text: 'Build green' });
    } finally {
      await helper.close();
    }
  });

  it('fails clearly when no relay is running, without touching the real config', async () => {
    const home = await tempDir();
    const result = await runCli(['notify', 'hello'], { env: { PEERBAND_CONFIG_HOME: home } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No PeerBand relay is running');
    expect(result.stderr).toContain('peerband relay');
  });

  it('rejects empty and too long notes before contacting the relay', async () => {
    const home = await tempDir();
    for (const argv of [['notify'], ['notify', '   '], ['notify', 'x'.repeat(1025)]]) {
      const result = await runCli(argv, { env: { PEERBAND_CONFIG_HOME: home } });
      expect(result.code, argv.join(' ')).toBe(2);
    }
    expect((await runCli(['notify', '   '], { env: { PEERBAND_CONFIG_HOME: home } })).stderr).toContain('empty');
    expect((await runCli(['notify', 'x'.repeat(1025)], { env: { PEERBAND_CONFIG_HOME: home } })).stderr).toContain('limit is 1024');
  });

  it('reports a relay that is offline, turned off, or too old to accept notes', async () => {
    const offline = await fakeHelper({ ok: true, sent: false, agentId: null });
    try {
      const result = await runCli(['notify', 'hello'], { env: { PEERBAND_CONFIG_HOME: offline.home } });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('not connected to PeerBand');
    } finally { await offline.close(); }
    const off = await fakeHelper({ error: 'not-running', message: 'The relay is turned off.' });
    try {
      const result = await runCli(['notify', 'hello'], { env: { PEERBAND_CONFIG_HOME: off.home } });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('The relay is turned off. The note was not sent.');
      expect(result.stderr).toContain('peerband relay');
    } finally { await off.close(); }
    // Older helpers destroy the socket on an unknown command.
    const old = await fakeHelper((_request, socket) => socket.destroy());
    try {
      const result = await runCli(['notify', 'hello'], { env: { PEERBAND_CONFIG_HOME: old.home } });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('does not support notes');
      expect(result.stderr).toContain('peerband update');
    } finally { await old.close(); }
  });

  it('is listed in help', async () => {
    expect((await runCli(['notify', '--help'])).stdout).toContain('--channel NAME');
    const root = await runCli(['--help']);
    expect(root.stdout).toContain('notify');
    const help = await runCli(['notify', '--help']);
    expect(help.stdout).toContain('peerband notify "<text>"');
    expect(help.stdout).toContain('owner');
  });
});

const CHANNELS = [
  { name: 'deploys', format: 'slack', state: 'active', events: ['agent.notified'] },
  { name: 'ci', format: 'standard', state: 'paused', events: [] },
];

/** A fake PeerBand server for GET /api/installation/channels; records the URLs it was asked for. */
function channelServer(reply: { status?: number; body?: unknown } = { body: { channels: CHANNELS } }) {
  const urls: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetch: fake, urls };
}

async function login(home: string, serverUrl = 'https://peerband.com'): Promise<void> {
  await saveCredentials({ serverUrl, installationId: 'inst-1', credential: 'machine-secret', machineName: 'work-box' }, join(home, 'credentials.json'));
}

describe('peerband notify --channel', () => {
  it('checks the channel, sends it with the note, and needs the relay to echo it', async () => {
    const helper = await fakeHelper((request, socket) => socket.end(`${JSON.stringify({ ok: true, sent: true, agentId: null, eventId: 'e-1', channel: request.channel })}\n`));
    try {
      await login(helper.home);
      const server = channelServer();
      const result = await runCli(['notify', '--channel', 'deploys', 'Release is live'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain('Note sent to channel deploys');
      expect(server.urls).toEqual(['https://peerband.com/api/installation/channels']);
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify', text: 'Release is live', channel: 'deploys' }]);
      const json = await runCli(['notify', '--json', '--channel', 'deploys', 'Build green'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(JSON.parse(json.stdout)).toEqual({ sent: true, agentId: null, eventId: 'e-1', channel: 'deploys' });
    } finally {
      await helper.close();
    }
  });

  it('answers a guest chat with --channel share --thread, and explains a missing share channel', async () => {
    const share = { name: 'share', format: 'share', state: 'active', events: ['agent.notified'] };
    const helper = await fakeHelper((request, socket) => socket.end(`${JSON.stringify({ ok: true, sent: true, agentId: request.agentId ?? null, eventId: 'e-2', channel: request.channel, thread: request.thread })}
`));
    try {
      await login(helper.home);
      const env = { PEERBAND_CONFIG_HOME: helper.home };
      const sent = await runCli(['notify', '--json', '--channel', 'share', '--thread', 'tabc234', '--agent', 'a-1', 'Done'], { env, overrides: { fetch: channelServer({ body: { channels: [share] } }).fetch } });
      expect(sent.code, sent.stderr).toBe(0);
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify-agent', text: 'Done', agentId: 'a-1', channel: 'share', thread: 'tabc234' }]);
      const missing = await runCli(['notify', '--channel', 'share', 'x'], { env, overrides: { fetch: channelServer().fetch } });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('no active link to one of its agents');
    } finally {
      await helper.close();
    }
  });

  it('sends to a named Discord channel with --thread, and refuses relays that drop it', async () => {
    const discord = { name: 'discord', format: 'discord-bot', state: 'active', events: ['agent.notified'] };
    const echo = { value: true };
    const helper = await fakeHelper((request, socket) => socket.end(`${JSON.stringify({ ok: true, sent: true, agentId: null, eventId: 'e-1', channel: request.channel, ...(echo.value ? { thread: request.thread } : {}) })}
`));
    try {
      await login(helper.home);
      const env = { PEERBAND_CONFIG_HOME: helper.home };
      const server = channelServer({ body: { channels: [discord] } });
      const sent = await runCli(['notify', '--json', '--channel', 'discord', '--thread', 'deploys', 'Release is live'], { env, overrides: { fetch: server.fetch } });
      expect(sent.code, sent.stderr).toBe(0);
      expect(JSON.parse(sent.stdout)).toEqual({ sent: true, agentId: null, eventId: 'e-1', channel: 'discord', thread: 'deploys' });
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify', text: 'Release is live', channel: 'discord', thread: 'deploys' }]);
      const bad = await runCli(['notify', '--channel', 'discord', '--thread', 'Release Notes', 'x'], { env, overrides: { fetch: server.fetch } });
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain('is not a thread name');
      const noChannel = await runCli(['notify', '--thread', 'deploys', 'x'], { env, overrides: { fetch: server.fetch } });
      expect(noChannel.code).toBe(2);
      expect(noChannel.stderr).toContain('--thread works with --channel discord or --channel share only');
      echo.value = false;
      const old = await runCli(['notify', '--channel', 'discord', '--thread', 'deploys', 'x'], { env, overrides: { fetch: server.fetch } });
      expect(old.code).toBe(1);
      expect(old.stderr).toContain('too old for threads');
      const missing = await runCli(['notify', '--channel', 'discord', 'x'], { env, overrides: { fetch: channelServer().fetch } });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('has not connected a Discord server');
    } finally {
      await helper.close();
    }
  });

  it('sends to the built-in telegram channel once the owner connected Telegram, and explains when not', async () => {
    const helper = await fakeHelper((request, socket) => socket.end(`${JSON.stringify({ ok: true, sent: true, agentId: null, eventId: 'e-1', channel: request.channel })}\n`));
    try {
      await login(helper.home);
      const env = { PEERBAND_CONFIG_HOME: helper.home };
      const connected = channelServer({ body: { channels: [...CHANNELS, { name: 'telegram', format: 'telegram', state: 'active', events: ['agent.notified'] }] } });
      const sent = await runCli(['notify', '--channel', 'telegram', 'Ready to merge?'], { env, overrides: { fetch: connected.fetch } });
      expect(sent.code, sent.stderr).toBe(0);
      expect(sent.stdout).toContain('Note sent to channel telegram');
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify', text: 'Ready to merge?', channel: 'telegram' }]);
      const missing = await runCli(['notify', '--channel', 'telegram', 'Ready to merge?'], { env, overrides: { fetch: channelServer().fetch } });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('has not connected Telegram');
      expect(missing.stderr).toContain('https://peerband.com/dashboard');
      expect(helper.received).toHaveLength(1);
    } finally {
      await helper.close();
    }
  });

  it('says the relay is too old when it does not echo the channel', async () => {
    // A relay from before channels drops the field and answers as usual.
    const sent = await fakeHelper({ ok: true, sent: true, agentId: null, eventId: 'e-1' });
    try {
      await login(sent.home);
      const result = await runCli(['notify', '--channel', 'deploys', 'hello'], { env: { PEERBAND_CONFIG_HOME: sent.home }, overrides: { fetch: channelServer().fetch } });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('too old for channels');
      expect(result.stderr).toContain('sent without one');
      expect(result.stderr).toContain('peerband update');
    } finally { await sent.close(); }
    const offline = await fakeHelper({ ok: true, sent: false, agentId: null });
    try {
      await login(offline.home);
      const result = await runCli(['notify', '--channel', 'deploys', 'hello'], { env: { PEERBAND_CONFIG_HOME: offline.home }, overrides: { fetch: channelServer().fetch } });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('too old for channels. The note was not sent.');
    } finally { await offline.close(); }
  });

  it('fails before contacting the relay on an old server, an unknown or inactive channel, or a bad name', async () => {
    const helper = await fakeHelper({ ok: true, sent: true, agentId: null, eventId: 'e-1', channel: 'deploys' });
    try {
      await login(helper.home);
      const env = { PEERBAND_CONFIG_HOME: helper.home };
      const oldServer = await runCli(['notify', '--channel', 'deploys', 'hello'], { env, overrides: { fetch: channelServer({ status: 404, body: { detail: 'Not Found' } }).fetch } });
      expect(oldServer.code).toBe(1);
      expect(oldServer.stderr).toContain("This PeerBand server doesn't support channels yet.");
      const unknown = await runCli(['notify', '--channel', 'deploy', 'hello'], { env, overrides: { fetch: channelServer().fetch } });
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('no channel named "deploy"');
      expect(unknown.stderr).toContain('Available channels: deploys, ci');
      const none = await runCli(['notify', '--channel', 'deploys', 'hello'], { env, overrides: { fetch: channelServer({ body: { channels: [] } }).fetch } });
      expect(none.code).toBe(1);
      expect(none.stderr).toContain('https://peerband.com/dashboard');
      const paused = await runCli(['notify', '--channel', 'ci', 'hello'], { env, overrides: { fetch: channelServer().fetch } });
      expect(paused.code).toBe(1);
      expect(paused.stderr).toContain('"ci" is paused');
      const server = channelServer();
      for (const name of ['Deploys', 'x_y', '-x', 'a'.repeat(33), 'with space']) {
        const bad = await runCli(['notify', '--channel', name, 'hello'], { env, overrides: { fetch: server.fetch } });
        expect(bad.code, name).toBe(2);
        if (name !== '-x') expect(bad.stderr).toContain('not a channel name');
      }
      expect(server.urls).toEqual([]);
      expect(helper.received).toEqual([]);
    } finally {
      await helper.close();
    }
  });

  it('needs a login', async () => {
    const helper = await fakeHelper({ ok: true, sent: true, agentId: null, channel: 'deploys' });
    try {
      const result = await runCli(['notify', '--channel', 'deploys', 'hello'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: channelServer().fetch } });
      expect(result.code).toBe(3);
      expect(helper.received).toEqual([]);
    } finally {
      await helper.close();
    }
  });
});

describe('peerband notify through the real relay helper', () => {
  it('reaches PeerBand as agent.notified, next to streamed status events', async () => {
    await access(DIST);
    const frames: Array<Record<string, unknown>> = [];
    const headers: unknown[] = [];
    const relay = await startMockRelay((ws) => ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as Record<string, unknown>)));
    relay.server.on('upgrade', (request) => headers.push(request.headers['x-peerband-features']));
    // The helper runs with this folder as its working directory, so remove it only after the helper exits.
    const home = await mkdtemp(join(tmpdir(), 'peerband-notify-'));
    await saveCredentials({ serverUrl: relay.url, installationId: 'install-1', credential: 'installation-secret', machineName: 'test-box' }, join(home, 'credentials.json'));
    const env = {
      ...process.env,
      PEERBAND_CONFIG_HOME: home,
      PEERBAND_RUNTIME: 'mock',
      PEERBAND_CONNECTOR_ENTRY: DIST,
      PEERBAND_MOCK_STATUS_INTERVAL_MS: '200',
    };
    const lifecycle = resolve(import.meta.dirname, '..', 'herdr', 'lifecycle.mjs');
    const command = (action: string) => execute(process.execPath, [lifecycle, action], { env, timeout: 15_000, windowsHide: true });
    try {
      expect(JSON.parse((await command('start')).stdout).state).toBe('running');
      for (let attempt = 0; attempt < 300 && !frames.some((frame) => frame.name === 'agent.status_changed'); attempt++) await pause(100);
      expect(frames[0]).toMatchObject({ type: 'event', name: 'agents.changed', data: {} });
      expect(frames.some((frame) => frame.name === 'agent.status_changed')).toBe(true);
      const result = await runCli(['notify', '--json', 'Build green, token=abcdef1234567'], { env: { PEERBAND_CONFIG_HOME: home, HERDR_PANE_ID: 'mock:0' } });
      expect(result.code, result.stderr).toBe(0);
      const reply = JSON.parse(result.stdout) as { sent: boolean; agentId: string; eventId: string };
      expect(reply.sent).toBe(true);
      expect(reply.agentId).toMatch(/^mock-/);
      for (let attempt = 0; attempt < 50 && !frames.some((frame) => frame.name === 'agent.notified'); attempt++) await pause(50);
      const note = frames.find((frame) => frame.name === 'agent.notified')!;
      expect(note).toMatchObject({ eventId: reply.eventId, data: { agentId: reply.agentId, text: 'Build green, token=[REDACTED]', audience: 'owner' } });
      expect(headers[0]).toBe('events,environment-control,share-replies,agent-commands');
      // --channel goes through the supervisor and the connector, which echo it back.
      const channels = channelServer();
      const addressed = await runCli(['notify', '--json', '--channel', 'deploys', 'Release is live'], { env: { PEERBAND_CONFIG_HOME: home }, overrides: { fetch: channels.fetch } });
      expect(addressed.code, addressed.stderr).toBe(0);
      expect(channels.urls).toEqual([new URL('/api/installation/channels', relay.url).href]);
      const addressedReply = JSON.parse(addressed.stdout) as { eventId: string; channel: string };
      expect(addressedReply.channel).toBe('deploys');
      for (let attempt = 0; attempt < 50 && !frames.some((frame) => frame.eventId === addressedReply.eventId); attempt++) await pause(50);
      expect(frames.find((frame) => frame.eventId === addressedReply.eventId)).toMatchObject({ name: 'agent.notified', data: { text: 'Release is live', audience: 'owner', channel: 'deploys' } });
      const explicit = await runCli(['notify', '--json', '--channel', 'telegram', '--agent', reply.agentId, 'Reply in the same topic'], {
        env: { PEERBAND_CONFIG_HOME: home, HERDR_PANE_ID: 'wrong:pane' },
        overrides: { fetch: channelServer({ body: { channels: [{ name: 'telegram', format: 'telegram', state: 'active', events: ['agent.notified'] }] } }).fetch },
      });
      expect(explicit.code, explicit.stderr).toBe(0);
      const exact = JSON.parse(explicit.stdout) as { eventId: string };
      for (let attempt = 0; attempt < 50 && !frames.some((frame) => frame.eventId === exact.eventId); attempt++) await pause(50);
      expect(frames.find((frame) => frame.eventId === exact.eventId)).toMatchObject({ name: 'agent.notified', data: { agentId: reply.agentId, channel: 'telegram' } });
      // --thread goes through the supervisor and the connector too.
      const threaded = await runCli(['notify', '--json', '--channel', 'discord', '--thread', 'deploys', 'Shipped'], {
        env: { PEERBAND_CONFIG_HOME: home },
        overrides: { fetch: channelServer({ body: { channels: [{ name: 'discord', format: 'discord-bot', state: 'active', events: ['agent.notified'] }] } }).fetch },
      });
      expect(threaded.code, threaded.stderr).toBe(0);
      const named = JSON.parse(threaded.stdout) as { eventId: string; thread: string };
      expect(named.thread).toBe('deploys');
      for (let attempt = 0; attempt < 50 && !frames.some((frame) => frame.eventId === named.eventId); attempt++) await pause(50);
      expect(frames.find((frame) => frame.eventId === named.eventId)).toMatchObject({ name: 'agent.notified', data: { text: 'Shipped', channel: 'discord', thread: 'deploys' } });
      expect(JSON.stringify(frames)).not.toContain('Recent activity is demo data');
    } finally {
      await command('stop').catch(() => undefined);
      for (let attempt = 0; attempt < 100; attempt++) {
        try { await access(join(home, 'relay-helper.lock')); await pause(100); } catch { break; }
      }
      await pause(300);
      await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }).catch(() => undefined);
    }
  }, 60_000);
});


interface Call { method: string; url: string; auth: string | null; headers: Record<string, string>; body: unknown }

/** PeerBand's attachment API and file storage, answering like the server. */
function fileServer(options: { createStatus?: number; uploadStatus?: number } = {}) {
  const calls: Call[] = [];
  let next = 0;
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const raw = init?.body;
    const body = typeof raw === 'string' ? JSON.parse(raw) : raw ? Buffer.from(raw as Uint8Array).toString() : undefined;
    calls.push({ method: init?.method ?? 'GET', url, auth: headers.authorization ?? null, headers, body });
    if (url.startsWith('https://files.example/')) return new Response('', { status: options.uploadStatus ?? 200 });
    if (url.endsWith('/api/installation/attachments')) {
      if (options.createStatus) return new Response(JSON.stringify({ detail: { code: 'file_too_large', message: 'The file is 12 MB; the limit is 10 MB per file.', next_step: 'Premium allows larger files.' } }), { status: options.createStatus });
      const id = `att_${String(++next).padStart(24, 'x')}`;
      const request = body as { filename: string; size: number; contentType: string; sha256: string };
      return new Response(JSON.stringify({
        attachment: { id, name: request.filename, size: request.size, contentType: request.contentType, kind: 'image', state: 'pending' },
        upload: { url: `https://files.example/${id}?sig=1`, method: 'PUT', headers: { 'Content-Type': request.contentType, 'x-amz-checksum-sha256': 'c2hh' }, expiresAt: '2026-11-17T12:00:00Z' },
      }), { status: 201 });
    }
    const complete = /\/api\/installation\/attachments\/(att_[x\d]+)\/complete$/.exec(url);
    if (complete) {
      return new Response(JSON.stringify({ attachment: { id: complete[1], name: 'shot.png', size: 4, contentType: 'image/png', kind: 'image', state: 'ready', url: `https://peerband.com/api/files/${complete[1]}/shot.png?t=1.x`, urlExpiresAt: '2026-11-24T12:00:00Z' } }));
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch: fake, calls };
}

describe('peerband notify --attach', () => {
  async function setup(reply: ((request: Record<string, unknown>, socket: Socket) => void) | Record<string, unknown>) {
    const helper = await fakeHelper(reply);
    await saveCredentials({ serverUrl: 'https://peerband.com', installationId: 'inst-1', credential: 'machine-secret', machineName: 'work-box' }, join(helper.home, 'credentials.json'));
    const file = join(helper.home, 'shot.png');
    await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    return { helper, file };
  }
  const echo = (request: Record<string, unknown>, socket: Socket) =>
    socket.end(`${JSON.stringify({ ok: true, sent: true, agentId: 'herdr_abc', eventId: '7b0e7c1e-6f7e-4a59-9d55-2f8f3a3c1d11', attachments: request.attachments })}\n`);

  it('uploads the file, then sends the note with its id', async () => {
    const { helper, file } = await setup(echo);
    const server = fileServer();
    try {
      const result = await runCli(['notify', '--attach', file, 'The new login page'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain('Uploading shot.png (4 B)');
      expect(result.stdout).toContain('Note sent to the machine owner with 1 file');
      const [create, put, complete] = server.calls;
      expect(create).toMatchObject({ method: 'POST', url: 'https://peerband.com/api/installation/attachments', auth: 'Bearer machine-secret' });
      expect(create!.body).toEqual({ filename: 'shot.png', size: 4, contentType: 'image/png', sha256: '0f4636c78f65d3639ece5a064b5ae753e3408614a14fb18ab4d7540d2c248543' });
      expect(put).toMatchObject({ method: 'PUT', url: expect.stringContaining('https://files.example/att_'), auth: null });
      expect(put!.headers).toMatchObject({ 'content-type': 'image/png', 'x-amz-checksum-sha256': 'c2hh' });
      expect(complete).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/complete$/) });
      const id = 'att_' + '1'.padStart(24, 'x');
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify', text: 'The new login page', attachments: [id] }]);
      expect(JSON.stringify(server.calls)).not.toContain('secret-token');
    } finally { await helper.close(); }
  });

  it('sends files without text and prints links in JSON', async () => {
    const { helper, file } = await setup(echo);
    const server = fileServer();
    try {
      const result = await runCli(['notify', '--json', '--attach', file], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(result.code, result.stderr).toBe(0);
      const body = JSON.parse(result.stdout) as { attachments: Array<{ id: string; url: string }> };
      expect(body.attachments).toHaveLength(1);
      expect(body.attachments[0]!.url).toMatch(/^https:\/\/peerband\.com\/api\/files\/att_/);
      expect(helper.received[0]).toMatchObject({ command: 'notify', text: '' });
    } finally { await helper.close(); }
  });

  it('checks files before uploading anything', async () => {
    const { helper, file } = await setup(echo);
    const server = fileServer();
    try {
      const missing = await runCli(['notify', '--attach', join(helper.home, 'nope.png'), 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain('There is no file');
      const folder = await runCli(['notify', '--attach', helper.home, 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(folder.stderr).toContain('is not a file');
      const many = await runCli(['notify', ...Array(6).fill(['--attach', file]).flat(), 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(many.stderr).toContain('At most 5 files');
      expect(server.calls).toEqual([]);
      expect(helper.received).toEqual([]);
    } finally { await helper.close(); }
  });

  it('reports server limits and removes uploads an old relay would drop', async () => {
    const { helper, file } = await setup({ ok: true, sent: true, agentId: null });
    try {
      const limited = await runCli(['notify', '--attach', file, 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: fileServer({ createStatus: 413 }).fetch } });
      expect(limited.code).toBe(1);
      expect(limited.stderr).toContain('the limit is 10 MB per file');
      expect(limited.stderr).toContain('Premium allows larger files');
      const server = fileServer();
      const old = await runCli(['notify', '--attach', file, 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: server.fetch } });
      expect(old.code).toBe(1);
      expect(old.stderr).toContain('too old for files');
      expect(old.stderr).toContain('peerband update');
      expect(server.calls.at(-1)).toMatchObject({ method: 'DELETE', url: expect.stringContaining('/api/installation/attachments/att_') });
      const failed = fileServer({ uploadStatus: 403 });
      const upload = await runCli(['notify', '--attach', file, 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home }, overrides: { fetch: failed.fetch } });
      expect(upload.stderr).toContain('Uploading shot.png failed (HTTP 403)');
      expect(failed.calls.at(-1)!.method).toBe('DELETE');
    } finally { await helper.close(); }
  });

  it('needs a login for files', async () => {
    const helper = await fakeHelper(echo);
    const file = join(helper.home, 'a.txt');
    await writeFile(file, 'hello');
    try {
      const result = await runCli(['notify', '--attach', file, 'x'], { env: { PEERBAND_CONFIG_HOME: helper.home } });
      expect(result.code).toBe(3);
      expect(helper.received).toEqual([]);
    } finally { await helper.close(); }
  });
});

describe('peerband notify --agent compatibility', () => {
  it('uses a distinct control command so an old helper cannot silently send an unattributed note', async () => {
    const helper = await fakeHelper((_request, socket) => socket.destroy());
    try {
      const result = await runCli(['notify', '--agent', 'herdr-exact', 'Reply'], { env: { PEERBAND_CONFIG_HOME: helper.home } });
      expect(result.code).not.toBe(0);
      expect(helper.received).toEqual([{ token: 'secret-token', command: 'notify-agent', agentId: 'herdr-exact', text: 'Reply' }]);
    } finally { await helper.close(); }
  });
});

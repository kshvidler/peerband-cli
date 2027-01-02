import { createServer, type Server } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HerdrAdapter, HerdrSocketClient, loadHerdrSchema } from '../src/runtime-herdr/index.js';

const fixture = fileURLToPath(new URL('../src/runtime-herdr/fixtures/herdr-api-0.9.3-installed.schema.json', import.meta.url));
const servers: Server[] = [];
const clients: HerdrSocketClient[] = [];
const socketPaths: string[] = [];
const markerFiles: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(markerFiles.splice(0).map((path) => rm(path, { force: true })));
  if (process.platform !== 'win32') await Promise.all(socketPaths.splice(0).map((path) => rm(path, { force: true }).catch(() => undefined)));
});

describe('Herdr schema validation', () => {
  it('loads and validates the pinned installed 0.9.3 schema', async () => {
    const schema = await loadHerdrSchema({ schemaPath: fixture });
    expect(schema.schema.protocol).toBe(22);
    expect(schema.writesHaveAtomicOccupantGuard).toBe(false);
  });
});

describe('Herdr socket client', () => {
  it('correlates concurrent responses even when Herdr replies out of order', async () => {
    const { socketPath } = await fakeSocket((socket) => {
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
        const lines = data.split('\n');
        data = lines.pop() ?? '';
        for (const line of lines) {
          const request = JSON.parse(line) as { id: string; method: string };
          setTimeout(() => socket.write(`${JSON.stringify({ id: request.id, result: { echo: request.method } })}\n`), request.method === 'slow' ? 20 : 0);
        }
      });
    });
    const client = new HerdrSocketClient({ socketPath });
    clients.push(client);
    const [a, b] = await Promise.all([client.request('slow'), client.request('fast')]);
    expect(a).toEqual({ echo: 'slow' });
    expect(b).toEqual({ echo: 'fast' });
  });

  it('reserves in-flight capacity before concurrent socket opens', async () => {
    let requestCount = 0;
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      requestCount += 1;
      return { echo: request.method };
    }));
    const client = new HerdrSocketClient({ socketPath, maxPending: 1 });
    clients.push(client);
    const first = client.request('first');
    await expect(client.request('second')).rejects.toMatchObject({ code: 'runtime_unavailable' });
    await expect(first).resolves.toEqual({ echo: 'first' });
    expect(requestCount).toBe(1);
  });

  it('rejects malformed and oversized response lines', async () => {
    const malformed = await fakeSocket((socket) => socket.on('data', () => socket.write('not-json\n')));
    const malformedClient = new HerdrSocketClient({ socketPath: malformed.socketPath, timeoutMs: 500 });
    clients.push(malformedClient);
    await expect(malformedClient.request('ping')).rejects.toMatchObject({ code: 'protocol_error' });

    const oversized = await fakeSocket((socket) => socket.on('data', () => socket.write(`${'x'.repeat(600)}\n`)));
    const oversizedClient = new HerdrSocketClient({ socketPath: oversized.socketPath, maxLineBytes: 512, timeoutMs: 500 });
    clients.push(oversizedClient);
    await expect(oversizedClient.request('ping')).rejects.toMatchObject({ code: 'protocol_error' });
  });

  it('reports delivery uncertainty when the peer disconnects after a prompt request', async () => {
    const { socketPath } = await fakeSocket((socket) => socket.once('data', () => socket.destroy()));
    const client = new HerdrSocketClient({ socketPath, timeoutMs: 500 });
    clients.push(client);
    await expect(client.request('agent.prompt', { target: 'w:p', text: 'continue' })).rejects.toMatchObject({ code: 'delivery_unknown' });
  });
});

describe('Herdr adapter identity and write policy', () => {
  it.each(['working', 'blocked', 'unknown'])('falls back to a bounded visible read for %s agents when history needs idle', async (status) => {
    const reads: unknown[] = [];
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.list') return { type: 'agent_list', agents: [agentInfo('terminal-one', status)] };
      const params = request.params;
      reads.push(params);
      if (params?.source === 'recent') return { error: { code: 'agent_not_idle', message: 'History requires idle' } };
      return paneRead('Current screen', 'visible');
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    try {
      const [agent] = await adapter.listAgents();
      const output = await adapter.readOutput(agent!.id, { lines: 80, bytes: 512 });
      expect(reads).toEqual(['recent', 'visible'].map((source) => ({ target: 'workspace-1-1', source, format: 'text', lines: 80, strip_ansi: true })));
      expect(output).toMatchObject({ text: 'Current screen', source: 'visible', truncated: true, untrusted: true });
    } finally { await adapter.close(); }
  });

  it.each(['success', 'pane_not_found'])('does not retry a history read on %s', async (outcome) => {
    let reads = 0;
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.list') return { type: 'agent_list', agents: [agentInfo('terminal-one')] };
      reads += 1;
      return outcome === 'success' ? paneRead('History', 'recent') : { error: { code: outcome, message: 'Pane missing' } };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    try {
      const [agent] = await adapter.listAgents();
      const output = adapter.readOutput(agent!.id);
      if (outcome === 'success') await expect(output).resolves.toMatchObject({ text: 'History', truncated: false });
      else await expect(output).rejects.toMatchObject({ code: outcome });
      expect(reads).toBe(1);
    } finally { await adapter.close(); }
  });

  it('reports each Herdr agent space and tab with sanitized labels and positions', async () => {
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      return { type: 'agent_list', agents: [agentInfo('terminal-one')] };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    try {
      const [agent] = await adapter.listAgents();
      expect(agent!.location).toEqual({ space: { id: 'workspace-1', label: 'api', number: 2 }, tab: { id: 'workspace-1:1', label: 'review', number: 1 } });
    } finally { await adapter.close(); }
  });

  it('keeps space and tab ids when Herdr cannot list spaces or tabs', async () => {
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      return { type: 'agent_list', agents: [agentInfo('terminal-one')] };
    }, { 'workspace.list': { error: { code: 'unknown_method', message: 'no' } }, 'tab.list': { error: { code: 'unknown_method', message: 'no' } } }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    try {
      const [agent] = await adapter.listAgents();
      expect(agent!.location).toEqual({ space: { id: 'workspace-1', label: null, number: null }, tab: { id: 'workspace-1:1', label: null, number: null } });
    } finally { await adapter.close(); }
  });

  it('sends only to a unique live named agent', async () => {
    let prompt: unknown;
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.prompt') { prompt = (request as { params?: unknown }).params; return { type: 'agent_prompted', agent: agentInfo('terminal-one') }; }
      return { type: 'agent_list', agents: [{ ...agentInfo('terminal-one'), name: 'coding-agent' }] };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    const [agent] = await adapter.listAgents();
    expect(agent!.capabilities.sendMessage).toBe(true);
    await adapter.sendMessage(agent!.id, 'continue');
    expect(prompt).toEqual({ target: 'coding-agent', text: 'continue' });
    await adapter.close();
  });

  it('uses a current pane target when the live name is invalid or ambiguous', async () => {
    const prompts: unknown[] = [];
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.prompt') { prompts.push((request as { params?: unknown }).params); return { type: 'agent_prompted', agent: agentInfo('terminal-one') }; }
      return { type: 'agent_list', agents: [
        { ...agentInfo('terminal-one'), pane_id: 'workspace-1-1', name: 'Coding task' },
        { ...agentInfo('terminal-two'), pane_id: 'workspace-2-1', workspace_id: 'workspace-2', name: 'shared' },
        { ...agentInfo('terminal-three'), pane_id: 'workspace-3-1', workspace_id: 'workspace-3', name: 'shared' },
      ] };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    const agents = await adapter.listAgents();
    expect(agents.map((agent) => agent.capabilities.sendMessage)).toEqual([true, true, true]);
    for (const agent of agents) await adapter.sendMessage(agent.id, 'continue');
    expect(prompts).toEqual([
      { target: 'workspace-1-1', text: 'continue' },
      { target: 'workspace-2-1', text: 'continue' },
      { target: 'workspace-3-1', text: 'continue' },
    ]);
    await adapter.close();
  });

  it('rejects a handle that becomes stale during the pre-send refresh', async () => {
    let listCount = 0;
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.prompt') return { type: 'agent_prompted' };
      listCount += 1;
      const terminal = listCount >= 3 ? 'terminal-replacement' : 'terminal-one';
      return { type: 'agent_list', agents: [{ ...agentInfo(terminal), name: 'coding-agent' }] };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    const [agent] = await adapter.listAgents();
    await expect(adapter.sendMessage(agent!.id, 'continue')).rejects.toMatchObject({ code: 'stale_target' });
    await adapter.close();
  });

  it('retires a handle when the pane occupant generation changes', async () => {
    let terminalId = 'terminal-one';
    let paneId = 'workspace-1-1';
    let workspaceId = 'workspace-1';
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      const agent = { ...agentInfo(terminalId), pane_id: paneId, workspace_id: workspaceId };
      if (request.method === 'agent.list') return { type: 'agent_list', agents: [agent] };
      return { type: 'agent_info', agent };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath, machineId: 'test-machine' });
    const before = (await adapter.listAgents())[0]!;
    paneId = 'workspace-2-1';
    workspaceId = 'workspace-2';
    const moved = (await adapter.listAgents())[0]!;
    expect(moved.id).toBe(before.id);
    terminalId = 'terminal-two';
    const after = (await adapter.listAgents())[0]!;
    expect(after.id).not.toBe(before.id);
    await expect(adapter.getAgent(before.id)).rejects.toMatchObject({ code: 'stale_target' });
    expect(adapter.getCapabilities().sendMessage).toBe(true);
    await adapter.close();
  });

  it('keeps agent ids across a connector restart on the same Herdr server only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peerband-ids-'));
    const agentIdsPath = join(dir, 'herdr-agent-ids.json');
    let agents: Record<string, unknown>[] = [
      { ...agentInfo('term_a'), agent_session: { source: 'herdr:claude', agent: 'claude', kind: 'id', value: 'session-1' } },
      { ...agentInfo('term_b'), pane_id: 'workspace-1-2', name: 'other' },
    ];
    const handler = (socket: import('node:net').Socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.list') return { type: 'agent_list', agents };
      return { type: 'agent_info', agent: agents[0] };
    });
    const server = await herdrEndpoint('server-1', handler);
    const listIds = async (socketPath: string) => {
      const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath, machineId: 'test-machine', agentIdsPath });
      try {
        const listed = await adapter.listAgents();
        // Let the best-effort save finish before the next "restart".
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { adapter, ids: Object.fromEntries(listed.map((agent, index) => [`workspace-1-${index + 1}`, agent.id])) };
      } finally { await adapter.close(); }
    };
    try {
      const first = (await listIds(server.socketPath)).ids;
      expect(Object.keys(first)).toHaveLength(2);
      const saved = await readFile(agentIdsPath, 'utf8');
      expect(saved).not.toContain('server-1');
      expect(saved).not.toContain('term_a');

      // Restart on the same server: the same occupants keep their ids.
      expect((await listIds(server.socketPath)).ids).toEqual(first);

      // A different occupant in the same pane gets a new id, and the old one stays retired.
      agents = [{ ...agents[0]!, terminal_id: 'term_c' }, agents[1]!];
      const replaced = await listIds(server.socketPath);
      expect(replaced.ids['workspace-1-1']).not.toBe(first['workspace-1-1']);
      expect(replaced.ids['workspace-1-2']).toBe(first['workspace-1-2']);

      // A restarted Herdr server (new endpoint marker) mints new ids even for the same terminal and agent session.
      agents = [{ ...agents[0]!, terminal_id: 'term_a' }, agents[1]!];
      const restarted = await herdrEndpoint('server-2', handler);
      const fresh = (await listIds(restarted.socketPath)).ids;
      expect(fresh['workspace-1-1']).not.toBe(first['workspace-1-1']);
      expect(fresh['workspace-1-2']).not.toBe(first['workspace-1-2']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('retires remembered ids whose occupant is gone after a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peerband-ids-'));
    const agentIdsPath = join(dir, 'herdr-agent-ids.json');
    let agents: Record<string, unknown>[] = [agentInfo('term_a')];
    const server = await herdrEndpoint('server-1', (socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      return { type: 'agent_list', agents };
    }));
    try {
      const first = new HerdrAdapter({ schemaPath: fixture, socketPath: server.socketPath, agentIdsPath });
      const [gone] = await first.listAgents();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await first.close();
      agents = [];
      const second = new HerdrAdapter({ schemaPath: fixture, socketPath: server.socketPath, agentIdsPath });
      await expect(second.getAgent(gone!.id)).rejects.toMatchObject({ code: 'stale_target' });
      // It is never handed to the occupant that appears later in the same pane.
      agents = [agentInfo('term_z')];
      expect((await second.listAgents())[0]!.id).not.toBe(gone!.id);
      await second.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('rejects prompts for blocked agents with an explicit status error', async () => {
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => request.method === 'ping'
      ? { type: 'pong', version: '0.9.3', protocol: 22 }
      : { type: 'agent_list', agents: [agentInfo('terminal-blocked', 'blocked')] }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    const [agent] = await adapter.listAgents();
    await expect(adapter.sendMessage(agent!.id, 'try again')).rejects.toMatchObject({ code: 'agent_blocked' });
    await adapter.close();
  });
});

describe('Herdr agent commands', () => {
  const dialog = 'Switch model?\n❯ 1. Yes, switch to Opus 5.6\n  2. No, go back\nenter to confirm';
  async function agentAt(screens: { start: string; typed?: string; after?: string[] }) {
    const sent: unknown[] = [];
    let screen = screens.start;
    const after = [...(screens.after ?? [])];
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'pane.read') return paneRead(screen, 'visible');
      if (request.method === 'pane.send_input') { sent.push(request.params!.text); screen = screens.typed ?? `❯ ${String(request.params!.text)}`; return { type: 'ok' }; }
      if (request.method === 'pane.send_keys') { sent.push(request.params!.keys); screen = after.shift() ?? screen; return { type: 'ok' }; }
      return { type: 'agent_list', agents: [agentInfo('terminal-one', 'idle')] };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    const [agent] = await adapter.listAgents();
    return { adapter, sent, run: (command: Parameters<typeof adapter.runAgentCommand>[1]) => adapter.runAgentCommand(agent!.id, command).finally(() => adapter.close()) };
  }

  it('submits /model, answers the switch question once and reports the model', async () => {
    const { run, sent } = await agentAt({ start: '❯ ', after: [dialog, '❯ /model opus\n  ⎿  Set model to Opus 5.6\n❯ '] });
    await expect(run({ command: 'model', model: 'opus' })).resolves.toEqual({ outcome: 'done', model: 'Opus 5.6' });
    expect(sent).toEqual(['/model opus', ['Enter'], ['Enter']]);
  });

  it('types nothing over a draft, and does not press Enter when the prompt holds something else', async () => {
    const draft = await agentAt({ start: '❯ half typed' });
    await expect(draft.run({ command: 'compact' })).rejects.toMatchObject({ code: 'prompt_not_empty' });
    expect(draft.sent).toEqual([]);
    const raced = await agentAt({ start: '❯ ', typed: '❯ fix it/compact' });
    await expect(raced.run({ command: 'compact' })).rejects.toMatchObject({ code: 'not_submitted' });
    expect(raced.sent).toEqual(['/compact']);
  });

  it('reports a submitted compaction as started', async () => {
    const { run } = await agentAt({ start: '❯ ', after: ['❯ /compact\n✻ Compacting conversation…\n❯ '] });
    await expect(run({ command: 'compact' })).resolves.toEqual({ outcome: 'started' });
  });
});

describe('Herdr environment control', () => {
  it('lists empty panes, creates a tab without focus, and starts an agent using schema-validated socket requests', async () => {
    const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const pane = { ...agentInfo('terminal-new', 'idle'), agent: null };
    const tab = (defaultLayout['tab.list'] as { tabs: unknown[] }).tabs[0];
    const { socketPath } = await fakeSocket((socket) => respond(socket, (request) => {
      requests.push(request);
      if (request.method === 'ping') return { type: 'pong', version: '0.9.3', protocol: 22 };
      if (request.method === 'agent.list') return { type: 'agent_list', agents: [agentInfo('terminal-new')] };
      if (request.method === 'pane.list') return { type: 'pane_list', panes: [pane] };
      if (request.method === 'tab.create') return { type: 'tab_created', tab, root_pane: pane };
      if (request.method === 'agent.start') return { type: 'agent_started', agent: agentInfo('terminal-new'), argv: ['private-native-launch-details'] };
      if (request.method === 'agent.rename') return { type: 'agent_info', agent: { ...agentInfo('terminal-new'), name: 'reviewer' } };
      return { type: 'ok' };
    }));
    const adapter = new HerdrAdapter({ schemaPath: fixture, socketPath });
    try {
      const layout = await adapter.listEnvironment();
      expect(layout.panes).toMatchObject([{ paneId: 'workspace-1-1' }]);
      const created = await adapter.controlEnvironment({ action: 'tab.create', workspaceId: 'workspace-1', cwd: '/project', label: 'New' });
      expect(created.rootPane).toMatchObject({ paneId: 'workspace-1-1' });
      expect(requests.find((r) => r.method === 'tab.create')?.params).toEqual({ workspace_id: 'workspace-1', cwd: '/project', label: 'New', focus: false });
      const started = await adapter.controlEnvironment({ action: 'agent.start', paneId: 'workspace-1-1', name: 'worker', kind: 'codex' });
      expect(started.agent).toMatchObject({ paneId: 'workspace-1-1' });
      const renamed = await adapter.controlEnvironment({ action: 'agent.rename', paneId: 'workspace-1-1', name: 'reviewer' });
      expect(renamed.agent).toMatchObject({ name: 'reviewer', paneId: 'workspace-1-1' });
      expect(requests.find((r) => r.method === 'agent.rename')?.params).toEqual({ target: 'workspace-1-1', name: 'reviewer' });
      expect(JSON.stringify(started)).not.toContain('private-native-launch-details');
      expect(requests.find((r) => r.method === 'agent.start')?.params).toEqual({ pane_id: 'workspace-1-1', name: 'worker', kind: 'codex', timeout_ms: 8000 });
      await adapter.controlEnvironment({ action: 'pane.close', paneId: 'workspace-1-1' });
      expect(requests.find((r) => r.method === 'pane.close')?.params).toEqual({ pane_id: 'workspace-1-1' });
      await adapter.controlEnvironment({ action: 'tab.close', tabId: 'workspace-1:1' });
      expect(requests.find((r) => r.method === 'tab.close')?.params).toEqual({ tab_id: 'workspace-1:1' });
      expect((await adapter.listEnvironment()).actions).toEqual(expect.arrayContaining(['workspace.close', 'tab.close', 'pane.close']));
    } finally { await adapter.close(); }
  });
});

async function fakeSocket(onConnection: (socket: import('node:net').Socket) => void): Promise<{ socketPath: string }> {
  const server = createServer(onConnection);
  servers.push(server);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\peerband-test-${process.pid}-${randomUUID()}` : join(tmpdir(), `hc-${randomUUID().replaceAll('-', '').slice(0, 12)}.sock`);
  if (process.platform !== 'win32') expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThan(104);
  socketPaths.push(socketPath);
  server.listen(socketPath);
  await once(server, 'listening');
  return { socketPath };
}

const defaultLayout: Record<string, unknown> = {
  'workspace.list': { type: 'workspace_list', workspaces: [{ workspace_id: 'workspace-1', number: 2, label: 'api', focused: true, pane_count: 1, tab_count: 1, active_tab_id: 'workspace-1:1', agent_status: 'working' }] },
  'tab.list': { type: 'tab_list', tabs: [{ tab_id: 'workspace-1:1', workspace_id: 'workspace-1', number: 1, label: 'review ', focused: true, pane_count: 1, agent_status: 'working' }] },
};

function respond(socket: import('node:net').Socket, result: (request: { id: string; method: string; params?: Record<string, unknown> }) => unknown, layout: Record<string, unknown> = defaultLayout): void {
  let data = '';
  socket.on('data', (chunk) => {
    data += chunk.toString();
    const lines = data.split('\n');
    data = lines.pop() ?? '';
    for (const line of lines) {
      const request = JSON.parse(line) as { id: string; method: string };
      // Space and tab listings are layout metadata; tests that care pass `layout`.
      const response = request.method in layout ? layout[request.method] : result(request);
      socket.write(`${JSON.stringify(response && typeof response === 'object' && 'error' in response ? { id: request.id, error: response.error } : { id: request.id, result: response })}\n`);
    }
  });
}

function paneRead(text: string, source: string): Record<string, unknown> {
  return { type: 'pane_read', read: { pane_id: 'workspace-1-1', workspace_id: 'workspace-1', tab_id: 'workspace-1:1', source, format: 'text', text, revision: 1, truncated: false } };
}

function agentInfo(terminalId: string, status = 'working'): Record<string, unknown> {
  return {
    terminal_id: terminalId,
    agent_status: status,
    workspace_id: 'workspace-1',
    tab_id: 'workspace-1:1',
    pane_id: 'workspace-1-1',
    focused: false,
    revision: 1,
    agent: 'codex',
    name: 'Coding task',
    cwd: 'C:/repo',
  };
}

/** A Herdr endpoint with its own marker: on Windows the socket file holds the marker and names the pipe; elsewhere the socket's device and inode are the marker. */
async function herdrEndpoint(marker: string, onConnection: (socket: import('node:net').Socket) => void): Promise<{ socketPath: string }> {
  if (process.platform !== 'win32') return fakeSocket(onConnection);
  const socketPath = join(tmpdir(), `herdr-${randomUUID()}.sock`);
  await writeFile(socketPath, marker, 'utf8');
  markerFiles.push(socketPath);
  const server = createServer(onConnection);
  servers.push(server);
  server.listen(`\\\\.\\pipe\\${socketPath}`);
  await once(server, 'listening');
  return { socketPath };
}

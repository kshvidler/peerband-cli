import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentIdStore } from '../src/core/agent-ids.js';

const hash = (n: number): string => n.toString(16).padStart(64, '0');

describe('AgentIdStore', () => {
  it('prunes entries not seen within the retention period and caps the file size', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peerband-store-'));
    const path = join(dir, 'ids.json');
    try {
      let now = 1_000_000;
      const scope = AgentIdStore.scope('herdr', 'marker');
      const store = new AgentIdStore(path, { retentionMs: 1000, maxEntries: 2, now: () => now });
      await store.remember(scope, [{ fingerprint: hash(1), id: 'herdr_a' }]);
      now += 2000;
      await store.remember(scope, [{ fingerprint: hash(2), id: 'herdr_b' }, { fingerprint: hash(3), id: 'herdr_c' }]);
      now += 10;
      await store.remember(scope, [{ fingerprint: hash(4), id: 'herdr_d' }]);
      const reloaded = new AgentIdStore(path, { now: () => now });
      await reloaded.load();
      expect(reloaded.lookup(scope, hash(1))).toBeUndefined();
      expect(reloaded.ids()).toHaveLength(2);
      expect(reloaded.lookup(scope, hash(4))).toBe('herdr_d');
      expect(reloaded.lookup(AgentIdStore.scope('herdr', 'other'), hash(4))).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('ignores a corrupt or malformed file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peerband-store-'));
    const path = join(dir, 'ids.json');
    try {
      await writeFile(path, '{not json', 'utf8');
      const store = new AgentIdStore(path);
      await store.load();
      expect(store.ids()).toEqual([]);
      await writeFile(path, JSON.stringify({ version: 1, entries: [{ scope: 'x', fingerprint: hash(1), id: 'herdr_a', seenAt: 1 }] }), 'utf8');
      const other = new AgentIdStore(path);
      await other.load();
      expect(other.ids()).toEqual([]);
      await other.remember(AgentIdStore.scope('herdr', 'm'), [{ fingerprint: hash(1), id: 'herdr_b' }]);
      expect(JSON.parse(await readFile(path, 'utf8')).entries).toHaveLength(1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

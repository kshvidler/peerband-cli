import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Remembers which opaque agent id belongs to which occupant, so a restarted connector (for example after
 * `peerband update`) keeps the ids it handed out. An entry is keyed by a runtime scope (one Herdr server
 * process, one herdr-core instance) and the adapter's identity fingerprint; an id is only ever reused for that
 * exact pair, so it can never point at a different occupant. Ids are random and never minted twice.
 */
export interface AgentIdStoreOptions {
  /** How long an id is kept after its occupant was last seen (default 7 days). */
  retentionMs?: number;
  /** At most this many entries are kept; the least recently seen go first (default 1000). */
  maxEntries?: number;
  now?: () => number;
}

interface Entry { scope: string; fingerprint: string; id: string; seenAt: number }
interface StoreFile { version: 1; entries: Entry[] }

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 1000;
/** A still-live agent's `seenAt` is rewritten at most this often, so status refreshes don't write the file each time. */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

export class AgentIdStore {
  private entries = new Map<string, Entry>();
  private loading?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  private readonly retentionMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(private readonly path: string | undefined, options: AgentIdStoreOptions = {}) {
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  /** Hashes a runtime scope (an endpoint marker or core id) so the file never holds raw local identifiers. */
  static scope(kind: string, value: string): string {
    return createHash('sha256').update(`${kind}\u0000${value}`).digest('hex');
  }

  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  /** The id last given to this exact occupant in this scope, if any. */
  lookup(scope: string, fingerprint: string): string | undefined {
    return this.entries.get(key(scope, fingerprint))?.id;
  }

  /** Every remembered id: ids not live now belong to occupants that are gone. */
  ids(): string[] {
    return [...this.entries.values()].map((entry) => entry.id);
  }

  /** Records the live occupants of one scope, prunes old entries and saves when something changed. */
  async remember(scope: string, live: Array<{ fingerprint: string; id: string }>): Promise<void> {
    await this.load();
    const now = this.now();
    let changed = false;
    for (const { fingerprint, id } of live) {
      const existing = this.entries.get(key(scope, fingerprint));
      if (existing?.id === id && now - existing.seenAt < TOUCH_INTERVAL_MS) continue;
      this.entries.set(key(scope, fingerprint), { scope, fingerprint, id, seenAt: now });
      changed = true;
    }
    if (this.prune(now)) changed = true;
    if (changed) await this.persist();
  }

  private prune(now: number): boolean {
    const before = this.entries.size;
    for (const [k, entry] of this.entries) if (now - entry.seenAt > this.retentionMs) this.entries.delete(k);
    if (this.entries.size > this.maxEntries) {
      const oldest = [...this.entries].sort((a, b) => a[1].seenAt - b[1].seenAt);
      for (const [k] of oldest.slice(0, this.entries.size - this.maxEntries)) this.entries.delete(k);
    }
    return this.entries.size !== before;
  }

  private async read(): Promise<void> {
    if (!this.path) return;
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(this.path, 'utf8')); } catch { return; }
    const entries = (parsed as Partial<StoreFile> | null)?.entries;
    if ((parsed as Partial<StoreFile> | null)?.version !== 1 || !Array.isArray(entries)) return;
    const usedIds = new Set<string>();
    for (const value of entries.slice(-this.maxEntries)) {
      if (!isEntry(value) || usedIds.has(value.id)) continue;
      usedIds.add(value.id);
      this.entries.set(key(value.scope, value.fingerprint), value);
    }
  }

  private persist(): Promise<void> {
    if (!this.path) return Promise.resolve();
    const path = this.path;
    const snapshot: StoreFile = { version: 1, entries: [...this.entries.values()] };
    const serialized = JSON.stringify(snapshot);
    // Best effort: losing the file only means new ids after the next restart.
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, path);
    }).catch(() => undefined);
    return this.queue;
  }
}

const key = (scope: string, fingerprint: string): string => `${scope}:${fingerprint}`;

function isEntry(value: unknown): value is Entry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.scope === 'string' && HASH.test(v.scope) && typeof v.fingerprint === 'string' && HASH.test(v.fingerprint)
    && typeof v.id === 'string' && ID.test(v.id) && typeof v.seenAt === 'number' && Number.isSafeInteger(v.seenAt);
}

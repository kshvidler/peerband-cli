import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveCredentials } from '../src/core/index.js';
import { SKILLS_CLI } from '../src/cli/skill.js';
import type { ExecRunner, HerdrResult } from '../src/cli/types.js';
import { cleanupAll, runCli, tempDir } from './cli-helpers.js';
import { fakeStdin, pluginFor, TEST_VERSION } from './cli-plugin-helpers.js';

afterEach(cleanupAll);

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');
/** Any file in the repo works: the shipped skill is found by walking up to skills/peerband. */
const SELF = resolve(import.meta.dirname, 'cli-setup.test.ts');
const SHIPPED = resolve(import.meta.dirname, '..', 'skills', 'peerband', 'SKILL.md');

interface Env { config: string; home: string }

async function dirs(): Promise<Env> {
  return { config: await tempDir('peerband-cfg-'), home: await tempDir('peerband-home-') };
}

const envOf = (e: Env): NodeJS.ProcessEnv => ({ PEERBAND_CONFIG_HOME: e.config, PEERBAND_SKILLS_HOME: e.home });

/** A skills CLI that "installs" into the fake home and reports it as the real one does (--json). */
function skillsCli(e: Env, result: Partial<HerdrResult> | 'install' = 'install') {
  const calls: string[][] = [];
  const exec: ExecRunner = async (file, args) => {
    calls.push([file, ...args]);
    if (result !== 'install') return { code: 0, stdout: '', stderr: '', ...result };
    const dir = join(e.home, '.agents', 'skills', 'peerband');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), await readFile(SHIPPED));
    const stdout = JSON.stringify([{ name: 'peerband', status: 'installed', path: dir, scope: 'global', agents: ['Claude Code', 'Codex', 'Cursor'] }]);
    return { code: 0, stdout: `noise\n${stdout}\n`, stderr: '' };
  };
  return { exec, calls };
}

describe('peerband skill', () => {
  it('installs the shipped skill globally through the pinned skills CLI', async () => {
    const e = await dirs();
    const cli = skillsCli(e);
    const r = await runCli(['skill'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(r.code).toBe(0);
    expect(cli.calls).toEqual([['npx', '-y', SKILLS_CLI, 'add', resolve(import.meta.dirname, '..', 'skills', 'peerband'), '--global', '--yes', '--json']]);
    expect(SKILLS_CLI).toMatch(/^skills@\d+\.\d+\.\d+$/);
    expect(plain(r.stdout)).toContain('Installed the PeerBand skill for Claude Code, Codex, Cursor.');
    expect(JSON.parse(await readFile(join(e.config, 'skill.json'), 'utf8')).sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('copies the skill into ~/.agents (and ~/.claude when present) when the skills CLI fails', async () => {
    const e = await dirs();
    await mkdir(join(e.home, '.claude'));
    const cli = skillsCli(e, { code: 1, stdout: '[{"status":"failed","error":"network down"}]' });
    const r = await runCli(['skill'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(r.code).toBe(0);
    expect(plain(r.stdout)).toContain('did not finish (network down); copying the skill instead');
    for (const agent of ['.agents', '.claude']) {
      expect(await readFile(join(e.home, agent, 'skills', 'peerband', 'SKILL.md'), 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));
    }
  });

  it('copies only into ~/.agents without npx when --copy is passed and Claude is not installed', async () => {
    const e = await dirs();
    const cli = skillsCli(e);
    const r = await runCli(['skill', '--copy'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(r.code).toBe(0);
    expect(cli.calls).toEqual([]);
    expect(existsSync(join(e.home, '.agents', 'skills', 'peerband', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(e.home, '.claude'))).toBe(false);
  });

  it('keeps a skill the user edited unless --force is passed', async () => {
    const e = await dirs();
    await runCli(['skill', '--copy'], { env: envOf(e), overrides: { selfPath: SELF } });
    const file = join(e.home, '.agents', 'skills', 'peerband', 'SKILL.md');
    await writeFile(file, '# my own rules\n');

    const cli = skillsCli(e);
    const kept = await runCli(['skill'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(kept.code).toBe(0);
    expect(plain(kept.stdout)).toContain('Kept your own version of the PeerBand skill');
    expect(cli.calls).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe('# my own rules\n');

    const forced = await runCli(['skill', '--copy', '--force'], { env: envOf(e), overrides: { selfPath: SELF } });
    expect(forced.code).toBe(0);
    expect(await readFile(file, 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));
  });

  /** The layout the skills CLI creates: the real folder in ~/.agents, linked from ~/.claude (a junction on Windows). */
  async function linkedLayout(e: Env): Promise<{ shared: string; link: string }> {
    const shared = join(e.home, '.agents', 'skills', 'peerband');
    const link = join(e.home, '.claude', 'skills', 'peerband');
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, 'SKILL.md'), '# old version\n');
    await writeFile(join(shared, 'notes.md'), 'mine\n');
    await mkdir(dirname(link), { recursive: true });
    await symlink(shared, link, 'junction');
    return { shared, link };
  }

  it('updates a linked ~/.claude skill through its link instead of replacing the link', async () => {
    const e = await dirs();
    const { shared, link } = await linkedLayout(e);
    const cli = skillsCli(e, { code: 1, stdout: '[{"name":"peerband","status":"failed","error":"PromptScript does not support global skill installation"}]' });
    const r = await runCli(['skill'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(shared, 'SKILL.md'), 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));
    expect(await readFile(join(link, 'SKILL.md'), 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));
    expect(await readFile(join(shared, 'notes.md'), 'utf8')).toBe('mine\n');
  });

  it('follows a link to a folder outside ~/.agents and leaves a broken link alone', async () => {
    const e = await dirs();
    const elsewhere = join(e.home, 'my-skills', 'peerband');
    await mkdir(elsewhere, { recursive: true });
    const link = join(e.home, '.claude', 'skills', 'peerband');
    await mkdir(dirname(link), { recursive: true });
    await symlink(elsewhere, link, 'junction');
    const first = await runCli(['skill', '--copy'], { env: envOf(e), overrides: { selfPath: SELF } });
    expect(first.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(elsewhere, 'SKILL.md'), 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));

    await rm(join(e.home, 'my-skills'), { recursive: true, force: true });
    const second = await runCli(['skill', '--copy'], { env: envOf(e), overrides: { selfPath: SELF } });
    expect(second.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(e.home, '.agents', 'skills', 'peerband', 'SKILL.md'))).toBe(true);
  });

  it('keeps an edited skill behind a link unless --force is passed, and keeps the link', async () => {
    const e = await dirs();
    const { shared, link } = await linkedLayout(e);
    await runCli(['skill', '--copy'], { env: envOf(e), overrides: { selfPath: SELF } });
    await writeFile(join(link, 'SKILL.md'), '# my own rules\n');

    const kept = await runCli(['skill', '--copy'], { env: envOf(e), overrides: { selfPath: SELF } });
    expect(plain(kept.stdout)).toContain('Kept your own version of the PeerBand skill');
    expect(await readFile(join(shared, 'SKILL.md'), 'utf8')).toBe('# my own rules\n');

    const forced = await runCli(['skill', '--copy', '--force'], { env: envOf(e), overrides: { selfPath: SELF } });
    expect(forced.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(shared, 'SKILL.md'), 'utf8')).toBe(await readFile(SHIPPED, 'utf8'));
  });

  it('runs the skills CLI from an empty folder, so project-only agents in the current folder are not detected', async () => {
    const e = await dirs();
    let seen: { cwd?: string; entries?: string[] } = {};
    const exec: ExecRunner = async (_file, _args, options) => {
      seen = { cwd: options?.cwd, entries: options?.cwd ? await readdir(options.cwd) : undefined };
      return { code: 1, stdout: '', stderr: 'boom' };
    };
    await runCli(['skill'], { env: envOf(e), overrides: { exec, selfPath: SELF } });
    expect(seen.cwd).toBeTruthy();
    expect(seen.cwd).not.toBe(process.cwd());
    expect(seen.entries).toEqual([]);
    expect(existsSync(seen.cwd!)).toBe(false);
  });

  it('--if-installed does nothing when the skill is not installed', async () => {
    const e = await dirs();
    const cli = skillsCli(e);
    const r = await runCli(['skill', '--if-installed'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF } });
    expect(r.code).toBe(0);
    expect(cli.calls).toEqual([]);
    expect(r.stdout).toBe('');
  });
});

describe('peerband setup', () => {
  async function loggedIn(e: Env): Promise<void> {
    await saveCredentials({ serverUrl: 'https://peerband.com', installationId: 'inst-1', credential: 'c', machineName: 'box', accountEmail: 'me@example.com' }, join(e.config, 'credentials.json'));
  }

  it('skips login when already logged in, installs the skill and opens the relay', async () => {
    const e = await dirs();
    await loggedIn(e);
    const { herdr } = await pluginFor(e.config);
    const cli = skillsCli(e);
    let opened = 0;
    const r = await runCli(['setup', '--skill', 'install'], {
      env: envOf(e),
      overrides: { exec: cli.exec, selfPath: SELF, runHerdr: herdr.run, version: TEST_VERSION, openRelayTab: async () => `${++opened}` },
    });
    const out = plain(r.stdout);
    expect(r.code).toBe(0);
    expect(out).toMatch(/1\/4 Log in\n✓ Already logged in as box \(me@example\.com\)/);
    expect(out).toContain('2/4 Herdr plugin');
    expect(out).toContain('Installed the PeerBand skill for Claude Code');
    expect(opened).toBe(1);
    expect(out).toContain('PeerBand Relay is open in Herdr.');
    expect(out).toContain('PeerBand is set up.');
    // setup opens the relay itself, so it never sends people to run it.
    expect(out).not.toMatch(/Next:.*peerband relay/);
    expect(out).not.toContain('Give your coding agents the PeerBand skill');
  });

  it('asks about the skill on a terminal with Yes as the default', async () => {
    const e = await dirs();
    await loggedIn(e);
    const cli = skillsCli(e);
    const r = await runCli(['setup', '--herdr-plugin', 'skip', '--no-relay'], {
      env: envOf(e),
      tty: true,
      overrides: { exec: cli.exec, selfPath: SELF, stdin: fakeStdin('\n') },
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('Install the PeerBand skill for your agents? [Y/n]');
    expect(cli.calls).toHaveLength(1);
  });

  it('never asks without a terminal: prints the skill command and does not open a relay without Herdr', async () => {
    const e = await dirs();
    await loggedIn(e);
    const cli = skillsCli(e);
    let opened = false;
    const r = await runCli(['setup'], { env: envOf(e), overrides: { exec: cli.exec, selfPath: SELF, openRelayTab: async () => ((opened = true), 'p') } });
    const out = plain(r.stdout);
    expect(r.code).toBe(0);
    // The only program setup runs is the herdr-core probe, which finds nothing here.
    expect(cli.calls.map((call) => call.slice(1))).toEqual([['--version']]);
    expect(out).toContain('Next: peerband skill');
    expect(out).toContain('Herdr was not found');
    expect(out).toContain('Not opened: Herdr is not installed');
    expect(opened).toBe(false);
  });

  it('starts the relay for herdr-core in the background when only herdr-core is installed', async () => {
    const e = await dirs();
    await loggedIn(e);
    const calls: string[][] = [];
    const exec: ExecRunner = async (file, args, options) => {
      calls.push([file, ...args, ...(options?.env?.PEERBAND_RUNTIME ? [`PEERBAND_RUNTIME=${options.env.PEERBAND_RUNTIME}`] : [])]);
      return { code: 0, stdout: args[0] === '--version' ? 'hc 0.1.21\n' : '{"state":"running"}\n', stderr: '' };
    };
    let opened = false;
    const r = await runCli(['setup', '--skill', 'skip'], { env: { ...envOf(e), HC_BIN: '/opt/hc' }, overrides: { exec, selfPath: SELF, openRelayTab: async () => ((opened = true), 'p') } });
    const out = plain(r.stdout);
    expect(r.code).toBe(0);
    expect(calls[0]).toEqual(['/opt/hc', '--version']);
    expect(calls[1]).toEqual([process.execPath, resolve(dirname(SELF), '..', 'herdr', 'lifecycle.mjs'), 'start', 'PEERBAND_RUNTIME=auto']);
    expect(out).toContain('PeerBand Relay is running in the background for herdr-core');
    expect(out).toContain('PeerBand is set up.');
    expect(opened).toBe(false);
  });

  it('logs in with a grant even when a login exists, and keeps going when the relay cannot open', async () => {
    const e = await dirs();
    await loggedIn(e);
    const { herdr } = await pluginFor(e.config);
    const granted = { installation_id: 'inst-2', credential: 'c2', machine_name: 'new-box' };
    const redeem = (async () => new Response(JSON.stringify(granted), { status: 200 })) as unknown as typeof fetch;
    const r = await runCli(['setup', '--grant', 'G', '--skill', 'skip'], {
      env: envOf(e),
      overrides: { fetch: redeem, runHerdr: herdr.run, version: TEST_VERSION, openRelayTab: async () => { throw new Error('Herdr is not running'); } },
    });
    const out = plain(r.stdout);
    expect(r.code).toBe(0);
    expect(out).toContain('Logged in as new-box');
    expect(out).toContain('Skipped the agent skill');
    expect(plain(r.stderr)).toContain('Could not open the PeerBand Relay tab: Herdr is not running');
    expect(out).toContain('Setup finished.');
  });

  it('rejects an invalid --skill value', async () => {
    const r = await runCli(['setup', '--skill', 'maybe']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid --skill value');
  });
});

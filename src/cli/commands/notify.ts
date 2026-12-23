import { CHANNEL_NAME, codePoints, NOTE_MAX_CHARS, THREAD_NAME } from '../../core/index.js';
import { flag, str, strs } from '../args.js';
import { checkFiles, discard, formatSize, type UploadedFile, uploadFile } from '../attachments.js';
import { ControlUnavailable, requestNotify } from '../control.js';
import { sanitize, symbols } from '../output.js';
import { CliError, type CommandSpec, type Ctx, UsageError } from '../types.js';
import { DISCORD_CHANNEL, dashboardUrl, fetchChannels, SHARE_CHANNEL, stateLabel, TELEGRAM_CHANNEL } from './channels.js';
import { AGENT_TOKEN_ENV, loadAgent, notifyAsAgent, replyTo } from './inbox.js';
import { requireCredentials } from './shared.js';

const PANE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const START_RELAY = 'Start the relay with `peerband relay`.';

/**
 * The pane this command runs in, if any: Herdr sets HERDR_PANE_ID in every pane, herdr-core sets
 * HC_TERMINAL_ID (`t7`) in every terminal. Both can be present (a core started from a Herdr pane passes
 * HERDR_PANE_ID on to its terminals), so the terminal id also travels separately and the relay uses the one its
 * runtime knows. The pane id falls back to the terminal id for relays that predate the separate field.
 */
export function callingPane(env: NodeJS.ProcessEnv): string | undefined {
  for (const pane of [env.HERDR_PANE_ID, env.HC_TERMINAL_ID]) if (typeof pane === 'string' && PANE_ID.test(pane)) return pane;
  return undefined;
}

/** The herdr-core terminal this command runs in ($HC_TERMINAL_ID), if any. */
export function callingTerminal(env: NodeJS.ProcessEnv): string | undefined {
  const terminal = env.HC_TERMINAL_ID;
  return typeof terminal === 'string' && PANE_ID.test(terminal) ? terminal : undefined;
}

/** Fails unless `name` is one of this machine's channels and is active, so a typo never sends a note nowhere. */
async function checkChannel(name: string, ctx: Ctx): Promise<void> {
  const credentials = await requireCredentials(ctx);
  const channels = await fetchChannels(ctx, credentials);
  const channel = channels.find((candidate) => candidate.name === name);
  if (!channel && name === TELEGRAM_CHANNEL) {
    throw new CliError(
      'The machine owner has not connected Telegram to PeerBand, so there is no "telegram" channel. The note was not sent.',
      `The owner connects Telegram in the dashboard (${dashboardUrl(credentials)} → Channels). Until then, send the note without --channel.`,
    );
  }
  if (!channel && name === DISCORD_CHANNEL) {
    throw new CliError(
      'The machine owner has not connected a Discord server to PeerBand, so there is no "discord" channel. The note was not sent.',
      `The owner adds the PeerBand bot to a server in the dashboard (${dashboardUrl(credentials)} → Channels). Until then, send the note without --channel.`,
    );
  }
  if (!channel && name === SHARE_CHANNEL) {
    throw new CliError(
      'This machine has no active link to one of its agents, so there is no "share" channel. The note was not sent.',
      'The link may have expired or been turned off by the owner. Report that in your output instead.',
    );
  }
  if (!channel) {
    const names = channels.map((candidate) => candidate.name);
    throw new CliError(
      `There is no channel named "${name}" for this machine. The note was not sent.`,
      names.length
        ? `Available channels: ${names.join(', ')}. See \`peerband channels\`.`
        : `This machine has no channels yet. The owner can add one in the dashboard (${dashboardUrl(credentials)} → Channels).`,
    );
  }
  if (channel.state !== 'active') {
    throw new CliError(
      `The channel "${name}" is ${stateLabel(channel.state)}, so it does not accept notes. The note was not sent.`,
      `The owner can fix it in the dashboard (${dashboardUrl(credentials)} → Channels), or send the note without --channel.`,
    );
  }
}

export async function notify(text: string, json: boolean, ctx: Ctx, channel?: string, agent?: string, attach: string[] = [], thread?: string): Promise<number> {
  if (channel !== undefined && !CHANNEL_NAME.test(channel)) throw new UsageError(`"${sanitize(channel)}" is not a channel name.`, 'Channel names are 1 to 32 lowercase letters, digits or dashes, starting with a letter or digit. See `peerband channels`.');
  if (thread !== undefined && !THREAD_NAME.test(thread)) throw new UsageError(`"${sanitize(thread)}" is not a thread name.`, 'Thread names are 1 to 64 lowercase letters, digits or dashes, starting with a letter or digit, for example `deploys`.');
  if (thread !== undefined && channel !== DISCORD_CHANNEL && channel !== SHARE_CHANNEL) throw new UsageError('--thread works with --channel discord or --channel share only.', 'Use `peerband notify --channel discord --thread NAME "<text>"`.');
  // With files the text is an optional caption.
  if (text.trim().length === 0 && attach.length === 0) throw new UsageError('The note is empty.', 'Pass a short note, for example `peerband notify "Migration finished, 3 tests failing"`.');
  if (codePoints(text) > NOTE_MAX_CHARS) throw new UsageError(`The note is ${codePoints(text)} characters; the limit is ${NOTE_MAX_CHARS}.`, 'Shorten it to the result or the decision you need; leave details in a file or the agent output.');
  if (agent !== undefined && (agent.length < 1 || agent.length > 256 || /[\x00-\x1f\x7f]/.test(agent))) throw new UsageError('Invalid agent id.', 'Use the exact agent id in the relayed reply instructions.');
  // A standalone agent (PEERBAND_AGENT_TOKEN, e.g. in CI) sends its notes itself; no relay is involved.
  const standalone = attach.length === 0 && thread === undefined && agent === undefined ? await loadAgent(ctx).catch(() => undefined) : undefined;
  if (standalone && ctx.env[AGENT_TOKEN_ENV]) return notifyAsAgent(ctx, standalone, text, channel, json);
  const local = await checkFiles(attach);
  if (channel !== undefined && standalone && !(await requireCredentials(ctx).then(() => true, () => false))) return notifyAsAgent(ctx, standalone, text, channel, json);
  if (channel !== undefined) await checkChannel(channel, ctx);
  const paneId = callingPane(ctx.env);
  // Files are uploaded first (straight to PeerBand's file storage); the note then carries their ids.
  const files: UploadedFile[] = [];
  const credentials = local.length ? await requireCredentials(ctx) : undefined;
  if (credentials) {
    for (const file of local) {
      if (!json) ctx.out.print(ctx.out.stdout.dim(`Uploading ${sanitize(file.name)} (${formatSize(file.size)})…`));
      try {
        files.push(await uploadFile(ctx, credentials, file, agent));
      } catch (error) {
        for (const done of files) await discard(ctx, credentials, done.id);
        throw error;
      }
    }
  }
  const ids = files.map((file) => file.id);
  const unsent = async () => {
    if (credentials) for (const id of ids) await discard(ctx, credentials, id);
  };
  const terminalId = callingTerminal(ctx.env);
  let reply: Record<string, unknown>;
  try {
    reply = await requestNotify({ text, ...(agent !== undefined ? { agentId: agent } : {}), ...(paneId ? { paneId } : {}), ...(terminalId && terminalId !== paneId ? { terminalId } : {}), ...(channel !== undefined ? { channel } : {}), ...(thread !== undefined ? { thread } : {}), ...(ids.length ? { attachments: ids } : {}) }, ctx.env);
  } catch (error) {
    await unsent();
    if (error instanceof ControlUnavailable && error.reason === 'closed') {
      throw new CliError(agent !== undefined ? 'The relay closed before confirming the explicit-agent notification. It may need an update; delivery is unconfirmed.' : 'The running relay does not support notes yet.', 'Run `peerband update` to update the CLI and the Herdr plugin, which restarts the relay.');
    }
    if (error instanceof ControlUnavailable && error.reason === 'timeout') throw new CliError('The relay did not answer in time; the note may not have been sent.', 'Check `peerband status`.');
    // No relay here, but this machine is a registered standalone agent: send the note as that agent.
    if (standalone) return notifyAsAgent(ctx, standalone, text, channel, json);
    throw new CliError('No PeerBand relay is running on this machine.', START_RELAY);
  }
  if (typeof reply.error === 'string') {
    await unsent();
    const message = typeof reply.message === 'string' ? sanitize(reply.message) : 'The note could not be sent.';
    const next = typeof reply.nextStep === 'string' ? sanitize(reply.nextStep) : undefined;
    if (reply.error === 'not-running') throw new CliError(`${message} The note was not sent.`, START_RELAY);
    if (reply.error === 'invalid' || reply.error === 'invalid_argument') throw new UsageError(message, next);
    throw new CliError(message, next ?? 'Check `peerband status` and try again.');
  }
  // A relay that predates channels ignores the field and does not echo it back.
  if (channel !== undefined && reply.channel !== channel) {
    throw new CliError(
      reply.sent === true
        ? `The relay running on this machine is too old for channels, so the note was sent without one: to the dashboard and any webhooks that take all notes, not only to "${channel}".`
        : 'The relay running on this machine is too old for channels. The note was not sent.',
      'Run `peerband update` to update the CLI and the Herdr plugin, which restarts the relay.',
    );
  }
  // A relay that predates threads ignores the field and does not echo it back.
  if (thread !== undefined && reply.thread !== thread) {
    throw new CliError(
      reply.sent === true
        ? `The relay running on this machine is too old for threads, so the note went to the agent's own Discord channel, not to "${thread}".`
        : 'The relay running on this machine is too old for threads. The note was not sent.',
      'Run `peerband update` to update the CLI and the Herdr plugin, which restarts the relay.',
    );
  }
  // A relay that predates attachments drops them.
  if (ids.length && !(Array.isArray(reply.attachments) && ids.every((id) => (reply.attachments as unknown[]).includes(id)))) {
    await unsent();
    throw new CliError(
      reply.sent === true
        ? 'The relay running on this machine is too old for files, so the note was sent without them.'
        : 'The relay running on this machine is too old for files. The note was not sent.',
      'Run `peerband update` to update the CLI and the Herdr plugin, which restarts the relay.',
    );
  }
  if (agent !== undefined && reply.agentId !== agent) throw new CliError('The relay did not confirm the requested agent identity.', 'Run `peerband update`; do not resend without --agent.');
  if (reply.sent !== true) {
    await unsent();
    throw new CliError('The relay is not connected to PeerBand right now, so the note was not delivered.', 'Check `peerband status`; send the note again once the relay shows Connected.');
  }
  const agentId = typeof reply.agentId === 'string' ? reply.agentId : null;
  if (json) {
    ctx.out.print(JSON.stringify({
      sent: true, agentId, eventId: typeof reply.eventId === 'string' ? reply.eventId : null, ...(channel !== undefined ? { channel } : {}), ...(thread !== undefined ? { thread } : {}),
      ...(files.length ? { attachments: files.map(({ id, name, size, contentType, url, urlExpiresAt }) => ({ id, name, size, contentType, url, urlExpiresAt })) } : {}),
    }, null, 2));
    return 0;
  }
  const s = ctx.out.stdout;
  const target = channel !== undefined ? `channel ${s.bold(channel)}` : 'the machine owner';
  const withFiles = files.length ? ` with ${files.length === 1 ? '1 file' : `${files.length} files`}` : '';
  ctx.out.print(`${s.green(symbols.ok)} Note sent to ${target}${withFiles}${agentId ? s.dim(` (from agent ${sanitize(agentId)})`) : ''}.`);
  return 0;
}

export const spec: CommandSpec = {
  name: 'notify',
  summary: 'Send a short note from an agent to the machine owner',
  usage: 'peerband notify "<text>" [--attach PATH]... [--channel NAME [--thread NAME]] [--agent ID] [--reply-to MSG_ID] [--json]',
  description:
    "Sends a short note (1 to 1024 characters) through the running relay to the owner of this machine, for example when a long task finished or an agent is blocked on a decision. Run it from inside a Herdr pane and the note names the agent in that pane. The note goes to the owner only, never to people this machine is shared with. Control characters are removed and likely secrets are redacted (best effort), but do not put credentials or personal data in notes.\n\nWithout --channel the note goes to the PeerBand dashboard, to every owner webhook that takes notes and, once the owner has connected Telegram, to their Telegram chat with the PeerBand bot (unless they turned notes off there). With --channel NAME it still appears in the dashboard (marked with the channel name), but only that one channel receives it: `telegram` for the owner's Telegram (even with notes turned off there), `discord` for the agent's own channel in the owner's Discord server, or a webhook such as a Slack channel; see `peerband channels`. With `--channel discord --thread NAME` the note goes to the Discord channel with that name instead (PeerBand creates it under the PeerBand category the first time), for example a shared #deploys channel. `--channel share --thread ID` answers a guest who chats with you through a PeerBand link to this agent; the relayed message gives the exact command. The channel is checked first: an unknown or inactive channel is an error and nothing is sent.\n\nWith --attach (up to 5 times) the note carries files, such as a screenshot or a report. They are uploaded to PeerBand's file storage first, then the note is sent. The owner sees them in the dashboard, in Telegram (as photos and files where Telegram takes them, otherwise as download links) and as links in webhooks; the AI Concierge can open images, PDFs and text files. Files are kept for 30 days; their links stop working when the owner deletes them. The note text is optional with files. Files are not checked for secrets: attach only what the owner should see.",
  options: [
    { name: 'channel', type: 'string', valueName: 'NAME', description: 'Deliver the note to this one channel (`telegram`, or a webhook name) instead of everywhere notes go; it still shows in the dashboard (see `peerband channels`).' },
    { name: 'thread', type: 'string', valueName: 'NAME', description: 'With `--channel discord`: post in the Discord channel with this name (created when needed) instead of the agent\'s own channel. With `--channel share`: the guest chat to answer, as given in the relayed message.' },
    { name: 'reply-to', type: 'string', valueName: 'MSG_ID', description: 'Standalone agents: answer this inbox message (the same as `peerband reply MSG_ID`).' },
    { name: 'agent', type: 'string', valueName: 'ID', description: 'Use this exact current agent id instead of inferring it from the calling pane. Fails if the id is stale or disallowed.' },
    { name: 'attach', type: 'string', valueName: 'PATH', multiple: true, description: 'Send a file with the note (repeat for up to 5 files). Needs `peerband login`.' },
    { name: 'json', type: 'boolean', description: 'Print a machine-readable result: {sent, agentId, eventId}, plus channel with --channel and attachments (id, name, size, url) with --attach.' },
  ],
  positionals: { name: 'text', max: 64 },
  examples: [
    ['peerband notify "Migration finished, 3 tests failing"', 'Report a result when a long task ends'],
    ['peerband notify "Blocked: should I drop the legacy table?"', 'Ask the owner for a decision'],
    ['peerband notify --channel telegram "Tests pass; ready to merge?"', "Send to the owner's Telegram"],
    ['peerband notify --channel discord "Done: 12 files changed"', "Post in the agent's Discord channel"],
    ['peerband notify --channel discord --thread deploys "Release 2.3 is live"', 'Post in a named Discord channel'],
    ['peerband notify --channel share --thread t2x7k --agent ID "Done: see PR 12"', 'Answer a guest who chats with you through a link to this agent'],
    ['peerband notify --channel deploys "Release 2.3 is live"', 'Send to one channel (an owner webhook)'],
    ['peerband notify --attach screenshot.png "The new login page"', 'Send a screenshot with the note'],
    ['peerband notify --attach report.pdf --attach coverage.txt "Audit done"', 'Send several files'],
    ['peerband notify --json "Build green"', 'For scripts: prints the event id'],
  ],
  notes: [
    'Needs the relay (`peerband relay`) to be running and connected; nothing is queued while it is offline.',
    'A standalone agent (`peerband agent register`, or PEERBAND_AGENT_TOKEN in CI) needs no relay: without one, the note goes out as that agent. Files and --thread need the relay.',
    '--channel and --attach also need `peerband login`: the channel is checked, and files are uploaded, before the note is sent.',
    'Several words without quotes are joined with spaces.',
  ],
  async run(parsed, ctx) {
    const attach = strs(parsed, 'attach');
    const replyId = str(parsed, 'reply-to');
    if (replyId !== undefined) {
      if (attach.length || str(parsed, 'channel') !== undefined || str(parsed, 'thread') !== undefined || str(parsed, 'agent') !== undefined) {
        throw new UsageError('--reply-to goes back where the message came from; it takes no --channel, --thread, --agent or --attach.', 'Usage: peerband notify --reply-to MSG_ID "<text>"');
      }
      return replyTo(ctx, replyId, parsed.positionals.join(' '), flag(parsed, 'json'));
    }
    if (parsed.positionals.length === 0 && attach.length === 0) throw new UsageError('Missing the note text.', 'Usage: peerband notify "<text>"');
    return notify(parsed.positionals.join(' '), flag(parsed, 'json'), ctx, str(parsed, 'channel'), str(parsed, 'agent'), attach, str(parsed, 'thread'));
  },
};

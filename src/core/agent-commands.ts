import { ConnectError } from './core.js';

/**
 * Built-in commands of a coding agent (`/model`, `/compact`) that the owner runs from PeerBand.
 *
 * They are typed at the agent's prompt as they are, without the relay header, because an agent only runs a
 * command that is the whole line. So nothing free-form is accepted: the command comes from this list and the
 * only argument is a model name of a known shape. Add a command here when it is needed.
 */
export const AGENT_COMMANDS = ['model', 'compact'] as const;
export type AgentCommandName = typeof AGENT_COMMANDS[number];
export interface AgentCommand { command: AgentCommandName; model?: string }
/**
 * `done`: the agent confirmed it. `started`: it was submitted and runs for a while. `not_found`: the agent does
 * not know that model. `unconfirmed`: it was submitted, but the agent's answer was not seen.
 */
export interface AgentCommandResult { outcome: 'done' | 'started' | 'not_found' | 'unconfirmed'; model?: string }

const MODEL = /^(?:opus|sonnet|haiku|fable|claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?)(?:\[1m\])?$/;
/** Which agents take which command. Codex's /model opens a picker, so it cannot be set in one line. */
const SUPPORTED: Record<string, readonly AgentCommandName[]> = { claude: ['model', 'compact'], codex: ['compact'] };

export function agentCommand(args: Record<string, unknown>): AgentCommand {
  const { command, model } = args;
  if (typeof command !== 'string' || !(AGENT_COMMANDS as readonly string[]).includes(command)) throw new ConnectError('invalid_argument', 'Unsupported agent command.', `Use one of: ${AGENT_COMMANDS.join(', ')}.`);
  if (command === 'model') {
    if (typeof model !== 'string' || !MODEL.test(model)) throw new ConnectError('invalid_argument', 'That is not a model name PeerBand can set.', 'Use opus, sonnet, haiku, fable or a full id such as claude-opus-5-6.');
    return { command, model };
  }
  if (model !== undefined) throw new ConnectError('invalid_argument', `${command} takes no model.`, 'Remove the model and try again.');
  return { command: command as AgentCommandName };
}

export function requireCommandSupport(agentType: string, command: AgentCommandName): void {
  if (!SUPPORTED[agentType]?.includes(command)) throw new ConnectError('unsupported_capability', `/${command} can't be run in ${agentType === 'unknown' ? 'this agent' : agentType} from PeerBand.`, '/model works in Claude Code; /compact works in Claude Code and Codex.');
}

export const commandLine = ({ command, model }: AgentCommand): string => `/${command}${model ? ` ${model}` : ''}`;

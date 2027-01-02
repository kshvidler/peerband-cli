import type { AgentCommandResult } from '../core/agent-commands.js';

/** What the agent's screen says. Only fixed outcomes and a model name leave this file, never terminal text. */

const SGR = /\u001b\[([0-9;:]*)m/g;
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const PROMPT = /^\s*[❯›](?:\s|$)/;

const plainLines = (screen: string): string[] => screen.replace(ESCAPES, '').split(/\r?\n/).map((line) => line.replace(/\u00a0/g, ' ').trimEnd());

/** Text an agent draws dimmed at its prompt is a placeholder or a hint, not something typed. */
function withoutDimmed(line: string): string {
  let dim = false;
  let out = '';
  let at = 0;
  for (const match of line.matchAll(SGR)) {
    if (!dim) out += line.slice(at, match.index);
    at = match.index + match[0].length;
    const codes = (match[1] || '0').split(';');
    // 38;2;r;g;b and 48;5;n carry numbers that are not attributes.
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] === '38' || codes[i] === '48') i += codes[i + 1] === '2' ? 4 : 2;
      else if (codes[i] === '2') dim = true;
      else if (codes[i] === '0' || codes[i] === '22' || codes[i] === '') dim = false;
    }
  }
  return dim ? out : out + line.slice(at);
}

/** What is typed at the agent's prompt ('' when empty), or undefined when no prompt is on screen. */
export function typedAtPrompt(ansiScreen: string): string | undefined {
  const line = ansiScreen.split(/\r?\n/).filter((row) => PROMPT.test(plainLines(row)[0] ?? '')).at(-1);
  return line === undefined ? undefined : (plainLines(withoutDimmed(line))[0] ?? '').replace(PROMPT, '').trim();
}

/** How often the submitted line is in the conversation (the last prompt line is the input itself). */
export function submissions(screen: string, line: string): number {
  return plainLines(screen).filter((row) => PROMPT.test(row)).slice(0, -1).filter((row) => row.replace(PROMPT, '').trim() === line).length;
}

/** Claude Code's answer to the newest `/model` line. */
export function modelAnswer(screen: string, line: string): AgentCommandResult | undefined {
  const rows = plainLines(screen);
  const at = rows.map((row) => PROMPT.test(row) && row.replace(PROMPT, '').trim() === line).lastIndexOf(true);
  if (at < 0) return undefined;
  const rest = rows.slice(at + 1, at + 4);
  const next = rest.findIndex((row) => PROMPT.test(row));
  const answer = (next < 0 ? rest : rest.slice(0, next)).join(' ');
  const set = /⎿\s+(?:Set|Kept) model (?:to|as) ((?:Opus|Sonnet|Haiku|Fable) \d{1,2}(?:\.\d{1,2})?)\b/.exec(answer);
  if (set) return { outcome: 'done', model: set[1]! };
  return /⎿\s+Model '[^']*' not found/.test(answer) ? { outcome: 'not_found' } : undefined;
}

/** Claude Code's own "Switch model?" question after `/model` in a longer conversation, with Yes selected. */
export function asksToSwitchModel(screen: string): boolean {
  const rows = plainLines(screen).map((row) => row.trim()).filter(Boolean).slice(-8);
  return rows.includes('Switch model?') && rows.some((row) => /^❯ 1\. Yes, switch to \S/.test(row)) && rows.some((row) => /^2\. No, go back$/.test(row));
}

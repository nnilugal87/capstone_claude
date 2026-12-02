#!/usr/bin/env node
import { stdin, stdout } from 'node:process';

export const DENY_UNPARSEABLE =
  'SDLC pre-tool policy could not parse the tool request. Tool execution is denied rather than bypassing the safety policy.';

const RULES = [
  [/\bgit\s+push\b[^;&|]*(?:--force-with-lease|--force|-f(?:\s|$))/i,
    'Force-pushing is blocked by the Agentic SDLC repository policy. A human must perform any history-rewriting push explicitly.'],
  [/\bgit\s+push\b[^;&|]*--delete\b/i,
    'Remote branch deletion is blocked by the Agentic SDLC repository policy.'],
  [/\bgit\s+reset\s+--hard\b/i,
    'git reset --hard is blocked because it can destroy uncommitted repository work.'],
  [/\bgit\s+clean\b[^;&|]*-[a-z]*f[a-z]*\b/i,
    'Forced git clean is blocked because it can permanently delete untracked work.'],
  [/\bgit\s+branch\s+-D\b/i,
    'Forced branch deletion is blocked by the Agentic SDLC repository policy.'],
  [/\bgit\s+checkout\s+--\s+\.\s*(?:$|[;&|])/i,
    'Destructive checkout of the working tree is blocked because it can discard user changes.'],
  [/\bgit\s+restore\s+(?:--worktree\s+)?\.\s*(?:$|[;&|])/i,
    'Repository-wide destructive restore is blocked because it can discard user changes.'],
  [/\bgh\s+pr\s+merge\b/i,
    'Automated pull-request merging is blocked. The framework stops at human PR review.'],
  [/\bgh\s+repo\s+delete\b/i,
    'Repository deletion is blocked by the Agentic SDLC safety policy.'],
  [/\bnpm\s+audit\s+fix\b[^;&|]*--force\b/i,
    'npm audit fix --force is blocked because it can introduce unreviewed breaking dependency changes.'],
  [/\brm\s+-[a-z]*rf[a-z]*\s+(?:\/|\.|\.\.|\.git)(?:\s|$)/i,
    'Broad recursive filesystem deletion is blocked by the Agentic SDLC safety policy.'],
  [/\bremove-item\b[^;&|]*-recurse\b[^;&|]*-force\b[^;&|]*(?:\.git|(?:^|\s)\.(?:\s|$))/i,
    'Broad recursive PowerShell deletion is blocked by the Agentic SDLC safety policy.'],
];

export function collectStrings(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, output));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectStrings(item, output));
  return output;
}

export function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

export function evaluate(payload) {
  if (String(payload?.tool_name || '').toLowerCase() !== 'bash') return {};
  const commandText = collectStrings(payload.tool_input ?? {}).join(' ').replace(/\s+/g, ' ').trim();
  for (const [pattern, reason] of RULES) {
    if (pattern.test(commandText)) return denyOutput(reason);
  }
  return {};
}

export function handleInput(raw) {
  if (!raw.trim()) return {};
  try {
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return denyOutput(DENY_UNPARSEABLE);
    return evaluate(payload);
  } catch {
    return denyOutput(DENY_UNPARSEABLE);
  }
}

stdin.setEncoding('utf8');
let input = '';
stdin.on('data', (chunk) => { input += chunk; });
stdin.on('end', () => stdout.write(JSON.stringify(handleInput(input))));
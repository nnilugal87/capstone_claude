// PreToolUse hook: blocks policy violations (exit code 2 = block, stderr shown to Claude).
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
const tool = input.tool_name;
const args = input.tool_input ?? {};

const SECRET_FILE = /(^|[\\/])(\.env(\..+)?|.*\.(pem|key|p12)|credentials(\.json)?)$/i;
const ENV_EXAMPLE = /\.env\.example$/i;
const DANGEROUS_GIT = [
  [/git\s+push\b.*(--force|\s-f\b)/, 'force push is not allowed'],
  [/git\s+reset\s+--hard/, 'git reset --hard is not allowed'],
  [/--no-verify/, '--no-verify is not allowed'],
  [/git\s+add\s+(-A|--all|\.)(\s|$)/, 'stage files by name, not git add -A/.'],
  [/git\s+(commit|push)\b/, null], // handled below (branch check)
];

function block(reason) {
  console.error(`Blocked by policy: ${reason}`);
  process.exit(2);
}

if (['Read', 'Write', 'Edit'].includes(tool)) {
  const p = args.file_path ?? '';
  if (SECRET_FILE.test(p) && !ENV_EXAMPLE.test(p)) block(`secret file access (${p}); see .claude/rules/secrets.md`);
}

if (tool === 'Bash') {
  const cmd = args.command ?? '';
  for (const [re, msg] of DANGEROUS_GIT) {
    if (msg && re.test(cmd)) block(msg);
  }
  if (/\b(cat|type|Get-Content)\b.*\.env(\s|$)/.test(cmd)) block('reading .env is not allowed');
  if (/git\s+push\b.*\b(main|master)\b/.test(cmd)) block('never push to main');
}

process.exit(0);

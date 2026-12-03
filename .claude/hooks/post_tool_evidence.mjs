// PostToolUse hook: logs test/lint/build/audit runs as evidence for verification and the PR.
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
if (input.tool_name !== 'Bash') process.exit(0);

const cmd = input.tool_input?.command ?? '';
if (!/\b(npm\s+(test|run\s+(test|lint|build))|npx\s+(jest|eslint|tsc)|npm\s+audit)\b/.test(cmd)) process.exit(0);

const resp = input.tool_response ?? {};
const output = String(resp.stdout ?? resp.output ?? '') + String(resp.stderr ?? '');
const mask = (s) => s.replace(/\+?\d[\d\s().-]{8,}\d/g, '***').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '***@***');

mkdirSync('.claude/evidence', { recursive: true });
appendFileSync(
  '.claude/evidence/runs.jsonl',
  JSON.stringify({
    time: new Date().toISOString(),
    command: cmd,
    interrupted: Boolean(resp.interrupted),
    outputTail: mask(output).split('\n').slice(-40).join('\n'),
  }) + '\n',
);
process.exit(0);

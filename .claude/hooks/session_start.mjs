// SessionStart hook: injects pipeline state (stdout is added to Claude's context).
import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const steps = [
  ['requirements.md', '/sdlc-requirements'],
  ['architecture.md', '/sdlc-architecture'],
  ['design-review.md', '/sdlc-design-review'],
  ['impl-plan.md', '/sdlc-implementation-plan'],
  ['code-review.md', '/sdlc-code-review (after Step 5 tasks)'],
  ['verification.md', '/sdlc-final-verification'],
  ['pr-description.md', '/sdlc-pr-preparation'],
];

let branch = 'unknown';
try { branch = execSync('git branch --show-current', { encoding: 'utf8' }).trim(); } catch {}

const done = steps.filter(([f]) => existsSync(f)).map(([f]) => f);
const next = steps.find(([f]) => !existsSync(f));

console.log(`Agentic SDLC state — branch: ${branch}`);
console.log(`Completed documents: ${done.join(', ') || 'none'}`);
console.log(`Next step: ${next ? next[1] : 'all documents present — confirm PR status'}`);
if (branch === 'main') console.log('WARNING: on main; switch to story/ORD-3 before committing.');

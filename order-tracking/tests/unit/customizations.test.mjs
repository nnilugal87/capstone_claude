import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const hookPath = fileURLToPath(new URL('../.github/hooks/docs-sync.cjs', import.meta.url));

function runHook(eventText) {
  const result = spawnSync(process.execPath, [hookPath], {
    encoding: 'utf8',
    input: eventText,
  });
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout);
}

test('documentation hook adds guidance after source edits without echoing arguments', () => {
  const output = runHook(JSON.stringify({
    toolName: 'editFile',
    toolArgs: { filePath: 'src/orders.mjs', contents: 'private sample' },
  }));

  assert.match(output.additionalContext, /npm run docs:check/);
  assert.equal(JSON.stringify(output).includes('private sample'), false);
});

test('documentation hook stays quiet for reads and documentation-only edits', () => {
  assert.deepEqual(runHook(JSON.stringify({
    toolName: 'readFile',
    toolArgs: { filePath: 'src/orders.mjs' },
  })), {});
  assert.deepEqual(runHook(JSON.stringify({
    toolName: 'editFile',
    toolArgs: { filePath: 'requirements.md' },
  })), {});
});

test('documentation hook safely ignores malformed input', () => {
  assert.deepEqual(runHook('{not json'), {});
});

test('hook configuration is valid and points at the local script', async () => {
  const config = JSON.parse(await readFile(new URL('../.github/hooks/docs-sync.json', import.meta.url), 'utf8'));

  assert.equal(config.version, 1);
  assert.equal(config.hooks.postToolUse[0].command, 'node .github/hooks/docs-sync.cjs');
});

test('SDLC orchestrator declares specialist agents and all lifecycle gates', async () => {
  const orchestrator = await readFile(new URL('../.github/agents/sdlc-orchestrator.agent.md', import.meta.url), 'utf8');
  const verificationPrompt = await readFile(new URL('../.github/prompts/07-verify-and-pr.prompt.md', import.meta.url), 'utf8');

  assert.match(orchestrator, /^name: sdlc-orchestrator$/m);
  for (const agentName of ['requirements-analyst', 'architecture', 'design-review', 'implementation-planner', 'peer-reviewer', 'pr-description']) {
    assert.ok(orchestrator.includes(agentName), `Missing delegated agent: ${agentName}`);
  }
  for (const stage of ['Requirements', 'Architecture', 'Design review', 'Implementation plan', 'Implementation', 'Code review', 'Verification', 'PR preparation']) {
    assert.ok(orchestrator.includes(`**${stage}:**`), `Missing SDLC stage: ${stage}`);
  }
  assert.match(orchestrator, /If any test or verification check fails:/);
  assert.match(orchestrator, /Raise a defect/);
  assert.match(orchestrator, /Retest the defect/);
  assert.match(verificationPrompt, /raise a defect/i);
  assert.match(verificationPrompt, /rerun the failed check/i);
});

test('documentation check script passes for the current lifecycle artifacts', () => {
  const output = execFileSync(process.execPath, ['scripts/check-docs.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });

  assert.match(output, /4 acceptance criteria traced to tests/);
});
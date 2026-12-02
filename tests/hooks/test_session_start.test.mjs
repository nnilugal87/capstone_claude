import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hookPath = path.join(projectRoot, '.claude/hooks/session_start.mjs');

function runHook(input) {
  return spawnSync(process.execPath, [hookPath], { input, encoding: 'utf8', timeout: 20_000 });
}

test('emits guardrail context with the expected event shape', () => {
  const result = runHook(JSON.stringify({ session_id: 'test' }));
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(context.hookEventName, 'SessionStart');
  assert.match(context.additionalContext, /Agentic SDLC repository guardrails are active\./);
  assert.match(context.additionalContext, /Read CLAUDE\.md\./);
  assert.match(context.additionalContext, /Pull Request evidence -> pull-request\.md/);
  assert.match(context.additionalContext, /8\. If environment capability is unavailable/);
});

test('tolerates empty and malformed input', () => {
  for (const input of ['', 'not json at all']) {
    const result = runHook(input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, 'SessionStart');
  }
});
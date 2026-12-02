import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hookPath = path.join(projectRoot, '.claude/hooks/pre_tool_policy.mjs');

function runHook(input) {
  return spawnSync(process.execPath, [hookPath], { input, encoding: 'utf8', timeout: 20_000 });
}

function evaluate(command, toolName = 'Bash') {
  const result = runHook(JSON.stringify({ tool_name: toolName, tool_input: { command } }));
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function assertDenied(command) {
  const result = evaluate(command).hookSpecificOutput;
  assert.equal(result.hookEventName, 'PreToolUse');
  assert.equal(result.permissionDecision, 'deny', command);
  assert.ok(result.permissionDecisionReason, command);
}

test('denies destructive shell commands and allows ordinary commands', () => {
  for (const command of [
    'git push --force', 'git push origin main -f', 'git push --force-with-lease origin feature/x',
    'git push origin --delete feature/x', 'git reset --hard HEAD', 'git clean -fd',
    'git branch -D feature/x', 'git checkout -- .', 'git restore .', 'gh pr merge 123',
    'gh repo delete owner/repo --yes', 'npm audit fix --force', 'rm -rf .',
    'GIT RESET --HARD HEAD',
  ]) assertDenied(command);
  assert.deepEqual(evaluate('git push origin feature/example'), {});
  assert.deepEqual(evaluate('npm test'), {});
  assert.deepEqual(evaluate('git status --short'), {});
});

test('does not inspect non-shell tool arguments', () => {
  assert.deepEqual(evaluate('git push --force', 'Read'), {});
  const result = runHook(JSON.stringify({
    tool_name: 'Write', tool_input: { file_path: 'x', content: 'git reset --hard' },
  }));
  assert.deepEqual(JSON.parse(result.stdout), {});
});

test('allows empty input and denies malformed or non-object JSON', () => {
  assert.deepEqual(JSON.parse(runHook('').stdout), {});
  for (const input of ['{not valid json', '[1, 2, 3]']) {
    const result = JSON.parse(runHook(input).stdout).hookSpecificOutput;
    assert.equal(result.permissionDecision, 'deny');
    assert.match(result.permissionDecisionReason, /could not parse/);
  }
});
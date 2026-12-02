import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hookPath = path.join(projectRoot, '.claude/hooks/post_tool_evidence.mjs');

function makeRepository(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'post-evidence-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  return repo;
}

function runHook(payload, cwd) {
  return spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload), encoding: 'utf8', cwd, timeout: 20_000,
  });
}

function bashPayload(command, response = { exit_code: 0 }, cwd) {
  return {
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: response,
    ...(cwd ? { cwd } : {}),
  };
}

test('successful verification gets reminder; non-verification and failure do not', () => {
  const success = runHook(bashPayload('npm test'), projectRoot);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(JSON.parse(success.stdout).hookSpecificOutput.additionalContext,
    'Record the actual command, result, and evidence in the active SDLC artifact.');
  assert.deepEqual(JSON.parse(runHook(bashPayload('ls -la'), projectRoot).stdout), {});
  assert.deepEqual(JSON.parse(runHook(bashPayload('npm test', { exit_code: 1 }), projectRoot).stdout), {});
});

test('audit contains minimal metadata and never records arguments or error text', (t) => {
  const repo = makeRepository(t);
  const marker = 'marker-arg-7f3a';
  runHook(bashPayload(`npm test --${marker}`, { exit_code: 2, error: marker, stderr: marker }, repo), repo);
  const auditPath = path.join(repo, '.git', 'claude-hooks-audit.jsonl');
  const raw = fs.readFileSync(auditPath, 'utf8');
  assert.ok(!raw.includes(marker));
  const [record] = raw.trim().split('\n').map(JSON.parse);
  assert.deepEqual(Object.keys(record).sort(), ['command_family', 'outcome', 'timestamp', 'tool_name']);
  assert.equal(record.tool_name, 'Bash');
  assert.equal(record.command_family, 'npm_test');
  assert.equal(record.outcome, 'failure');
  assert.match(record.timestamp, /Z$/);
});

test('records other failures and tolerates invalid input and non-git directories', (t) => {
  const repo = makeRepository(t);
  runHook(bashPayload('ls', { is_error: true }, repo), repo);
  const audit = fs.readFileSync(path.join(repo, '.git', 'claude-hooks-audit.jsonl'), 'utf8');
  assert.equal(JSON.parse(audit.trim()).outcome, 'failure');
  assert.equal(JSON.parse(audit.trim()).command_family, 'other');

  const emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'post-evidence-empty-'));
  t.after(() => fs.rmSync(emptyDirectory, { recursive: true, force: true }));
  const noGit = runHook(bashPayload('ls -la', { exit_code: 0 }, emptyDirectory), emptyDirectory);
  assert.equal(noGit.status, 0, noGit.stderr);
  assert.deepEqual(JSON.parse(noGit.stdout), {});
  assert.equal(fs.existsSync(path.join(emptyDirectory, 'claude-hooks-audit.jsonl')), false);

  const invalid = spawnSync(process.execPath, [hookPath], { input: 'garbage', encoding: 'utf8' });
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.deepEqual(JSON.parse(invalid.stdout), {});
});
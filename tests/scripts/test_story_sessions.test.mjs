import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  defaultBranch,
  listSessions,
  resumeSession,
  startSession,
  statusSession,
  StorySessionError,
} from '../../.claude/scripts/story_sessions.mjs';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'sdlc-test',
  GIT_AUTHOR_EMAIL: 'sdlc-test@example.invalid',
  GIT_COMMITTER_NAME: 'sdlc-test',
  GIT_COMMITTER_EMAIL: 'sdlc-test@example.invalid',
};

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

function makeRepository(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'story-sessions-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(['init', '-q', '-b', 'main'], repo);
  fs.mkdirSync(path.join(repo, 'sample-app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'sample-app', 'README.md'), 'baseline\n');
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'baseline'], repo);
  return repo;
}

test('start creates branch from default and artifact path without worktrees', (t) => {
  const repo = makeRepository(t);
  const result = startSession(repo, 'sample-app', 'STORY-1');
  assert.equal(result.storyBranch, 'story/STORY-1');
  assert.equal(result.baseBranch, 'main');
  assert.equal(git(['branch', '--show-current'], repo), 'story/STORY-1');
  assert.equal(result.artifactDirectory, 'sample-app/docs/sdlc/stories/STORY-1');
  assert.ok(fs.statSync(path.join(repo, result.artifactDirectory)).isDirectory());
  assert.equal(git(['worktree', 'list'], repo).split('\n').length, 1);
});

test('start refuses dirty tree and existing story branch', (t) => {
  const repo = makeRepository(t);
  fs.writeFileSync(path.join(repo, 'sample-app', 'README.md'), 'changed\n');
  assert.throws(() => startSession(repo, 'sample-app', 'STORY-1'), /uncommitted changes/);
  assert.equal(git(['branch', '--show-current'], repo), 'main');
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'clear dirty state'], repo);
  startSession(repo, 'sample-app', 'STORY-1');
  git(['switch', 'main'], repo);
  assert.throws(() => startSession(repo, 'sample-app', 'STORY-1'), /already exists/);
});

test('resume refuses missing branch and switches only when clean', (t) => {
  const repo = makeRepository(t);
  assert.throws(() => resumeSession(repo, 'STORY-9'), /No story branch/);
  startSession(repo, 'sample-app', 'STORY-1');
  fs.writeFileSync(path.join(repo, 'sample-app', 'work.txt'), 'story one\n');
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'story work'], repo);
  git(['switch', 'main'], repo);
  startSession(repo, 'sample-app', 'STORY-2');
  fs.writeFileSync(path.join(repo, 'sample-app', 'dirty.txt'), 'uncommitted\n');
  assert.throws(() => resumeSession(repo, 'STORY-1'), /uncommitted changes/);
  assert.equal(git(['branch', '--show-current'], repo), 'story/STORY-2');
});

test('resume on current branch is a no-op while dirty', (t) => {
  const repo = makeRepository(t);
  startSession(repo, 'sample-app', 'STORY-1');
  fs.writeFileSync(path.join(repo, 'sample-app', 'README.md'), 'in progress\n');
  assert.equal(resumeSession(repo, 'STORY-1').switched, false);
});

test('list and status report session state', (t) => {
  const repo = makeRepository(t);
  startSession(repo, 'sample-app', 'STORY-1');
  git(['switch', 'main'], repo);
  const orphanArtifacts = path.join(repo, 'sample-app/docs/sdlc/stories/STORY-3');
  fs.mkdirSync(orphanArtifacts, { recursive: true });
  const listing = listSessions(repo, 'sample-app');
  assert.deepEqual(listing.sessions.map((session) => session.storyId), ['STORY-1', 'STORY-3']);
  assert.equal(listing.sessions[0].branchExists, true);
  assert.equal(listing.sessions[1].artifactDirectoryExists, true);
  startSession(repo, 'sample-app', 'STORY-2');
  fs.writeFileSync(path.join(repo, 'sample-app', 'README.md'), 'dirty\n');
  const status = statusSession(repo, 'sample-app');
  assert.equal(status.isStoryBranch, true);
  assert.equal(status.storyId, 'STORY-2');
  assert.equal(status.workingTreeClean, false);
  assert.equal(status.changedPathCount, 1);
});

test('invalid inputs are rejected and default branch falls back to master', (t) => {
  const repo = makeRepository(t);
  assert.throws(() => startSession(repo, 'sample-app', 'bad id;rm'), /Story ID/);
  assert.throws(() => startSession(repo, 'sample-app', 'STORY-1', 'feature/x'), /must start with/);
  assert.throws(() => startSession(repo, 'sample-app', 'STORY-1', 'story/bad..name'), /not a valid Git branch/);
  assert.throws(() => startSession(repo, '../outside', 'STORY-1'), /must not contain/);
  git(['branch', '-m', 'main', 'master'], repo);
  assert.equal(defaultBranch(repo), 'master');
  git(['branch', '-m', 'master', 'trunk'], repo);
  assert.throws(() => defaultBranch(repo), /Cannot determine the default branch/);
});

test('reports operational failures with the safe domain error type', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'story-sessions-outside-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.throws(() => startSession(repo, 'sample-app', 'STORY-1'), StorySessionError);
});
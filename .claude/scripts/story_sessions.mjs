#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const STORY_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9])?$/;
const BRANCH_PREFIX = 'story/';
const GIT_TIMEOUT_MS = 60_000;

export class StorySessionError extends Error {}

export function runGit(args, cwd, check = true) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error?.code === 'ENOENT') {
    throw new StorySessionError('git is not installed or not on PATH.');
  }
  if (result.error?.code === 'ETIMEDOUT') {
    throw new StorySessionError(`git ${args[0]} timed out.`);
  }
  if (result.error) {
    throw new StorySessionError(`git ${args[0]} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (!check) return null;
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/, 1)[0] || 'unknown error';
    throw new StorySessionError(`git ${args[0]} failed: ${detail}`);
  }
  return result.stdout.trim();
}

function existingPathRealpath(candidate) {
  const suffix = [];
  let current = candidate;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...suffix);
}

export function repositoryRoot(cwd) {
  const root = runGit(['rev-parse', '--show-toplevel'], cwd, false);
  if (!root) throw new StorySessionError('Not inside a Git working tree.');
  if (runGit(['rev-parse', '--is-bare-repository'], root) !== 'false') {
    throw new StorySessionError('Story sessions are not supported in a bare Git repository.');
  }
  return fs.realpathSync(root);
}

export function normalizeStoryId(storyId) {
  if (typeof storyId !== 'string' || !STORY_ID_PATTERN.test(storyId)) {
    throw new StorySessionError(
      'Story ID must start and end with a letter or number, contain only letters, numbers, dot, underscore, or hyphen, and be at most 80 characters.',
    );
  }
  return storyId.toUpperCase();
}

export function validateApplicationRoot(repoRoot, applicationRoot) {
  if (typeof applicationRoot !== 'string' || !applicationRoot.trim()) {
    throw new StorySessionError('Application Root must be a non-empty path relative to the repository root.');
  }
  const segments = applicationRoot.split(/[\\/]/);
  if (path.isAbsolute(applicationRoot) || path.win32.isAbsolute(applicationRoot) || segments.includes('..')) {
    throw new StorySessionError("Application Root must be relative and must not contain '..'.");
  }
  const normalized = path.normalize(applicationRoot);
  const resolved = existingPathRealpath(path.resolve(repoRoot, normalized));
  const relative = path.relative(repoRoot, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new StorySessionError('Application Root must be inside the repository.');
  }
  return normalized.split(path.sep).join('/');
}

export function storyBranchName(storyId, storyBranch, cwd) {
  const name = storyBranch || `${BRANCH_PREFIX}${storyId}`;
  if (!name.startsWith(BRANCH_PREFIX)) {
    throw new StorySessionError(`Story Branch must start with '${BRANCH_PREFIX}'.`);
  }
  if (runGit(['check-ref-format', '--branch', name], cwd, false) === null) {
    throw new StorySessionError(`Story Branch is not a valid Git branch name: ${name}`);
  }
  return name;
}

export function artifactDirectory(applicationRoot, storyId) {
  return `${applicationRoot}/docs/sdlc/stories/${storyId}`;
}

export function branchExists(repoRoot, name) {
  return runGit(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], repoRoot, false) !== null;
}

export function currentBranch(repoRoot) {
  return runGit(['branch', '--show-current'], repoRoot);
}

export function dirtyEntries(repoRoot) {
  const output = runGit(['status', '--porcelain'], repoRoot);
  return output ? output.split(/\r?\n/).filter(Boolean) : [];
}

export function requireCleanTree(repoRoot) {
  const entries = dirtyEntries(repoRoot);
  if (entries.length) {
    const preview = entries.slice(0, 10);
    const more = entries.length > 10 ? ` (and ${entries.length - 10} more)` : '';
    throw new StorySessionError(
      `Working tree has uncommitted changes. Commit or stash them yourself, then retry. Nothing was changed. Changed paths: ${preview.join('; ')}${more}`,
    );
  }
}

export function defaultBranch(repoRoot) {
  const remoteHead = runGit(
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    repoRoot,
    false,
  );
  if (remoteHead?.startsWith('origin/')) {
    const candidate = remoteHead.slice('origin/'.length);
    if (branchExists(repoRoot, candidate)) return candidate;
  }
  for (const candidate of ['main', 'master']) {
    if (branchExists(repoRoot, candidate)) return candidate;
  }
  throw new StorySessionError('Cannot determine the default branch: no origin/HEAD, local main, or local master.');
}

export function artifactFiles(repoRoot, applicationRoot, storyId) {
  if (!applicationRoot) return null;
  const directory = path.join(repoRoot, ...artifactDirectory(applicationRoot, storyId).split('/'));
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) return [];
  return fs.readdirSync(directory)
    .filter((name) => fs.statSync(path.join(directory, name)).isFile())
    .sort();
}

export function startSession(cwd, applicationRoot, storyId, storyBranch) {
  const repoRoot = repositoryRoot(cwd);
  const normalizedStoryId = normalizeStoryId(storyId);
  const appRoot = validateApplicationRoot(repoRoot, applicationRoot);
  const branch = storyBranchName(normalizedStoryId, storyBranch, repoRoot);
  if (branchExists(repoRoot, branch)) {
    throw new StorySessionError(`Story branch already exists: ${branch}. Use RESUME to switch to it.`);
  }
  requireCleanTree(repoRoot);
  const base = defaultBranch(repoRoot);
  runGit(['switch', '-c', branch, base], repoRoot);
  fs.mkdirSync(path.join(repoRoot, ...artifactDirectory(appRoot, normalizedStoryId).split('/')), { recursive: true });
  return {
    ok: true,
    action: 'START',
    storyId: normalizedStoryId,
    storyBranch: branch,
    baseBranch: base,
    currentBranch: branch,
    artifactDirectory: artifactDirectory(appRoot, normalizedStoryId),
    artifacts: [],
  };
}

export function resumeSession(cwd, storyId, storyBranch, applicationRoot) {
  const repoRoot = repositoryRoot(cwd);
  const normalizedStoryId = normalizeStoryId(storyId);
  const branch = storyBranchName(normalizedStoryId, storyBranch, repoRoot);
  const appRoot = applicationRoot ? validateApplicationRoot(repoRoot, applicationRoot) : null;
  if (!branchExists(repoRoot, branch)) {
    throw new StorySessionError(`No story branch named ${branch}. Use START to create it.`);
  }
  const switched = currentBranch(repoRoot) !== branch;
  if (switched) {
    requireCleanTree(repoRoot);
    runGit(['switch', branch], repoRoot);
  }
  return {
    ok: true,
    action: 'RESUME',
    storyId: normalizedStoryId,
    storyBranch: branch,
    switched,
    currentBranch: branch,
    artifactDirectory: appRoot ? artifactDirectory(appRoot, normalizedStoryId) : null,
    artifacts: artifactFiles(repoRoot, appRoot, normalizedStoryId),
  };
}

export function statusSession(cwd, applicationRoot) {
  const repoRoot = repositoryRoot(cwd);
  const appRoot = applicationRoot ? validateApplicationRoot(repoRoot, applicationRoot) : null;
  const branch = currentBranch(repoRoot) || null;
  const isStory = Boolean(branch?.startsWith(BRANCH_PREFIX));
  const storyId = isStory ? branch.slice(BRANCH_PREFIX.length).toUpperCase() : null;
  const entries = dirtyEntries(repoRoot);
  return {
    ok: true,
    action: 'STATUS',
    currentBranch: branch,
    isStoryBranch: isStory,
    storyId,
    workingTreeClean: entries.length === 0,
    changedPathCount: entries.length,
    artifactDirectory: appRoot && storyId ? artifactDirectory(appRoot, storyId) : null,
    artifacts: appRoot && storyId ? artifactFiles(repoRoot, appRoot, storyId) : null,
  };
}

export function listSessions(cwd, applicationRoot) {
  const repoRoot = repositoryRoot(cwd);
  const appRoot = applicationRoot ? validateApplicationRoot(repoRoot, applicationRoot) : null;
  const branchOutput = runGit(
    ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BRANCH_PREFIX}`],
    repoRoot,
  );
  const branches = new Map();
  for (const name of branchOutput ? branchOutput.split(/\r?\n/) : []) {
    branches.set(name.slice(BRANCH_PREFIX.length).toUpperCase(), name);
  }
  const artifactIds = new Set();
  if (appRoot) {
    const storiesDirectory = path.join(repoRoot, ...`${appRoot}/docs/sdlc/stories`.split('/'));
    if (fs.existsSync(storiesDirectory)) {
      for (const entry of fs.readdirSync(storiesDirectory, { withFileTypes: true })) {
        if (entry.isDirectory() && STORY_ID_PATTERN.test(entry.name)) artifactIds.add(entry.name.toUpperCase());
      }
    }
  }
  const active = currentBranch(repoRoot);
  const sessions = [...new Set([...branches.keys(), ...artifactIds])].sort().map((id) => {
    const branch = branches.get(id) ?? null;
    return {
      storyId: id,
      storyBranch: branch,
      branchExists: branch !== null,
      isCurrent: branch !== null && branch === active,
      artifactDirectory: appRoot ? artifactDirectory(appRoot, id) : null,
      artifactDirectoryExists: artifactIds.has(id),
    };
  });
  return { ok: true, action: 'LIST', currentBranch: active || null, sessions };
}

function parseArguments(argv) {
  const [command, ...tokens] = argv;
  if (!['start', 'resume', 'status', 'list'].includes(command)) {
    throw new StorySessionError('Usage: story_sessions.mjs <start|resume|status|list> [options]');
  }
  const options = {};
  const optionNames = {
    '--application-root': 'applicationRoot',
    '--story-id': 'storyId',
    '--story-branch': 'storyBranch',
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const option = optionNames[token];
    if (!option || !tokens[index + 1] || tokens[index + 1].startsWith('--')) {
      throw new StorySessionError(`Invalid or incomplete option: ${token}`);
    }
    options[option] = tokens[index + 1];
    index += 1;
  }
  if (command === 'start' && (!options.applicationRoot || !options.storyId)) {
    throw new StorySessionError('start requires --application-root and --story-id.');
  }
  if (command === 'resume' && !options.storyId) {
    throw new StorySessionError('resume requires --story-id.');
  }
  if (!['start', 'resume'].includes(command) && options.storyId) {
    throw new StorySessionError(`${command} does not accept --story-id.`);
  }
  if (!['start', 'resume'].includes(command) && options.storyBranch) {
    throw new StorySessionError(`${command} does not accept --story-branch.`);
  }
  return { command, options };
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  try {
    const { command, options } = parseArguments(argv);
    let result;
    if (command === 'start') {
      result = startSession(cwd, options.applicationRoot, options.storyId, options.storyBranch);
    } else if (command === 'resume') {
      result = resumeSession(cwd, options.storyId, options.storyBranch, options.applicationRoot);
    } else if (command === 'status') {
      result = statusSession(cwd, options.applicationRoot);
    } else {
      result = listSessions(cwd, options.applicationRoot);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
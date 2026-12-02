#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stdin, stdout } from 'node:process';

export const AUDIT_FILE_NAME = 'claude-hooks-audit.jsonl';
export const EVIDENCE_REMINDER = 'Record the actual command, result, and evidence in the active SDLC artifact.';

const VERIFICATION_FAMILIES = [
  ['browser_test', /\bnpm\s+run\s+test:browser\b|\bplaywright\b/i],
  ['npm_test', /\bnpm\s+test\b|\bnpm\s+run\s+test\b/i],
  ['lint', /\bnpm\s+run\s+lint\b/i],
  ['typescript', /\bnpx\s+tsc\b|(?:^|\s|\/)tsc(?:\s|$)/i],
  ['build', /\bnpm\s+run\s+build\b/i],
  ['npm_audit', /\bnpm\s+audit\b/i],
];

export function collectStrings(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, output));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectStrings(item, output));
  return output;
}

export function readPayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function classifyCommand(payload) {
  const commandText = collectStrings(payload.tool_input ?? {}).join(' ').replace(/\s+/g, ' ').trim();
  return VERIFICATION_FAMILIES.find(([, pattern]) => pattern.test(commandText))?.[0] ?? null;
}

export function isFailure(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  if (response.exit_code !== undefined && response.exit_code !== null) {
    const value = Number(response.exit_code);
    if ((typeof response.exit_code === 'string' && !response.exit_code.trim()) || Number.isNaN(value) || value !== 0) return true;
  }
  if (response.is_error === true) return true;
  return response.error !== undefined && response.error !== null && response.error !== '' && response.error !== false;
}

export function resolveGitDirectory(cwd) {
  try {
    const result = spawnSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (result.status !== 0 || result.error) return null;
    const gitDir = result.stdout.trim();
    if (!gitDir) return null;
    return path.resolve(cwd, gitDir);
  } catch {
    return null;
  }
}

export function appendAuditRecord(cwd, record) {
  try {
    const gitDirectory = resolveGitDirectory(cwd);
    if (!gitDirectory || !fs.statSync(gitDirectory).isDirectory()) return;
    fs.appendFileSync(path.join(gitDirectory, AUDIT_FILE_NAME), `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    return;
  }
}

export function handlePayload(payload, cwd = process.cwd()) {
  if (String(payload.tool_name || '').toLowerCase() !== 'bash') return {};
  const workingDirectory = typeof payload.cwd === 'string' && fs.existsSync(payload.cwd)
    && fs.statSync(payload.cwd).isDirectory() ? payload.cwd : cwd;
  const family = classifyCommand(payload);
  const failed = isFailure(payload.tool_response);
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  appendAuditRecord(workingDirectory, {
    timestamp,
    tool_name: 'Bash',
    command_family: family || 'other',
    outcome: failed ? 'failure' : 'success',
  });
  if (family && !failed) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: EVIDENCE_REMINDER,
      },
    };
  }
  return {};
}

stdin.setEncoding('utf8');
let input = '';
stdin.on('data', (chunk) => { input += chunk; });
stdin.on('end', () => stdout.write(JSON.stringify(handlePayload(readPayload(input)))));
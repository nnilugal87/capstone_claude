#!/usr/bin/env node
import { stdin, stdout } from 'node:process';

export const ADDITIONAL_CONTEXT = `Agentic SDLC repository guardrails are active.

Before performing lifecycle work:

1. Read CLAUDE.md.

2. Respect lifecycle artifact ownership:
   - Requirements Approval -> requirements.md
   - Architecture Approval -> architecture.md
   - Design Review Outcome -> design-review.md
   - Implementation Plan Approval and task status -> impl-plan.md
   - Implementation evidence -> implementation-log.md
   - Code Review Outcome -> code-review.md
   - Final Verification Outcome -> verification.md
   - Pull Request evidence -> pull-request.md

3. Never infer human approval.

4. Historical review metadata must not override later approval stored in the
   authoritative artifact.

5. Do not claim tests, builds, Git operations, remote pushes, or pull requests
   succeeded unless they were actually executed successfully.

6. Independent review agents must report required corrections rather than
   silently modifying reviewed production code.

7. Preserve human approval and acceptance gates.

8. If environment capability is unavailable, record the limitation instead of
   fabricating completion.`;

export function readPayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function createOutput() {
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: ADDITIONAL_CONTEXT,
    },
  };
}

stdin.setEncoding('utf8');
let input = '';
stdin.on('data', (chunk) => { input += chunk; });
stdin.on('end', () => stdout.write(JSON.stringify(createOutput(readPayload(input)))));
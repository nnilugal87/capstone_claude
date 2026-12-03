# Agentic SDLC Pipeline — Project Instructions

Project: ORD-3 Guest Order Tracking Portal & SMS Updates (Node.js + TypeScript).
Story source: https://epam-team-ilai2jty.atlassian.net/browse/ORD-3

## Pipeline (each step has a command, a skill and an agent)
| Step | Command | Agent | Output |
|------|---------|-------|--------|
| 1 Requirements | /sdlc-requirements | requirements-analyst | requirements.md |
| 2 Architecture | /sdlc-architecture | solution-architect | architecture.md |
| 3 Design review | /sdlc-design-review | design-reviewer | design-review.md (+ architecture.md updates) |
| 4 Planning | /sdlc-implementation-plan | implementation-planner | impl-plan.md |
| 5 Implementation | /sdlc-implement-task | implementation-engineer | src/, tests/ |
| 6 Code review | /sdlc-code-review | code-reviewer | code-review.md |
| 7 Verification | /sdlc-final-verification | verification-engineer | verification.md |
| 8 Pull request | /sdlc-pr-preparation | pr-preparer | pr-description.md, CHANGELOG.md |
Run everything with /sdlc-orchestrate (agent: sdlc-orchestrator).

## Ground rules
- Each step reads the previous step's document; never skip a step or invent requirements. Ambiguity → ask the user.
- Human approval is required at the end of Steps 1–4 and before Step 8 opens a PR. Commit each document once approved.
- Document-only steps (1–4, 6–8) must not edit production code. Only Step 5 writes to `src/` and `tests/`.
- Implement one task from impl-plan.md at a time; mark it done in the plan; commit per task.
- Rules in `.claude/rules/` always apply (secrets, git, code quality).
- Hooks in `.claude/hooks/` enforce policy and log test evidence to `.claude/evidence/` (git-ignored).

## Commands
- Install: `npm install` · Test: `npm test` · Lint: `npm run lint` · Build: `npm run build`
  (scripts created in Step 5; until then they do not exist).

## Conventions
- Branch `story/ORD-3`; commits `type(ORD-3): summary`.
- Requirement IDs (FR-n, NFR-n) are referenced in tests, reviews and the PR.

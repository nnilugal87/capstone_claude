---
name: sdlc-orchestration
description: Drive the 8-step agentic SDLC, choosing the next step from existing documents and gating on human approval.
---
1. Detect state (see `.claude/rules/workflow-state.md`): first missing document in order requirements.md → architecture.md → design-review.md → impl-plan.md → src/ tasks Done → code-review.md → verification.md → pr-description.md.
2. Delegate that step to its agent (see CLAUDE.md table).
3. Summarise the output; ask the user to approve, revise or stop.
4. Loop until a PR exists. Step 5 repeats per task; after Step 6/7 findings, return to Step 5.

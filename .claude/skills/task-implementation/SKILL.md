---
name: task-implementation
description: Step 5 procedure. Implement one approved task with tests and commit.
---
1. Read impl-plan.md; choose the next task whose dependencies are Done (or the one the user named). Show the plan for it and wait for approval if it is non-trivial.
2. Write tests first for the task's FR/NFR (happy path plus Not Found / missing-field / invalid-input cases).
3. Implement in `src/`; follow `.claude/rules/code-quality.md` and secrets rule.
4. Run `npm test` and `npm run lint`; fix until green. Report actual output.
5. Mark the task Done in impl-plan.md; commit `type(ORD-3): <task title> (T-nn)`.
6. Stop and report; do not begin the next task unasked.

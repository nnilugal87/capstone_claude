---
name: implementation-planning
description: Step 4 procedure. Produce a dependency-ordered task list in impl-plan.md.
---
1. Read architecture.md and design-review.md.
2. Write `impl-plan.md` with a task table: ID (T-01…), title, description, FR/NFR links, depends-on, priority, estimate, test notes, status (Todo/In progress/Done/Blocked).
3. Order by dependency: scaffold and tooling → domain types/interfaces → mocks → services → API → UI → SMS flow → hardening → docs.
4. Add a "Blocked tasks" section naming the blocker, plus a critical-path list and a Mermaid dependency graph.
5. Get approval; commit `docs(ORD-3): add impl-plan.md`.

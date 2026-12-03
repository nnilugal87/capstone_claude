---
name: requirements-analysis
description: Step 1 procedure. Turn a user story (Jira/Confluence/Word/pasted) into requirements.md after clarifying questions.
---
1. Obtain the story. Jira/Confluence needs an authorized connector; otherwise ask the user to paste it. For .docx use a docx extraction tool.
2. List ambiguities (scope, stack, verification, data sources, limits). Ask the user in one batch with AskUserQuestion; offer a recommended default.
3. Write `requirements.md`: story, agreed decisions, FR-n per acceptance criterion, NFR-n (security, privacy, reliability, performance, accessibility, testability), interfaces, out of scope, assumptions, AC traceability table.
4. Make requirements atomic and testable; no solution detail beyond agreed decisions.
5. Ask the user to approve; then commit `docs(ORD-3): add requirements.md`.

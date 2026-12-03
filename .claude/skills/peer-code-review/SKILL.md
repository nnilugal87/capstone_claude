---
name: peer-code-review
description: Step 6 procedure. Checklist review of the implementation; writes code-review.md.
---
Review `git diff main...HEAD` against requirements.md. For each area give Pass/Fail and findings (file:line, severity, fix):
- Correctness: each component behaves as in requirements.md.
- Security: secrets excluded from output; input validated; uniform errors; no PII in logs/URLs.
- Error Handling: API failures, missing files, empty data handled gracefully.
- Test Coverage: happy path AND Not Found / missing-field cases.
- Code Clarity: names self-explanatory; logic readable without comments.
- DRY: duplicated logic that should be shared.
- Dependency Safety: `npm audit`, outdated or vulnerable packages.
Write `code-review.md` with a summary verdict. Do not change code; the user decides which findings to fix (then Step 5 is re-run).

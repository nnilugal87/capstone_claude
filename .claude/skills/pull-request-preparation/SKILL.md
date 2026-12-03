---
name: pull-request-preparation
description: Step 8 procedure. Produce PR description, changelog entry and reviewer checklist; open the PR on user confirmation.
---
1. Gather: git log/diff vs main, verification.md, code-review.md, impl-plan.md.
2. Write `pr-description.md` with exactly these sections: Summary (2–3 sentences); Changes Made (file-by-file bullets with reason); Test Evidence (real test output or CI link); Known Limitations (Not Found / out of scope); Reviewer Checklist (tick-list).
3. Add a `CHANGELOG.md` entry (Keep a Changelog format) for ORD-3.
4. Show the user; on confirmation: `git push -u origin story/ORD-3` and `gh pr create --base main --title "ORD-3: ..." --body-file pr-description.md`.
5. Report the PR URL.

---
name: design-review
description: Step 3 procedure. Structured senior review of architecture.md producing design-review.md and architecture updates.
---
1. Read requirements.md and architecture.md.
2. Check: requirement coverage (every FR/NFR mapped), security and enumeration/timing leaks, PII handling, SMS idempotency and retries, opt-out races, rate limiting, mock/real swap-ability, testability, accessibility, single points of failure, over-engineering.
3. Write `design-review.md`: table of findings (ID, area, severity, description, recommendation, decision Accepted/Rejected/Deferred, rationale), then agreed design decisions.
4. Update architecture.md for every accepted finding and note the change in a "Revision history" section.
5. Get user sign-off; commit both files.

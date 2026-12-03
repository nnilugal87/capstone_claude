---
name: final-verification
description: Step 7 procedure. Run unit, integration and content-quality verification and record evidence.
---
1. Run `npm run lint`, `npm run build`, `npm test -- --coverage`, `npm audit`. Capture real output.
2. Run integration tests against the running API with mocks: track happy path, wrong contact, unknown order, rate limit, carrier event → SMS sent once, duplicate event → no second SMS, STOP → no further SMS.
3. Content-quality check of outputs: error text is generic, SMS ≤ 160 chars with link, no PII in responses/logs, timeline/ETA/map render rules.
4. Write `verification.md`: commands + output excerpts, coverage, requirement-to-evidence matrix (AC1–3, FR, NFR), failures and known limitations.
5. If anything fails, report it plainly; do not claim success.

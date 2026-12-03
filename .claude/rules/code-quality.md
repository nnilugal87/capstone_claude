# Code Quality Rule
- TypeScript strict mode; no `any` without justification.
- Self-explanatory names; small functions; no duplicated logic (extract shared helpers).
- Validate all external input at the boundary; handle API failures, missing data, empty results.
- Every requirement (FR/NFR) has at least one test; include happy path and Not Found / missing-field cases.
- Mock SMS provider, carrier feed and order store behind interfaces; no real network calls in tests.
- Pin dependencies; run `npm audit` before verification.

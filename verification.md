# Verification — ORD-3

## Command Results

- `npm run lint`: passed.
- `npm run build`: passed.
- `npm test -- --coverage --runInBand`: 38 suites and 834 tests passed; 98.3% lines, 97.71% statements, 96.16% branches, 98.07% functions.
- `npm audit --omit=dev`: found 0 vulnerabilities.
- T-41 accessibility test: axe default tracking page passed with zero violations for WCAG 2 A/AA and WCAG 2.1 A/AA tags.
- T-42 performance test: 500 `/api/track` mock-store requests passed; p95 assertion is below 500 ms.

## Requirements Evidence

| Area | Evidence |
|---|---|
| AC1 / FR-1–6 | Static `/track`, strict tracking schema, phone/email verification, timeline, ETA and optional coordinates. |
| AC2 / FR-7–11 | Consent, SHIPPED/OUT_FOR_DELIVERY dispatch, delivered gate, ledger claiming and retry behavior. |
| AC3 / FR-12–15 | STOP variants, persistent opt-out, generic 404/429 behavior and PII-safe logging/tests. |
| NFR-1–3 | Strict Zod validation, failed-attempt limits, HMAC and uniform verification failure behavior. |
| NFR-4–7 | Environment-only secrets, helmet/security headers, redaction and retry-safe SMS dispatch. |
| NFR-8–10 | Mobile CSS, 500 ms p95 test, axe check and 98.3% line coverage. |
| NFR-11 | Repository/provider interfaces and composition root. |

## Known Limitations

- Mock order store, carrier feed and SMS provider are intentionally in-memory/file demo components.
- Failed-attempt limiter state is in-memory and not suitable for multi-process production use.
- Re-opt-in after STOP and webhook authentication throttling are deferred.
- Jest reports an open-handle warning after otherwise successful suite completion.

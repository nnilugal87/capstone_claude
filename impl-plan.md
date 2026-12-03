# Implementation Plan — ORD-3: Guest Order Tracking Portal & SMS Updates

Inputs: [requirements.md](requirements.md) · [architecture.md](architecture.md) (v2) · [design-review.md](design-review.md) · Status: Draft, pending approval

Conventions
- Estimates are in hours; every task is at most 4 h (half a day).
- Priority: P0 = on the critical path or a security/compliance must-have, P1 = required for the acceptance criteria, P2 = nice-to-have or deferred.
- Status: Todo / In progress / Done / Blocked. All tasks start as Todo except those listed under "Blocked tasks".
- Each task includes its own unit tests; the later "hardening" tasks add cross-component integration tests.
- Rate limiting is planned per **architecture v2** (failed attempts only; per-IP 5/15 min, per-(orderId, IP) 5/15 min, global per-orderId cap 20/15 min). This differs from NFR-2's wording; see Open items.

## 1. Task table

### Phase A: Scaffold and tooling

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-01 | Project scaffold | `package.json` (Node 20), strict `tsconfig.json`, folder structure per arch s10, deps (express, helmet, zod, pino, libphonenumber-js, leaflet; dev: typescript, jest, ts-jest, supertest, axe), `npm` scripts (`build`, `start`, `dev`, `test`) | D2, NFR-11 | - | P0 | 2 | `npm run build` compiles an empty entrypoint; `npm test` runs | Done |
| T-02 | Test and lint tooling | Jest + ts-jest + supertest config, fake-timer helper, ESLint/Prettier, coverage threshold 80% lines enforced in Jest config | NFR-10, DR-18 | T-01 | P0 | 2 | `npm test -- --coverage` fails when coverage is below 80% (verify with a temporary dummy gap) | Done |
| T-03 | `.env.example` baseline and `.gitignore` check | Extend the existing `.env.example` (created in the framework commit) so it has documented placeholders: `PORT`, `DEFAULT_REGION`, `SMS_PROVIDER`, `SMS_API_KEY`, `SMS_FROM_NUMBER`, `SMS_WEBHOOK_SECRET`, `TRACKING_BASE_URL`, `MAP_TILE_URL`, `DATA_DIR`, `RATE_LIMIT_MAX`. Ensure `.env` is in `.gitignore` | NFR-4 | T-01 | P0 | 1 | `.env.example` contains no real secrets; `git check-ignore .env` succeeds | Done |
| T-04 | `.env.example` architecture v2 variables | Add and document: `CARRIER_WEBHOOK_SECRET`, `NOTIFY_ON_DELIVERED` (default `false`), `TRUST_PROXY` (default `false`; hop count or CIDR list), `WEBHOOK_MAX_SKEW_SECONDS` (300), `RATE_LIMIT_ORDER_GLOBAL_MAX` (20), `RATE_LIMIT_WINDOW_MINUTES` (15). Each has a one-line comment | NFR-4, NFR-2, FR-8, DR-01, DR-02, DR-06 | T-03 | P0 | 1 | Every variable in arch s9 appears in `.env.example` (script or test diffs the list against `config.ts` keys) | Done |
| T-05 | Config module | `config.ts`: load and validate env (zod); fail fast on missing secrets; `TRACKING_BASE_URL` must be https (localhost exempt in dev) and short enough for 160-char SMS; parse `TRUST_PROXY`; defaults per T-04 | NFR-4, DR-01, DR-12, DR-19 | T-01, T-04 | P0 | 3 | Unit: missing secret, http URL, bad `TRUST_PROXY`, over-long URL all throw; defaults applied | Done |

### Phase B: Domain types and interfaces

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-06 | Domain types and status ordering | `types.ts` (Order, StatusEvent, Consent, LedgerEntry), `status.ts` (enum CONFIRMED..DELIVERED, `isForward(from,to)`, carrier-state mapping per A2) | FR-4, FR-8, A2 | T-01 | P0 | 2 | Unit: forward/backward/same transitions; unknown carrier state mapped or ignored | Done |
| T-07 | Repository and provider interfaces | Async `OrderRepository` (`findById`, `updateStatus(id,from,to)` CAS), `ConsentRepository`, `NotificationLedger` (`claim`, `mark`), `ProcessedEventStore`, `SmsProvider` (+ `verifyAndParseInbound`), `CarrierFeed`, `RetryableSmsError`/`PermanentSmsError` | NFR-11, DR-07, DR-15 | T-06 | P0 | 3 | Compiles; contract-level doc comments; error classes distinguishable via `instanceof` | Done |
| T-08 | Contact normalisation utility | E.164 normalisation with libphonenumber-js and configurable default region, email lowercase/trim, HMAC-digest helper for fixed-length compare | FR-3, A3, NFR-3, DR-04 | T-06 | P0 | 3 | Unit: formats of same number normalise equal; invalid input returns null; emails case-insensitive; digests equal length | Done |
| T-09 | PII-safe logger | pino with wildcard redaction (`*.phone`, `*.email`, `*.contact`, `*.from`, `*.to`, `*.body`), `maskPhone()`, request-id support, no body logging | FR-15, NFR-6, DR-05 | T-01 | P0 | 2 | Unit: logging an object with phone/email shows redacted values; `maskPhone` keeps last 4 only | Done |
| T-10 | SMS message builder | `messages.ts`: GSM-7-safe text for Shipped / Out for Delivery / (Delivered) / STOP confirmation; link `TRACKING_BASE_URL?order=<id>`; assert length ≤ 160 | FR-9, FR-12, DR-19 | T-06, T-05 | P1 | 2 | Unit: max-length Order ID plus longest allowed base URL stays ≤ 160; only GSM-7 characters; no contact data in link | Done |

### Phase C: Repositories and mocks

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-11 | Order seed data and in-memory OrderRepository | `data/orders.seed.json` (various statuses, with/without ETA and coords, opted-in/out, phone-only and email contacts; format `ORD-` + 6-12 alnum), in-memory repo with compare-and-set `updateStatus` | D1, FR-4–7, DR-07, DR-12 | T-07 | P0 | 3 | Unit: CAS succeeds once, fails on stale `from`; concurrent `Promise.all` updates yield one winner | Done |
| T-12 | Atomic JSON file store helper | Serialised writes, temp file + atomic rename, load-on-start, corrupt-file handling, `DATA_DIR` aware | DR-16, NFR-6 | T-01 | P0 | 3 | Unit: concurrent writes serialise; crash simulation (temp file left behind) does not corrupt data | Done |
| T-13 | File-backed ConsentRepository | Opt-in/out keyed by normalised phone with timestamps; `setOptOut` returns whether state changed | FR-7, FR-10, FR-13, NFR-6, A1, DR-16 | T-07, T-12, T-08 | P0 | 3 | Unit: second `setOptOut` returns false; state survives re-instantiation; opt-out recorded for phone with no order | Done |
| T-14 | File-backed NotificationLedger | Atomic `claim(orderId,status)` (insert-if-absent), states CLAIMED/SENT/FAILED/SKIPPED, list stale CLAIMED | FR-11, DR-07, DR-08, DR-16 | T-07, T-12 | P0 | 3 | Unit: 50 concurrent claims yield exactly one winner; persisted across restart | Done |
| T-15 | File-backed ProcessedEventStore | `markProcessed(eventId)` returns false when seen; persisted | FR-11, DR-07, DR-06 | T-07, T-12 | P1 | 2 | Unit: duplicate and concurrent duplicates return false; persists | Done |
| T-16 | Mock SmsProvider and CarrierFeed | `MockSmsProvider` (in-memory test-only outbox, configurable failure modes retryable/permanent, `verifyAndParseInbound` via HMAC), `MockCarrierFeed` (verify + parse to `StatusEvent`) | D1, NFR-7, NFR-11, DR-15 | T-07 | P0 | 3 | Unit: failure injection works; outbox never logged; parse rejects malformed payloads | Done |
| T-17 | Composition root / provider factory | Wire repositories and providers by config (`SMS_PROVIDER`), dependency injection so tests can substitute mocks | NFR-11, DR-15 | T-05, T-11, T-13, T-14, T-15, T-16 | P1 | 2 | Unit: unknown `SMS_PROVIDER` fails at startup; test container can override any dependency | Done |

### Phase D: Services

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-18 | VerificationService | Normalise contact, compare HMAC digests via `timingSafeEqual` for both phone and email against real or dummy record; uniform failure result | FR-2, FR-3, FR-14, NFR-3, DR-04 | T-08, T-11 | P0 | 3 | Unit: phone/email match, mismatch, unknown order, malformed contact all return the same failure shape; dummy path executed for unknown order | Done |
| T-19 | TrackingService | Build timeline view model (statuses, timestamps of completed steps, ETA or null, coords or null); no contact echoed | FR-4, FR-5, FR-6, NFR-5, DR-18 | T-18, T-06 | P0 | 3 | Unit: each of 4 statuses; missing ETA/coords; response has no phone/email/name/address fields | Done |
| T-20 | SmsDispatcher | Async queue with bounded concurrency; consent re-check before each attempt (SKIPPED if opted out); retry max 3 with jittered backoff for retryable errors only; ledger SENT/FAILED; `flush()` for tests; errors caught and logged masked | NFR-7, FR-10, DR-09, DR-17 | T-13, T-14, T-16, T-09 | P0 | 4 | Unit (fake timers): retry count and backoff; permanent error not retried; opt-out between attempts yields SKIPPED; failure never throws to caller | Done |
| T-21 | NotificationService | `onStatusChanged`: effective-opt-in (`order.smsOptIn && !optedOut`), status in {SHIPPED, OUT_FOR_DELIVERY} (+ DELIVERED when `NOTIFY_ON_DELIVERED`), enqueue (atomic ledger claim lives in SmsDispatcher T-20, not here) | FR-7–11, DR-07, DR-08 | T-20, T-10, T-11, T-13, T-14, T-05 | P0 | 4 | Unit: opted-out/not opted-in send nothing; claim loser sends nothing; Delivered gated by flag; one SMS per transition | Done |
| T-22 | OptOutService | Parse inbound: trim, strip trailing punctuation, upper-case, whole-body keyword match (STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT); `setOptOut`; one confirmation only if state changed; invalid `from` ignored | FR-12, FR-13, DR-10 | T-13, T-20, T-10, T-08 | P0 | 3 | Unit: keyword variants, "please stop" ignored, repeated STOP sends one confirmation, unparseable `from` no-op | Done |
| T-23 | Startup reconcile of stale CLAIMED entries | On boot list/log `CLAIMED` ledger entries (masked, by orderId and status), never auto-resend | FR-11, DR-08 | T-14, T-09 | P2 | 1 | Unit: stale entry logged once, not re-queued | Done |

### Phase E: API and middleware

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-24 | Express app skeleton and security middleware | `app.ts`: helmet with the specified CSP, Referrer-Policy, HSTS, `X-Powered-By` off, no CORS, `Cache-Control: no-store` on API, `application/json` only, JSON limit 2 kb (raw body 8 kb for webhooks), request-id, central error handler (generic 500), `trust proxy` from config | NFR-1, NFR-5, DR-01, DR-13, DR-20, FR-15 | T-05, T-09 | P0 | 4 | supertest: header assertions, oversized body rejected, wrong content-type rejected, 500 body has no stack | Done |
| T-25 | Request schemas (zod strict) | Track schema (orderId format, contact length/format, no extra fields), carrier event schema (eventId, status enum, lat -90..90, lon -180..180, ISO dates), inbound SMS schema | NFR-1, FR-14, DR-20 | T-06, T-24 | P0 | 3 | Unit: unknown fields rejected; boundary lat/lon; invalid shapes map to the same generic error as a wrong contact | Done |
| T-26 | RateLimiter middleware | Failed-attempt counters per IP (5/15 min), per (orderId, IP) (5/15 min), global per orderId (20/15 min); keyed on supplied ID regardless of existence; runs before lookup; successful verification does not count; 429 generic body + `Retry-After`; uses `req.ip` only, never `X-Forwarded-For` directly; configurable via env | NFR-2 (per arch v2), DR-01, DR-02, DR-03 | T-24, T-05 | P0 | 4 | Unit/integration with fake clock: limits and window reset; real and non-existent orders produce identical 429; spoofed `X-Forwarded-For` ignored when `TRUST_PROXY=false`; attacker from another IP cannot lock out owner below global cap | Done |
| T-27 | WebhookAuth middleware | HMAC-SHA256 over `timestamp.rawBody`, `timingSafeEqual` on equal-length buffers, skew window from `WEBHOOK_MAX_SKEW_SECONDS`, separate secrets (`CARRIER_WEBHOOK_SECRET`, `SMS_WEBHOOK_SECRET`), raw body capture, delegates to adapter for provider-specific verification | NFR-4, NFR-5, DR-06 | T-24, T-05, T-16 | P0 | 3 | Unit: valid, bad signature, wrong length, stale/future timestamp, tampered body all handled (401 for failures) | Done |
| T-28 | `POST /api/track` route | Validate, rate limit, verify, build view model; uniform 404 for invalid format/unknown order/wrong contact | FR-1–6, FR-14, NFR-1–3, NFR-5 | T-19, T-25, T-26 | P0 | 3 | supertest: 200 shape; 404 body and headers byte-identical across three failure causes; no PII in body | Done |
| T-29 | `POST /api/carrier/events` route | Verify HMAC, validate, `markProcessed(eventId)`, CAS `updateStatus` (ignore not-forward), update ETA/coords, call NotificationService, return 202 always | FR-8, FR-11, FR-5, FR-6, DR-07, DR-17 | T-21, T-25, T-27, T-15, T-11 | P0 | 4 | supertest: unauthorised 401; duplicate eventId no second SMS; out-of-order ignored; 202 even if SMS later fails | Done |
| T-30 | `POST /api/sms/inbound` route | Verify inbound via provider adapter, call OptOutService, always 200 with empty ack (including non-STOP and bad `from`) | FR-12, FR-13, DR-10, DR-15 | T-22, T-25, T-27 | P0 | 3 | supertest: STOP opts out, one confirmation; bad signature rejected; non-STOP acked with no SMS | Done |
| T-31 | Server entrypoint and static hosting | `server.ts` (load config, composition root, startup reconcile), serve `public/` at `/track` (GET), serve self-hosted Leaflet from `/vendor` | FR-1, DR-13 | T-17, T-24, T-23 | P1 | 2 | `GET /track` returns 200 without auth; `/vendor/leaflet.js` served; server refuses to start with invalid config | Done |

### Phase F: UI

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-32 | Tracking page markup and styles | `track.html`/`track.css`: labelled Order ID and contact inputs (`autocomplete`, `inputmode`), error region `role="alert"`, results container `aria-live="polite"`, responsive layout, contrast ≥ 4.5:1, no inline scripts/styles (CSP) | FR-1, FR-2, NFR-9, NFR-8, DR-14 | T-31 | P1 | 3 | Manual keyboard walk-through; no CSP violations in console; usable at 360 px width | Done |
| T-33 | Tracking page logic (`track.js`) | Submit via fetch, render timeline `<ol>` with `aria-current="step"` and text status, timestamps of completed steps, ETA or "Not available yet", generic error message, focus to result heading; read `?order=` to pre-fill only (no auto-submit) then `history.replaceState` to strip query | FR-4, FR-5, FR-9, FR-14, NFR-9, DR-12, DR-14 | T-32, T-28 | P1 | 4 | Jest (jsdom) or supertest + DOM test: each status highlights correctly; 404 and 429 show the same generic message; query stripped after load | Done |
| T-34 | Map rendering | Leaflet map initialised only after successful verification and only when coordinates exist; text alternative (last location/time); privacy note about tile provider; tile URL from config; skip-able for keyboard users | FR-6, NFR-9, DR-13, DR-14 | T-33 | P1 | 3 | DOM test: map container absent when coords null, present when coords supplied; no JS error without coords | Done |

### Phase G: Hardening and integration tests

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-35 | Integration tests: tracking | Success (phone and email variants), 404 uniformity, 429 with fake clock, validation errors, missing-field edge cases | FR-3, FR-14, NFR-1–3, NFR-10 | T-28 | P0 | 3 | All pass; asserts identical status/body/headers for failure causes | Done |
| T-36 | Integration tests: carrier events to SMS | Auth and replay window, duplicate event, concurrent `Promise.all` duplicates yield one SMS, out-of-order events, non-opted-in and opted-out send none, Delivered flag on/off | FR-7–11, DR-07, NFR-10 | T-29 | P0 | 4 | Exactly one outbox message per transition; SMS content ≤ 160 and link has Order ID only | Done |
| T-37 | Integration tests: STOP flow | STOP variants, single confirmation, repeated STOP, STOP during send yields SKIPPED, opt-out applies to all orders for the phone, subsequent milestones send no SMS | FR-12, FR-13, DR-09, DR-10 | T-30, T-36 | P0 | 3 | All pass; ledger shows SKIPPED where applicable | Done |
| T-38 | Integration tests: provider failure and retry | Retryable error succeeds on retry, 3 failures set FAILED, permanent error not retried, tracking and status updates unaffected | NFR-7, DR-17 | T-36 | P1 | 2 | Fake timers; carrier request still 202; tracking still 200 | Done |
| T-39 | Log PII test | Capture pino output across track, carrier and STOP flows; assert no phone digits, emails, names or addresses; error responses expose no private data | FR-15, NFR-6, DR-05 | T-35, T-36, T-37 | P0 | 2 | Test fails if any seeded phone/email appears in captured logs | Done |
| T-40 | Restart simulation test | Re-instantiate app over same `DATA_DIR`: opt-outs, ledger and processed events survive; no resend after restart | DR-16, FR-11, FR-13 | T-36, T-37 | P1 | 2 | Opted-out number stays blocked; replayed event after restart sends nothing | Done |
| T-41 | Accessibility checks | Automated axe test on `/track` (form, result with and without map, error state); manual keyboard and screen-reader checklist saved in docs | NFR-9, DR-14 | T-34 | P1 | 3 | Zero axe violations; checklist items ticked | Done |
| T-42 | Performance check | Script or test measuring `/api/track` p95 over e.g. 500 requests on the mock store | NFR-8 | T-35 | P2 | 2 | p95 < 500 ms recorded in docs | Done |
| T-43 | Coverage gate verification | Run full suite with coverage; fill gaps until ≥ 80% lines; confirm CI-style `npm test` fails below threshold | NFR-10 | T-35, T-36, T-37, T-38, T-39, T-40, T-41, T-42 | P0 | 3 | Coverage report ≥ 80% lines; happy path, Not Found and missing-field cases present | Done |
| T-44 | README and operations notes | How to run and test, env var reference (mirrors `.env.example`), mock webhook signing example, known limitations (R1–R7, at-most-once, in-memory limiter, OSM tile caveat, production Order ID entropy), manual reconcile of stale CLAIMED entries | NFR-4, NFR-11, R1–R7, DR-08, DR-12 | T-43 | P1 | 3 | A fresh clone can run the demo following the README only | Done |

### Phase H: Docs

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-44 | README and operations notes | How to run and test, env var reference (mirrors `.env.example`), mock webhook signing example, known limitations (R1–R7, at-most-once, in-memory limiter, OSM tile caveat, production Order ID entropy), manual reconcile of stale CLAIMED entries | NFR-4, NFR-11, R1–R7, DR-08, DR-12 | T-43 | P1 | 3 | A fresh clone can run the demo following the README only | Done |

### Phase I: Sign-off and deferred items

| ID | Title | Description | Links | Depends on | Pri | Est | Test / acceptance notes | Status |
|---|---|---|---|---|---|---|---|---|
| T-45 | Amend NFR-2 in requirements.md | User signed off; reword NFR-2 to: failed attempts only, 5 per 15 min per IP and per (Order ID, IP), global per-Order-ID cap 20 per 15 min, generic 429 with `Retry-After`; update traceability | NFR-2, DR-02, Q4 | User sign-off | P1 | 1 | requirements.md and architecture.md wording agree | Done (amended by user approval) |
| T-46 | Re-opt-in after STOP (START keyword) | Design and implement a START/new-consent path | FR-12, FR-13, DR-11, Q3 | Product/legal decision | P2 | - (not estimated) | Out of scope for this version; opted-out numbers stay blocked | Deferred (confirmed) |
| T-47 | Throttle failed webhook auth per IP | Rate-limit repeated 401s on webhook routes | DR-22 | User confirmation of deferral | P2 | - (not estimated) | Deferred; revisit for production | Deferred (confirmed) |

Total: 47 tasks (44 planned for delivery, 3 blocked/deferred). Planned effort for T-01 to T-44 is about 119 h.

## 2. Blocked tasks

| Task | Blocker | Needed to unblock | Impact |
|---|---|---|---|
| T-45 | User sign-off to amend NFR-2 in requirements.md (architecture v2 rate limits deviate from "5 per Order ID") | Explicit user approval of the wording in design-review s5 | None on delivery; T-26 is built to architecture v2 meanwhile. If rejected, T-26 must be reworked to the original NFR-2 (accepting the lockout risk of DR-02) |
| T-46 | Product/legal decision on re-opt-in (DR-11, Q3) | Decision on START keyword or new-consent flow | None; fails safe (opted-out stays blocked) |
| T-47 | Confirmation that DR-22 stays deferred | User confirmation, or a decision to bring it into scope | None for demo |

No delivery task other than these is blocked; all others are only waiting on listed dependencies. Two soft assumptions flow into delivery tasks and should be confirmed at sign-off: Q1 (Delivered SMS default off, implemented as `NOTIFY_ON_DELIVERED`) and Q2 (one confirmation SMS on STOP).

## 3. Critical path

The longest dependency chain (about 36 h):

T-01 → T-06 → T-07 → T-12 → T-14 → T-20 → T-21 → T-29 → T-36 → T-37 → T-39 → T-43 → T-44

Notes
- T-37 also needs T-30 (T-22 → T-30), which runs in parallel with T-21/T-29 and has slack.
- T-05, T-24, T-27 are near-critical (T-27 feeds T-29); delays there slip the path.
- The UI chain T-31 → T-32 → T-33 → T-34 → T-41 runs in parallel and joins at T-43.
- T-03, T-04 (`.env.example`) feed T-05 and are short; keep them early.

## 4. Dependency graph

```mermaid
flowchart TD
  T01 --> T02
  T01 --> T03 --> T04
  T01 --> T05
  T04 --> T05
  T01 --> T06
  T06 --> T07
  T06 --> T08
  T01 --> T09
  T06 --> T10
  T05 --> T10
  T07 --> T11
  T01 --> T12
  T07 --> T13
  T12 --> T13
  T08 --> T13
  T07 --> T14
  T12 --> T14
  T07 --> T15
  T12 --> T15
  T07 --> T16
  T05 --> T17
  T11 --> T17
  T13 --> T17
  T14 --> T17
  T15 --> T17
  T16 --> T17
  T08 --> T18
  T11 --> T18
  T18 --> T19
  T06 --> T19
  T13 --> T20
  T14 --> T20
  T16 --> T20
  T09 --> T20
  T20 --> T21
  T10 --> T21
  T11 --> T21
  T13 --> T21
  T14 --> T21
  T05 --> T21
  T13 --> T22
  T20 --> T22
  T10 --> T22
  T08 --> T22
  T14 --> T23
  T09 --> T23
  T05 --> T24
  T09 --> T24
  T06 --> T25
  T24 --> T25
  T24 --> T26
  T05 --> T26
  T24 --> T27
  T05 --> T27
  T16 --> T27
  T19 --> T28
  T25 --> T28
  T26 --> T28
  T21 --> T29
  T25 --> T29
  T27 --> T29
  T15 --> T29
  T11 --> T29
  T22 --> T30
  T25 --> T30
  T27 --> T30
  T17 --> T31
  T24 --> T31
  T23 --> T31
  T31 --> T32 --> T33 --> T34
  T28 --> T33
  T28 --> T35
  T29 --> T36
  T30 --> T37
  T36 --> T37
  T36 --> T38
  T35 --> T39
  T36 --> T39
  T37 --> T39
  T36 --> T40
  T37 --> T40
  T34 --> T41
  T35 --> T42
  T35 --> T43
  T36 --> T43
  T37 --> T43
  T38 --> T43
  T39 --> T43
  T40 --> T43
  T41 --> T43
  T42 --> T43
  T43 --> T44
  SIGNOFF([User sign-off]) -.-> T45
  LEGAL([Product/legal]) -.-> T46
  CONFIRM([Deferral confirmation]) -.-> T47
  classDef crit fill:#f9c,stroke:#c06,stroke-width:2px;
  classDef blocked fill:#ddd,stroke:#888,stroke-dasharray: 4 3;
  class T01,T06,T07,T12,T14,T20,T21,T29,T36,T37,T39,T43,T44 crit;
  class T45,T46,T47 blocked;
```

## 5. Requirement-to-task coverage

| Requirement | Tasks |
|---|---|
| FR-1 | T-28, T-31, T-32 |
| FR-2 | T-18, T-25, T-28, T-32 |
| FR-3 | T-08, T-18, T-28, T-35 |
| FR-4 | T-06, T-19, T-28, T-33 |
| FR-5 | T-19, T-29, T-33 |
| FR-6 | T-19, T-29, T-34 |
| FR-7 | T-11, T-13, T-21, T-36 |
| FR-8 | T-04, T-06, T-21, T-29, T-36 |
| FR-9 | T-10, T-33, T-36 |
| FR-10 | T-13, T-20, T-21, T-36 |
| FR-11 | T-14, T-15, T-21, T-23, T-29, T-36, T-40 |
| FR-12 | T-10, T-22, T-30, T-37 |
| FR-13 | T-13, T-22, T-30, T-37, T-40 |
| FR-14 | T-18, T-25, T-28, T-33, T-35 |
| FR-15 | T-09, T-24, T-39 |
| NFR-1 | T-24, T-25, T-35 |
| NFR-2 | T-04, T-26, T-35, T-45 (wording amendment, blocked) |
| NFR-3 | T-08, T-18, T-35 |
| NFR-4 | T-03, T-04, T-05, T-27, T-44 |
| NFR-5 | T-19, T-24, T-27, T-28 |
| NFR-6 | T-09, T-13, T-39 |
| NFR-7 | T-16, T-20, T-38 |
| NFR-8 | T-32, T-42 |
| NFR-9 | T-32, T-33, T-34, T-41 |
| NFR-10 | T-02, T-35 to T-43 |
| NFR-11 | T-01, T-07, T-16, T-17, T-44 |

Design-review items without a requirement ID: DR-01 (T-04, T-05, T-24, T-26), DR-02/03 (T-26), DR-04 (T-08, T-18), DR-05 (T-09, T-39), DR-06 (T-27), DR-07/08 (T-11, T-14, T-15, T-21, T-23), DR-09 (T-20, T-37), DR-10 (T-22), DR-11 (T-46, deferred), DR-12 (T-05, T-33, T-44), DR-13 (T-24, T-34), DR-14 (T-32–T-34, T-41), DR-15 (T-07, T-16, T-17), DR-16 (T-12–T-15, T-40), DR-17 (T-20, T-38), DR-18 (T-02, T-19, T-35–T-43), DR-19 (T-10), DR-20 (T-24, T-25), DR-22 (T-47, deferred), DR-23 (T-07, T-13–T-15). DR-21 was rejected and has no task.

## 6. Open items

1. **NFR-2 deviation (needs user sign-off).** Architecture v2 limits rate by failed attempts only: per-IP 5/15 min, per-(orderId, IP) 5/15 min and a global per-orderId cap of 20/15 min. NFR-2 in requirements.md says "5 per 15 min per IP and per Order ID". Tasks are planned per architecture v2 (T-26). T-45 amends requirements.md after approval; requirements.md has not been edited.
2. DR-11 (re-opt-in after STOP) and DR-22 (webhook 401 throttling) deferrals need confirmation (T-46, T-47).
3. Q1 (Delivered SMS default off) and Q2 (one STOP confirmation SMS) are assumed acceptable; both affect T-10, T-21 and T-22.
4. `.env.example` already existed (created in the framework commit); T-03 extended it with documented baseline placeholders and T-04 adds the v2 variables. (Earlier text wrongly said the file did not exist.)
5. Plan approval and commit (`docs(ORD-3): add impl-plan.md`) are pending; this step does not commit.

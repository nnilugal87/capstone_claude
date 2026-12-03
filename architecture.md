# Architecture — ORD-3: Guest Order Tracking Portal & SMS Updates

Input: [requirements.md](requirements.md) · Review: [design-review.md](design-review.md) · Status: Draft v2 (design review applied, pending sign-off)

## 1. Context & Goals
A guest shopper tracks an order without an account (Order ID + phone/email) and receives opt-in SMS updates at Shipped / Out for Delivery, with STOP honoured. This is a self-contained demo: order store, carrier feed and SMS provider are mocks behind interfaces so real systems can replace them (NFR-11).

Architectural drivers: security without enumeration leaks (FR-14, NFR-2/3), privacy (NFR-6), idempotent at-most-once notifications (FR-11), failure isolation of SMS (NFR-7), consent durability, testability (NFR-10).

## 2. Component Diagram
```mermaid
flowchart LR
  Guest[Guest browser] -->|GET /track| Web[Static Tracking Page]
  Web -->|POST /api/track| API[Express API]
  Carrier[Mock Carrier Feed] -->|POST /api/carrier/events| API
  SMSP[SMS Provider / mock] -->|POST /api/sms/inbound| API
  API --> MW[Middleware: helmet+CSP, body limits, validation, rate limit, webhook HMAC, request-id, PII-safe logger]
  MW --> TS[TrackingService]
  MW --> NS[NotificationService]
  MW --> OS[OptOutService]
  TS --> VS[VerificationService]
  VS --> ORepo[(OrderRepository)]
  TS --> ORepo
  NS --> ORepo
  NS --> CRepo[(ConsentRepository)]
  NS --> Ledger[(NotificationLedger + ProcessedEventStore)]
  NS --> Disp[SmsDispatcher async, retry]
  Disp --> SP[SmsProvider interface]
  OS --> CRepo
  OS --> Disp
  SP --> MockSms[MockSmsProvider]
  SP -.future.-> Twilio[Real provider adapter]
```

## 3. Components & Responsibilities
| Component | Responsibility | Interface | Covers |
|---|---|---|---|
| Tracking Page (`public/`) | Form, timeline (`<ol>`, `aria-current`), ETA, self-hosted Leaflet map (only if coords, after verification), generic error display, a11y | Fetches `/api/track` | FR-1–6, NFR-9 |
| Express API (`src/api`) | Routing, schema validation (zod strict), body limits, error mapping, security headers | REST | NFR-1, NFR-5 |
| RateLimiter | Failed-attempt limits per IP, per (orderId, IP), global per orderId; keyed on supplied ID regardless of existence; 429 + `Retry-After` | middleware | NFR-2 |
| WebhookAuth | HMAC-SHA256 over `timestamp.rawBody`, `timingSafeEqual`, 5-min skew; provider-specific verify delegated to adapters | middleware | NFR-4, NFR-5 |
| VerificationService | Normalise contact (E.164 via libphonenumber-js / lowercase email), compare HMAC digests with `timingSafeEqual` for both contact types against real or dummy record, uniform failure | `verify(orderId, contact)` | FR-2/3/14, NFR-3 |
| TrackingService | Build timeline view model from order + carrier data; does not echo contact | `getTracking(orderId, contact)` | FR-4–6, NFR-5 |
| NotificationService | On status transition: consent check, atomic claim, enqueue SMS, build ≤160-char GSM-7-safe text | `onStatusChanged(event)` | FR-7–11, NFR-7 |
| SmsDispatcher | Async send after 202; consent re-check before each attempt; retry max 3 with jittered backoff for retryable errors only; sets ledger SENT/FAILED/SKIPPED; bounded concurrency; `flush()` for tests | `enqueue(job)` | NFR-7 |
| OptOutService | Parse inbound reply, set opt-out by phone, send one confirmation only if state changed | `handleInbound(msg)` | FR-12/13 |
| OrderRepository | Read/update orders (seed data); `updateStatus` is compare-and-set | async `findById`, `updateStatus(id, from, to)` | D1 |
| ConsentRepository | Opt-in/out per normalised phone with timestamps; file-persisted | async `getConsent`, `setOptOut` (returns changed?) | FR-7/10/13, NFR-6 |
| NotificationLedger | Atomic `claim(orderId,status)` (insert-if-absent), states CLAIMED/SENT/FAILED/SKIPPED; file-persisted | async `claim`, `mark` | FR-11 |
| ProcessedEventStore | `markProcessed(eventId)` returns false if seen; file-persisted | async | FR-11 |
| CarrierFeed | Inbound adapter: verify + parse into `StatusEvent {eventId, orderId, status, eta?, lat?, lon?}`; mock implementation | interface | FR-5/6, NFR-11 |
| SmsProvider | `send(to, body)` -> `{providerMessageId}`, throws `RetryableSmsError`/`PermanentSmsError`; `verifyAndParseInbound(req)`; mock records messages (test-only) | interface | NFR-11 |
| Logger | pino, wildcard redaction, no body logging, `maskPhone()`; request IDs | pino + redaction | FR-15, NFR-6 |
| Config | Env-var loading and validation (https base URL, TRUST_PROXY, secrets) | `config.ts` | NFR-4 |

## 4. Technology Choices
| Concern | Choice | Alternatives | Rationale |
|---|---|---|---|
| Runtime/lang | Node.js 20 + TypeScript (strict) | Python, Java | Decision D2; shared types front/back |
| Web framework | Express 4 | Fastify | Ubiquitous, simple for demo |
| Validation | zod | joi | Typed schemas, strict mode rejects unknown fields |
| Security headers / limits | helmet, express-rate-limit (custom key generator, failed-only counting) or small custom limiter | custom | Proven, minimal code |
| Webhook auth | Node `crypto` HMAC-SHA256 + `timingSafeEqual` | static secret | Replay window, body integrity |
| Phone parsing | libphonenumber-js | regex | Correct E.164 normalisation (A3) |
| Logging | pino with redact | winston | Built-in redaction |
| Front end | Static HTML + vanilla TS/JS, self-hosted Leaflet, OSM tiles (configurable provider) | React, CDN Leaflet | Small surface, no CDN supply-chain risk |
| Tests | Jest + ts-jest + supertest (+ axe for a11y) | Vitest | Decision D2; HTTP-level integration |
| Storage | In-memory orders (JSON seed); consent, ledger, processed events in atomically written JSON file | SQLite | Demo scope; async repository interfaces allow swap |

## 5. Data Model
```mermaid
erDiagram
  ORDER ||--o{ STATUS_EVENT : has
  ORDER { string id PK  string phoneE164  string emailLower  string status  date eta  float lat  float lon  bool smsOptIn  datetime optInAt }
  STATUS_EVENT { string orderId FK  string status  datetime at  string eventId }
  CONSENT { string phoneE164 PK  bool optedOut  datetime optedOutAt }
  NOTIFICATION_LEDGER { string orderId  string status  string state  datetime updatedAt }
  PROCESSED_EVENT { string eventId PK  datetime at }
```
- Order status enum: `CONFIRMED | SHIPPED | OUT_FOR_DELIVERY | DELIVERED`. Carrier states outside the enum map to the nearest step or are ignored (A2).
- Order ID format: `ORD-` + 6–12 alphanumerics (validated before lookup). Production IDs must be CSPRNG-generated with ≥ 60 bits entropy; the contact check is the real secret.
- Ledger unique key `(orderId, status)`; states CLAIMED → SENT | FAILED | SKIPPED.
- Opt-out is keyed by phone, not order (A1, FR-13). Effective-opted-in = `order.smsOptIn && !consent.optedOut`. Re-opt-in after STOP is not supported (blocked) in this version.

## 6. Key Flows
### 6.1 Track order (AC1, AC3)
```mermaid
sequenceDiagram
  Guest->>API: POST /api/track {orderId, contact}
  API->>API: validate schema, rate limit (IP, orderId+IP, orderId) before any lookup
  API->>VerificationService: verify
  VerificationService->>OrderRepository: findById
  alt match
    VerificationService-->>TrackingService: order
    TrackingService-->>API: timeline, eta, coords?
    API-->>Guest: 200 view model
  else no order / mismatch / invalid
    API-->>Guest: 404 generic "We couldn't find an order matching those details"
  end
```
Digest comparison for both contact types runs against the real or a dummy record so work, status and body are uniform (NFR-3). A strict response-time floor is not added; timing remains best-effort (R2). Only failed attempts count against limits; exceeding returns the same generic 429 with `Retry-After`, regardless of whether the order exists.

### 6.2 Status change → SMS (AC2)
```mermaid
sequenceDiagram
  Carrier->>API: POST /api/carrier/events {eventId, orderId, status, eta, lat, lon} + HMAC headers
  API->>API: verify HMAC + timestamp, validate
  API->>ProcessedEventStore: markProcessed(eventId) (false = duplicate, stop)
  API->>OrderRepository: updateStatus(id, from, to) compare-and-set (ignore if not forward)
  API->>NotificationService: onStatusChanged
  NotificationService->>ConsentRepository: opted in? opted out?
  NotificationService->>NotificationLedger: claim(orderId,status) atomic
  alt eligible, status in {SHIPPED, OUT_FOR_DELIVERY}, claim won
    NotificationService->>SmsDispatcher: enqueue
  end
  API-->>Carrier: 202 (always, even if SMS later fails)
  SmsDispatcher->>ConsentRepository: re-check opt-out before each attempt (else ledger SKIPPED)
  SmsDispatcher->>SmsProvider: send (retry x3 jittered backoff, retryable errors only)
  SmsDispatcher->>NotificationLedger: mark SENT or FAILED
```
Delivery semantics are **at-most-once**: the claim is persisted before sending; a crash leaves a `CLAIMED` entry that is never auto-resent, is logged on startup and listed for manual reconcile. Duplicate/concurrent events lose the claim and send nothing.

### 6.3 STOP reply (AC3)
```mermaid
sequenceDiagram
  SMSProvider->>API: POST /api/sms/inbound {from, body} + signature headers
  API->>SmsProvider: verifyAndParseInbound (HMAC, timestamp)
  API->>OptOutService: handleInbound
  OptOutService->>OptOutService: trim, strip trailing punctuation, upper; whole body in STOP keywords?
  OptOutService->>ConsentRepository: setOptOut(phone) -> changed?
  alt changed
    OptOutService->>SmsDispatcher: one confirmation message
  end
  API-->>SMSProvider: 200 (empty TwiML-style ack)
```
Non-STOP replies, repeated STOPs and unparseable `from` values are acknowledged (200) and ignored without further SMS. Opt-out is recorded even when no order matches the number. The confirmation does not itself pass through opt-out checks that would block it.

## 7. Security & Privacy Design
- **Uniform errors**: one error body/status/headers for invalid format, unknown order, wrong contact (FR-14). Rate-limit responses are also generic (429).
- **Brute-force defence**: failed-attempt limits per IP (5/15 min), per (orderId, IP) (5/15 min) and a global per-orderId backstop (20/15 min), so a third party cannot lock out the real owner with a few guesses. Counters keyed on the supplied ID regardless of existence, in memory (Redis in prod). Source IP is `req.ip` with an explicit `TRUST_PROXY` setting (default false); `X-Forwarded-For` is never read directly.
- **Input validation**: zod strict schemas, max lengths, `application/json` only, JSON body limit 2 kb (webhooks raw body ≤ 8 kb), lat/lon/ISO date/status enum ranges, no CORS, `X-Powered-By` off (NFR-1).
- **Output minimisation**: response contains status, timestamps, ETA, coordinates; no name, address, email or phone, masked or otherwise (NFR-5).
- **URLs**: SMS link is `TRACKING_BASE_URL?order=<id>` (https enforced at startup); contact never in URLs (FR-9). Page pre-fills only, never auto-submits, strips the query via `history.replaceState`.
- **Logging**: never log request bodies; pino wildcard redaction (`*.phone`, `*.email`, `*.contact`, `*.from`, `*.to`, `*.body`); `maskPhone()` for explicit fields; errors logged by code + request ID; test asserts no phone/email in captured logs (FR-15, NFR-6).
- **Secrets**: env only, validated at startup, `.env.example` documented (NFR-4).
- **Headers**: helmet with CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`; `Referrer-Policy: strict-origin-when-cross-origin`; HSTS; `Cache-Control: no-store` on API. Leaflet is self-hosted (`/vendor`). Tile requests expose the viewer IP and approximate package location to the tile provider; the map loads only after verification with coordinates, the tile URL is configurable (commercial provider for production, OSM public tiles are demo-only), and a short privacy note is shown.
- **Webhooks**: HMAC-SHA256 over `timestamp.rawBody`, equal-length `timingSafeEqual`, 5-minute skew window, `eventId` dedupe (carrier and inbound SMS).

## 8. Error Handling & Reliability
- SMS failures: dispatcher retries up to 3 with jittered exponential backoff (~200/400/800 ms) for `RetryableSmsError` only; `PermanentSmsError` is not retried; failures logged masked; tracking and status updates unaffected (NFR-7). Sending is asynchronous so carrier requests are never held by retries.
- Idempotency: atomic ledger claim `(orderId, status)`, compare-and-set status update, atomic `eventId` dedupe (FR-11). Semantics are at-most-once (see 6.2).
- Opt-out race: consent re-read before every send attempt; residual provider hand-off window documented.
- Durability: consent, ledger and processed events persist to a JSON file (temp file + atomic rename, serialised writes) so restarts do not lose opt-outs or re-send SMS.
- Stale/out-of-order events (status not ahead of current) are ignored.
- Missing coordinates/ETA are valid states; UI renders "Not available yet" and hides the map (FR-5/6).
- Central error middleware maps unexpected errors to a generic 500 with no stack or data.

## 9. Configuration
`PORT, DEFAULT_REGION, TRUST_PROXY, SMS_PROVIDER, SMS_API_KEY, SMS_FROM_NUMBER, SMS_WEBHOOK_SECRET, CARRIER_WEBHOOK_SECRET, WEBHOOK_MAX_SKEW_SECONDS (default 300), TRACKING_BASE_URL (https), MAP_TILE_URL, DATA_DIR, RATE_LIMIT_MAX, RATE_LIMIT_ORDER_GLOBAL_MAX, RATE_LIMIT_WINDOW_MINUTES, NOTIFY_ON_DELIVERED (default false)` — see `.env.example` (new variables to be added in implementation).

## 10. Folder Structure
```
src/
  api/ (app.ts, routes/, middleware/ [rateLimit, webhookAuth, ...], schemas/)
  domain/ (types.ts, status.ts, messages.ts)
  services/ (verification, tracking, notification, optout, dispatcher)
  repositories/ (order, consent, ledger, processedEvents: interfaces + in-memory/file)
  providers/ (sms/: interface, errors, mock; carrier/: interface, mock)
  config.ts, logger.ts, server.ts
public/ (track.html, track.js, track.css)  (Leaflet served from /vendor via npm)
data/orders.seed.json
tests/ (unit/, integration/, a11y/)
```

## 11. Test Strategy (NFR-10)
- Unit: normalisation, verification (incl. dummy path), status ordering, STOP parsing, message builder (≤160, GSM-7), masking, HMAC verify, rate-limit keys.
- Integration (supertest, injected mock providers, fake clock): `/api/track` success/404 uniformity/429/validation; carrier events (auth, replay, duplicate, concurrent `Promise.all` duplicates yield one SMS, out-of-order); STOP flow (single confirmation, repeated STOP, STOP during send yields SKIPPED); provider failure/retry/permanent error; log capture contains no PII; restart simulation reloads consent/ledger.
- Accessibility: axe automated check on `/track` plus manual keyboard/screen-reader checklist.
- Jest coverage gate: ≥ 80% lines.

## 12. Traceability
| Requirement | Component(s) |
|---|---|
| FR-1, FR-2 | Tracking Page, API schemas |
| FR-3, FR-14 | VerificationService, error middleware |
| FR-4–6 | TrackingService, Tracking Page |
| FR-7, FR-10, FR-13 | ConsentRepository, NotificationService |
| FR-8, FR-9, FR-11 | NotificationService, NotificationLedger, ProcessedEventStore, SmsDispatcher |
| FR-12 | OptOutService, inbound route |
| FR-15, NFR-6 | Logger, TrackingService (no contact echo) |
| NFR-1–3, NFR-5 | Middleware stack, RateLimiter, WebhookAuth, VerificationService |
| NFR-4 | Config |
| NFR-7 | SmsDispatcher |
| NFR-8, NFR-9 | In-memory repo, Tracking Page |
| NFR-10, NFR-11 | Test strategy (section 11), provider/repository interfaces |

## 13. Risks & Open Questions
- R1: In-memory rate limiter resets on restart and does not scale horizontally (acceptable for demo; consent/ledger are persisted). File persistence is single-process only.
- R2: Uniform timing is best-effort in Node.
- R3: Order ID may be guessable in the demo seed; mitigated by contact check, rate limit and the production CSPRNG-ID constraint.
- R4: Mock webhook auth is HMAC with a shared secret, not provider-native signature validation (swap via adapter).
- R5: At-most-once delivery can lose an SMS on crash; accepted over duplicates.
- R6: Residual lockout risk: a distributed attacker can exhaust the global per-order cap.
- R7: OSM public tiles are demo-only and disclose viewer IP.
- Q1: Should Delivered trigger an SMS? Default off, configurable.
- Q2: Is one confirmation SMS on STOP acceptable (regulatory norm) — assumed yes.
- Q3 (deferred, DR-11): re-opt-in after STOP/START.
- Q4: NFR-2 wording in requirements.md to be amended (DR-02).

## 14. Revision history
| Version | Change | Findings |
|---|---|---|
| v1 | Initial draft | - |
| v2 | Rate limiting: failed-only, keyed per IP / (order, IP) / global order, `TRUST_PROXY` config, runs before lookup, uniform 429 | DR-01, 02, 03 |
| v2 | Verification: HMAC-digest fixed-length constant-time compare over both contact types; contact not echoed | DR-04, 18 |
| v2 | Logging: wildcard redaction, no body logging, `maskPhone`, PII log test | DR-05 |
| v2 | Webhooks: HMAC + timestamp window + eventId dedupe; provider verification in adapter | DR-06, 15 |
| v2 | SMS reliability: atomic ledger claim, compare-and-set status, processed-event store, at-most-once semantics, consent re-check before send, async dispatcher with jittered retry | DR-07, 08, 09, 17 |
| v2 | STOP: exact keyword rules, confirmation only on state change, unparseable `from` ignored | DR-10 |
| v2 | Order ID entropy constraint, https `TRACKING_BASE_URL`, query stripping, Referrer-Policy | DR-12 |
| v2 | CSP spelled out, Leaflet self-hosted, configurable tile URL, privacy note | DR-13 |
| v2 | Concrete accessibility design and axe check | DR-14 |
| v2 | Interfaces: `CarrierFeed`, typed SMS errors, async repositories | DR-15 |
| v2 | Consent, ledger, processed events file-persisted; split into separate repositories | DR-16, 23 |
| v2 | Added Test Strategy section, 160-char GSM-7 guarantee, request hardening | DR-18, 19, 20 |
| v2 | Not changed: DR-11 (deferred), DR-21 (rejected), DR-22 (deferred) | - |

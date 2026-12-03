# Architecture — ORD-3: Guest Order Tracking Portal & SMS Updates

Input: [requirements.md](requirements.md) · Status: Draft v1 (pending design review)

## 1. Context & Goals
A guest shopper tracks an order without an account (Order ID + phone/email) and receives opt-in SMS updates at Shipped / Out for Delivery, with STOP honoured. This is a self-contained demo: order store, carrier feed and SMS provider are mocks behind interfaces so real systems can replace them (NFR-11).

Architectural drivers: security without enumeration leaks (FR-14, NFR-2/3), privacy (NFR-6), idempotent notifications (FR-11), failure isolation of SMS (NFR-7), testability (NFR-10).

## 2. Component Diagram
```mermaid
flowchart LR
  Guest[Guest browser] -->|GET /track| Web[Static Tracking Page]
  Web -->|POST /api/track| API[Express API]
  Carrier[Mock Carrier Feed] -->|POST /api/carrier/events| API
  SMSP[SMS Provider / mock] -->|POST /api/sms/inbound| API
  API --> MW[Middleware: helmet, validation, rate limit, request-id, PII-safe logger]
  MW --> TS[TrackingService]
  MW --> NS[NotificationService]
  MW --> OS[OptOutService]
  TS --> VS[VerificationService]
  VS --> ORepo[(OrderRepository)]
  TS --> ORepo
  NS --> ORepo
  NS --> CRepo[(ConsentRepository)]
  NS --> SP[SmsProvider interface]
  OS --> CRepo
  SP --> MockSms[MockSmsProvider]
  SP -.future.-> Twilio[Real provider adapter]
```

## 3. Components & Responsibilities
| Component | Responsibility | Interface | Covers |
|---|---|---|---|
| Tracking Page (`public/`) | Form, timeline, ETA, Leaflet map (only if coords), generic error display, a11y | Fetches `/api/track` | FR-1–6, NFR-9 |
| Express API (`src/api`) | Routing, schema validation (zod), error mapping, security headers | REST | NFR-1, NFR-5 |
| RateLimiter | Per-IP and per-OrderId attempt limits → 429 | middleware | NFR-2 |
| VerificationService | Normalise contact (phone E.164 via libphonenumber-js / lowercase email), constant-time compare, uniform failure | `verify(orderId, contact)` | FR-2/3/14, NFR-3 |
| TrackingService | Build timeline view model from order + carrier data; mask contact | `getTracking(orderId, contact)` | FR-4–6, NFR-5 |
| NotificationService | On status transition: check opt-in/out, dedupe, build ≤160-char SMS, send with retry | `onStatusChanged(event)` | FR-7–11, NFR-7 |
| OptOutService | Parse inbound reply keywords, set opt-out by phone, send single confirmation | `handleInbound(msg)` | FR-12/13 |
| OrderRepository | Read/update orders (in-memory/JSON seed) | `findById`, `updateStatus` | D1 |
| ConsentRepository | Opt-in/out state per normalised phone with timestamps; sent-notification ledger | `getConsent`, `setOptOut`, `hasSent(orderId,status)`, `markSent` | FR-7/10/11/13, NFR-6 |
| CarrierFeed (mock) | Emits status events with ETA and optional lat/long | HTTP event / interface | FR-5/6 |
| SmsProvider | `send(to, body)` ; Mock records messages | interface | NFR-11 |
| Logger | Structured logs with masked phone/email, request IDs | pino + redaction | FR-15, NFR-6 |
| Config | Env-var loading and validation | `config.ts` | NFR-4 |

## 4. Technology Choices
| Concern | Choice | Alternatives | Rationale |
|---|---|---|---|
| Runtime/lang | Node.js 20 + TypeScript (strict) | Python, Java | Decision D2; shared types front/back |
| Web framework | Express 4 | Fastify | Ubiquitous, simple for demo |
| Validation | zod | joi | Typed schemas, strict mode rejects unknown fields |
| Security headers / limits | helmet, express-rate-limit | custom | Proven, minimal code |
| Phone parsing | libphonenumber-js | regex | Correct E.164 normalisation (A3) |
| Logging | pino with redact | winston | Built-in redaction |
| Front end | Static HTML + vanilla TS/JS, Leaflet + OSM tiles | React | Small surface, no build complexity |
| Tests | Jest + ts-jest + supertest | Vitest | Decision D2; HTTP-level integration |
| Storage | In-memory with JSON seed | SQLite | Demo scope; repository interface allows swap |

## 5. Data Model
```mermaid
erDiagram
  ORDER ||--o{ STATUS_EVENT : has
  ORDER { string id PK  string phoneE164  string emailLower  string status  date eta  float lat  float lon  bool smsOptIn  datetime optInAt }
  STATUS_EVENT { string orderId FK  string status  datetime at  string eventId }
  CONSENT { string phoneE164 PK  bool optedOut  datetime optedOutAt }
  NOTIFICATION_LEDGER { string orderId  string status  datetime sentAt }
```
- Order status enum: `CONFIRMED | SHIPPED | OUT_FOR_DELIVERY | DELIVERED`. Carrier states outside the enum map to the nearest step or are ignored (A2).
- Order ID format: `ORD-` + 6–12 alphanumerics (validated before lookup).
- Opt-out is keyed by phone, not order (A1, FR-13). Notifications are effective-opted-in = `order.smsOptIn && !consent.optedOut`.

## 6. Key Flows
### 6.1 Track order (AC1, AC3)
```mermaid
sequenceDiagram
  Guest->>API: POST /api/track {orderId, contact}
  API->>API: validate schema, rate limit (IP + orderId)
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
A dummy compare is executed when the order does not exist so timing and response shape are uniform (NFR-3).

### 6.2 Status change → SMS (AC2)
```mermaid
sequenceDiagram
  Carrier->>API: POST /api/carrier/events {eventId, orderId, status, eta, lat, lon}
  API->>OrderRepository: updateStatus (ignore if eventId seen or not a forward move)
  API->>NotificationService: onStatusChanged
  NotificationService->>ConsentRepository: opted in? opted out? already sent?
  alt eligible and status in {SHIPPED, OUT_FOR_DELIVERY}
    NotificationService->>SmsProvider: send(to, "Order ORD-123: Out for delivery. Track: <url>")  (retry x3, backoff)
    NotificationService->>ConsentRepository: markSent
  end
  API-->>Carrier: 202 (always, even if SMS fails)
```
The carrier endpoint is protected by a shared-secret header (`CARRIER_WEBHOOK_SECRET`).

### 6.3 STOP reply (AC3)
```mermaid
sequenceDiagram
  SMSProvider->>API: POST /api/sms/inbound {from, body} + signature header
  API->>API: verify secret, validate
  API->>OptOutService: handleInbound
  OptOutService->>OptOutService: normalise body (trim, upper) in STOP keywords?
  OptOutService->>ConsentRepository: setOptOut(phone)
  OptOutService->>SmsProvider: one confirmation message
  API-->>SMSProvider: 200 (empty TwiML-style ack)
```
Non-STOP replies are acknowledged and ignored.

## 7. Security & Privacy Design
- **Uniform errors**: one error body/status for invalid format, unknown order, wrong contact (FR-14). Rate-limit responses are also generic (429).
- **Brute-force defence**: 5 attempts / 15 min per IP and per Order ID (NFR-2); counters keyed in memory (swap to Redis in prod).
- **Input validation**: zod strict schemas, max lengths, content-type JSON only (NFR-1).
- **Output minimisation**: response contains status, timestamps, ETA, coordinates, masked contact; never name, address, email or full phone (NFR-5).
- **URLs**: SMS link is `TRACKING_BASE_URL?order=<id>`; contact is never in URLs (FR-9).
- **Logging**: pino redaction for `phone`, `email`, `contact`, `from`, `to`; request IDs for correlation (FR-15, NFR-6).
- **Secrets**: env only, validated at startup, `.env.example` documented (NFR-4).
- **Headers**: helmet (CSP allowing OSM tiles/Leaflet only), `Cache-Control: no-store` on API.
- **Webhooks**: shared-secret header compared in constant time (carrier and inbound SMS).

## 8. Error Handling & Reliability
- SMS failures: retry up to 3 with exponential backoff (200 ms, 400 ms, 800 ms), then log masked failure; tracking and status updates are unaffected (NFR-7).
- Idempotency: ledger key `(orderId, status)`; carrier `eventId` dedupe (FR-11).
- Stale/out-of-order events (status not ahead of current) are ignored.
- Missing coordinates/ETA are valid states; UI renders "Not available yet" and hides the map (FR-5/6).
- Central error middleware maps unexpected errors to a generic 500 with no stack or data.

## 9. Configuration
`PORT, DEFAULT_REGION, SMS_PROVIDER, SMS_API_KEY, SMS_FROM_NUMBER, SMS_WEBHOOK_SECRET, CARRIER_WEBHOOK_SECRET, TRACKING_BASE_URL, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MINUTES, NOTIFY_ON_DELIVERED (default false)` — see `.env.example` (`CARRIER_WEBHOOK_SECRET` and `NOTIFY_ON_DELIVERED` to be added in implementation).

## 10. Folder Structure
```
src/
  api/ (app.ts, routes/, middleware/, schemas/)
  domain/ (types.ts, status.ts, messages.ts)
  services/ (verification, tracking, notification, optout)
  repositories/ (order, consent: interfaces + in-memory)
  providers/ (sms/: interface, mock; carrier/: mock)
  config.ts, logger.ts, server.ts
public/ (track.html, track.js, track.css)
data/orders.seed.json
tests/ (unit/, integration/)
```

## 11. Traceability
| Requirement | Component(s) |
|---|---|
| FR-1, FR-2 | Tracking Page, API schemas |
| FR-3, FR-14 | VerificationService, error middleware |
| FR-4–6 | TrackingService, Tracking Page |
| FR-7, FR-10, FR-13 | ConsentRepository, NotificationService |
| FR-8, FR-9, FR-11 | NotificationService, ledger |
| FR-12 | OptOutService, inbound route |
| FR-15, NFR-6 | Logger, TrackingService masking |
| NFR-1–3, NFR-5 | Middleware stack, VerificationService |
| NFR-4 | Config |
| NFR-7 | NotificationService retry |
| NFR-8, NFR-9 | In-memory repo, Tracking Page |
| NFR-10, NFR-11 | Test suite, provider interfaces |

## 12. Risks & Open Questions
- R1: In-memory rate limiter and ledger reset on restart and don't scale horizontally (acceptable for demo; documented).
- R2: Uniform timing is best-effort in Node.
- R3: Order ID may be guessable; mitigated only by contact check + rate limit.
- R4: Inbound webhook auth is a shared secret, not provider signature validation.
- Q1: Should Delivered trigger an SMS? Default off, configurable.
- Q2: Is one confirmation SMS on STOP acceptable (regulatory norm) — assumed yes.

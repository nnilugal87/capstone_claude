# Requirements — ORD-3: Guest Order Tracking Portal & SMS Updates

Source: https://epam-team-ilai2jty.atlassian.net/browse/ORD-3

## 1. User Story
As a Guest Shopper, I want to track my order in real time via a secure tracking portal and receive automated SMS updates, so that I can monitor my delivery progress without creating an account.

## 2. Agreed Scope & Decisions (from clarification)
| # | Decision |
|---|----------|
| D1 | Self-contained demo: tracking portal + SMS service, with **mocked** order store, carrier feed and SMS provider behind interfaces. |
| D2 | Stack: Node.js + TypeScript, Express API, simple HTML/JS front end, Jest tests. |
| D3 | Verification: Order ID + (phone **or** email) matching the contact on the order. No OTP. |
| D4 | ETA and optional coordinates come from the (mock) carrier feed. Map renders only when coordinates exist (Leaflet/OpenStreetMap); otherwise hidden. |

## 3. Functional Requirements

### AC1 — Guest Tracking Portal & Verification
- FR-1: A public "Track Order" page requires no login.
- FR-2: The form accepts Order ID and one contact value (phone or email).
- FR-3: The server verifies the contact against the order's stored phone/email. Phone numbers are normalised (E.164) and emails compared case-insensitively before matching.
- FR-4: On success, show a progress timeline with statuses: Confirmed → Shipped → Out for Delivery → Delivered, highlighting the current status and timestamps of completed steps.
- FR-5: Show Estimated Delivery Date when the carrier supplies one; otherwise show "Not available yet".
- FR-6: Show a map with the latest package location only when coordinates are available; otherwise omit the map without error.

### AC2 — Automated SMS Notifications & Opt-In
- FR-7: Checkout data records an explicit SMS opt-in flag (default: not opted in) with the opt-in timestamp.
- FR-8: When an opted-in order transitions to **Shipped** or **Out for Delivery**, the system sends one SMS. (Delivered may be added as configurable; default off.)
- FR-9: SMS is concise (≤ 160 chars), contains the new status and a tracking link to the portal pre-filled with the Order ID only (no contact data in URL).
- FR-10: No SMS is sent to non-opted-in or opted-out numbers.
- FR-11: Each status transition triggers at most one SMS (idempotent on duplicate carrier events).

### AC3 — Opt-Out & Error Handling
- FR-12: An inbound SMS reply of STOP (case-insensitive, also STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT, trimmed) marks that phone number opted out and sends a single confirmation.
- FR-13: Opt-out applies to all orders for that phone number; subsequent milestones send no SMS.
- FR-14: Invalid Order ID, non-matching contact, or malformed input all return the **same** generic error ("We couldn't find an order matching those details") with no hint about which field was wrong or whether the order exists.
- FR-15: Error messages and logs never expose private data (full phone, email, address, names).

## 4. Non-Functional Requirements
| ID | Category | Requirement |
|----|----------|-------------|
| NFR-1 | Security | Server-side input validation (Order ID format, phone/email format, length limits); reject unexpected fields. |
| NFR-2 | Security | Rate-limit **failed** verification attempts: 5 per 15 min per IP, 5 per 15 min per (Order ID, IP), and a global cap of 20 per 15 min per Order ID → HTTP 429 with generic message and `Retry-After`. (Amended after design review DR-02 to prevent lockout abuse.) |
| NFR-3 | Security | Constant-time comparison and uniform response timing/shape for found vs. not-found. |
| NFR-4 | Security | Secrets (SMS provider keys) only via environment variables; `.env.example` provided, `.env` git-ignored. |
| NFR-5 | Security | Tracking response returns only status data, ETA, coordinates; masked contact (e.g. `***-***-1234`) if echoed; HTTPS-only headers (helmet), no PII in URLs. |
| NFR-6 | Privacy | Phone numbers masked in logs; opt-in/out consent stored with timestamp. |
| NFR-7 | Reliability | SMS provider failure is caught, retried (max 3, backoff) and logged; never breaks tracking or status updates. |
| NFR-8 | Performance | Tracking lookup p95 < 500 ms on the mock store; page usable on mobile. |
| NFR-9 | Accessibility | Timeline and form meet WCAG 2.1 AA basics (labels, contrast, keyboard, ARIA for status). |
| NFR-10 | Testability | ≥ 80% line coverage; tests cover happy path and Not Found / missing-field edge cases; provider and carrier mocked. |
| NFR-11 | Maintainability | Provider interfaces (`SmsProvider`, `CarrierFeed`, `OrderRepository`) so real systems can replace mocks. |

## 5. Interfaces (high level)
- `POST /api/track` — body `{orderId, contact}` → timeline, ETA, optional coordinates.
- `POST /api/carrier/events` — mock carrier status update (triggers SMS flow).
- `POST /api/sms/inbound` — SMS provider webhook for replies (STOP handling).
- `GET /track` — public page.

## 6. Out of Scope / Known Limitations
- Real carrier, order-management and SMS provider integrations (mocks only).
- OTP verification, user accounts, email notifications, multi-language SMS.
- Persistent database (in-memory/JSON store for demo).
- Inbound SMS signature validation depends on provider; mocked with shared-secret header.

## 7. Open Assumptions (to confirm in design review)
- A1: One phone number per order; opt-out is keyed by normalised phone.
- A2: Timeline statuses are exactly the four listed; other carrier states (e.g. Exception) map to the nearest status or are ignored.
- A4 (confirmed): Delivered SMS is off by default (configurable); STOP sends one confirmation SMS; re-opt-in after STOP and throttling of failed webhook auth are deferred (DR-11, DR-22).
- A3: Region defaults to a single country for phone normalisation (configurable).

## 8. Traceability
| AC | Requirements |
|----|--------------|
| AC1 | FR-1–6, NFR-1–3, NFR-5, NFR-8, NFR-9 |
| AC2 | FR-7–11, NFR-4, NFR-6, NFR-7 |
| AC3 | FR-12–15, NFR-1–3, NFR-5, NFR-6 |

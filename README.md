# ORD-3 Guest Order Tracking Portal

Node.js + TypeScript demo for guest order tracking and opt-in SMS notifications.

## Run

Prerequisites: Node.js 20+.

```powershell
npm install
npm run build
npm start
```

Open `http://localhost:3000/track`.

## Environment

Copy `.env.example` to `.env`. Required secret names are documented there; never commit the populated file.

- `SMS_WEBHOOK_SECRET` and `CARRIER_WEBHOOK_SECRET` are separate HMAC secrets.
- `TRACKING_BASE_URL` must be HTTP only for localhost or HTTPS otherwise.
- `DATA_DIR` stores consent, ledger and processed-event JSON state.
- `TRUST_PROXY` remains `false` unless a trusted reverse proxy is configured.

## Demo data

Use an order and matching contact from `data/orders.seed.json`, for example:

- Order `ORD-DEMO0003`
- Phone `+12125550102` or email `buyer.three@example.com`

The tracking API is `POST /api/track`.

## Test

```powershell
npm test
npm run test:coverage
npm run lint
npm run build
npm audit --omit=dev
```

## Mock webhooks

Carrier and SMS provider endpoints require HMAC signatures according to the webhook implementation. Use the tests in `tests/integration/carrierRoute.test.ts` and `tests/integration/smsInboundRoute.test.ts` for signing examples.

- `POST /api/carrier/events`
- `POST /api/sms/inbound`

## Operations

- Stale `CLAIMED` ledger entries are logged at startup and never auto-resent.
- Opt-out state applies to all orders for the normalized phone number.
- Repeated status and processed-event events are not sent twice.
- The SMS dispatcher retries only retryable provider failures, with a maximum of three attempts.

## Known limitations

- The order store and processed state are demo persistence only.
- The in-memory failed-attempt limiter is not suitable for multi-process production deployment.
- The carrier, SMS provider and signature integrations use mocks.
- Leaflet map tiles use OpenStreetMap and may expose the requested map area to the tile provider.
- Production Order IDs require sufficiently high entropy and should not follow the demo format alone.
- Re-opt-in after STOP and webhook-auth throttling remain explicitly deferred.

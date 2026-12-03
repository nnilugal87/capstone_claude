# Changelog

## [Unreleased]

### Added

- ORD-3 public guest order-tracking portal with timeline, ETA and optional package location.
- Phone/email verification, uniform not-found handling and failed-attempt rate limits.
- Carrier event processing with idempotent status updates and SMS notification ledger.
- STOP-family inbound SMS opt-out with persistent consent and one confirmation.
- Mock SMS/carrier/order providers behind replaceable interfaces.
- Responsive accessible tracking UI, axe/performance tests and operations documentation.

### Known Limitations

- Real carrier, order-management and SMS integrations remain out of scope.
- Re-opt-in after STOP and webhook authentication throttling remain deferred.

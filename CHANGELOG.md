# Changelog

## 1.0.3
- Load persisted `unifiedControlRevision` in `getSettings()` and bump `observedAt` when Gateway updates `control.revision` so `claim` uses the acknowledged revision immediately.

## 1.0.2
- Report `nextEligibleAt` on ready Flow workers so `quoteRequired` claims succeed immediately and chain queued jobs.

## 1.0.1
- Match worker state fields across telemetry.state and account payloads and refresh on Flow tab load.

## 1.0.0
- Initial unified Story Studio Extension (Image + Video + Audio in one extension).

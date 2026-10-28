---
name: Capacitor IAP — offer codes & receipt verification (cordova-plugin-purchase v13)
description: Non-obvious v13 plugin API for App Store offer-code redemption and why verifiedReceipts is a trap; read before touching native IAP purchase/restore/redeem.
---

# cordova-plugin-purchase v13 IAP gotchas

**Why:** Pinning these down cost two architect review rounds. The plugin's older (v10)
API surface still shows up in RELEASE_NOTES and old StackOverflow answers but was
removed/changed in the v13 rewrite, so "the obvious call" silently fails on device.

## Offer-code redemption
- `store.redeem()` does **NOT** exist in v13 (it was a v10 API). The correct call is
  `store.getAdapter(window.CdvPurchase.Platform.APPLE_APPSTORE).presentCodeRedemptionSheet()`.
- `presentCodeRedemptionSheet()` resolves when the Apple sheet is **presented**, NOT when
  the user finishes redeeming. Do not treat its resolution as success.
- The redeemed subscription is delivered **asynchronously as an `approved` transaction**,
  exactly like a normal purchase. Detect it via `store.when().approved(...)`, pull the
  receipt from `transaction.parentReceipt.(appStoreReceipt | nativeData.appStoreReceipt |
  nativeData.receipt)`, validate server-side, then `transaction.finish()`.
- Product id of an approved txn: `transaction.products[0].id`.

## Purchase callbacks must match the installed plugin

Use the installed v13 declarations rather than legacy examples when working on purchases.
`when()` has global transaction callbacks, not product-scoped `productId()` or chained
`cancelled()` / `error()` callbacks. Filter approved transactions explicitly and remove
temporary callbacks with `off`. `order()` can resolve an error object instead of rejecting.

**Why:** Legacy API calls can fail before the payment sheet opens even after App Store
Connect configuration is complete. Metadata fixes alone do not establish purchase success.

**How to apply:** Test resolved errors, cancellation, transaction filtering, and server
activation before declaring a purchase flow fixed; confirm the final build on device.

## verifiedReceipts is a trap
- `store.verifiedReceipts` proxies `store._validator.verifiedReceipts` and is **always
  empty unless `store.validator` is configured** (a server validator URL/callback). This
  app configures none, so any loop over `verifiedReceipts` returns nothing.
- Restore and late redemption must rely on approved transactions and server validation,
  not on the presence of entries in `verifiedReceipts`.

## Server: valid != active
- A receipt that passes Apple validation can still be **expired**. Always gate entitlement
  writes on `expiresAt > now` (the `/api/iap/apple/restore` endpoint does; `/validate` was
  fixed to match). Return an explicit `active` flag and only mark the family `verified` /
  promote `accountType` when active, or expired/replayed receipts grant false access.

## Coordinating activation and navigation

Refresh route-guard auth before exposing refreshed subscription state, and let
an in-progress signup retain its success screen rather than auto-redirecting.

**Why:** The post-purchase account refresh introduced two competing navigation
decisions: verified billing sent signup to the dashboard while stale auth sent it
back. Production logs showed billing refreshing before auth in a reported blank
screen incident; the native visual symptom still needs device verification.

**How to apply:** For purchase, restoration and redemption, test both refresh
orders and retain explicit success navigation. Do not parallelize dependent
auth and billing refreshes merely to reduce latency.

## Product lookup retries

The installed v13 purchase library starts a ten-minute update throttle during
initialization. Calling update immediately after missing product metadata can
silently do nothing. Its initialize is also one-shot: concurrent calls do not
all wait for the first native operation.

**Why:** This was verified in the installed library while investigating App
Review's unavailable-offer error. It explains a broken retry mechanism, not
necessarily the reviewer's initial product lookup failure.

**How to apply:** Share initialization work across consumers. For an explicit
purchase attempt missing an offer, temporarily bypass the documented update
throttle and restore it afterward. Test missing offers, not only already-loaded
products. Check App Store configuration separately; do not promise approval
based on mocked native tests.

## Deploy reminder
- Native JS changes do nothing on device until a Mac Mini `npx cap sync ios` + Xcode
  rebuild. Cannot be tested in the Replit web env (needs device + sandbox Apple account).

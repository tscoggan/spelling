---
name: Expired Stripe sandbox claim
description: Recovery experience for an expired Replit Stripe sandbox claim token.
---

An expired sandbox claim token persisted through reopening the claim link; disconnecting
and recreating the Replit application Stripe integration let the user successfully claim
the sandbox and reach the live-account app-installation prompt.

**Why:** The user confirmed the reset worked after repeated claim-link failures.
This does not establish that an account email change caused the failure, or that
claiming the sandbox completes live-account authorization.

**How to apply:** Treat integration recreation as a last resort with informed consent:
it may interrupt checkout/sync and change sandbox data or identifiers. Preserve the
existing Stripe business account and app code. Verify live connection separately.
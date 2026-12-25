---
description: Payment rules - Stripe Connect
paths: ["packages/domain/payments/**"]
---

- Never store raw card numbers or CVCs. Never log payment secrets. Never expose Stripe secret keys to the browser.
- The server always recalculates the complete order total before creating a payment - a client-submitted total or amount is never trusted.
- An order becomes "paid" only via a verified, idempotent Stripe webhook (signature check + `payment_webhook_events` dedup by event ID) - never from a client-side redirect/success page alone.
- Refunds require an explicit `payments.refund` permission, always go through a server-side provider call, and always write an audit entry (actor, amount, reason, provider reference, timestamp). A refund can never exceed the paid amount.
- Everything runs in Stripe **test mode** until the user explicitly authorizes production activation - this is a hard gate, not a default to flip casually.
- Track Stripe Connect onboarding status (`charges_enabled`, `payouts_enabled`, restricted) per tenant; don't assume onboarding is complete.
- Stripe scope (ADR-0005): direct charges on new connected accounts; existing Express accounts retain platform destination charges (ADR-0002). Persist the model and account per payment. Require a matching Connect event.account for direct charges and platform events for destination charges. Verify tenant and order independently.
- Amount mismatch between the webhook event and the order's server-calculated total is never resolved by trusting the webhook amount: leave the order unpaid, flag it for manual review, and alert - do not guess which value is right.
- An order left in `awaiting_payment` past a configurable timeout (default: 30 minutes) transitions to `cancelled` automatically, so it stops inflating "open orders" dashboards and stops blocking availability.

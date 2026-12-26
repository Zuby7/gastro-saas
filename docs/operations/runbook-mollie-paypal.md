# Runbook: PayPal via Mollie, test mode, end to end

Scope: set up and verify PayPal payments through Mollie Connect in **test mode**, locally and on the deployed Worker. Decision and security model: [ADR-0004](../architecture/adr/0004-paypal-via-mollie-connect-platforms.md) (PROPOSED). Rules: `.claude/rules/payments.md` (Mollie clause). Problems: [troubleshooting.md](troubleshooting.md).

The code was written against docs.mollie.com but has **not yet been run against the real Mollie API**. This runbook is also the verification checklist; note any deviation you find.

## Forbidden

- Live mode. No environment flag enables live checkout. Production activation needs explicit written approval from the owner.
- Putting `MOLLIE_CLIENT_SECRET` or `MOLLIE_TOKEN_KEY` in the browser, commits, logs or chat; use `wrangler secret put <NAME>` (stdin) for the Worker.
- Marking an order paid anywhere except the verified Mollie webhook path.

## 1. Mollie account and partner access

1. Sign up at mollie.com with the platform's company data (test mode is available without full onboarding).
2. Request **Connect for Platforms / partner access** from Mollie. A partner account and a registered OAuth app are required. Approval process and timeline are an open question (ADR-0004).
3. In the Mollie Dashboard under Developers, register an **OAuth app**:
   - Redirect URL: `<NEXT_PUBLIC_APP_URL>/account/payments/mollie/callback` (exact match; locally `http://localhost:3000/account/payments/mollie/callback` if Mollie allows it, otherwise use a tunnel and set `NEXT_PUBLIC_APP_URL` to it).
   - Copy the client id and secret.

## 2. Configuration

1. Generate the token key: `openssl rand -base64 32`.
2. Local: put `MOLLIE_CLIENT_ID`, `MOLLIE_CLIENT_SECRET`, `MOLLIE_TOKEN_KEY` in `apps/web/.env.local`. Deployed: `wrangler secret put` for each.
3. Never use live data (test mode).
4. Mollie must reach `<NEXT_PUBLIC_APP_URL>/api/webhooks/mollie` from the internet (the payment's `webhookUrl`). Locally use a tunnel.
5. Apply the migrations and deploy in the order given under "Payment release order" in [deployment-strategy.md](deployment-strategy.md).
6. Without all three secrets the integration stays dormant: no PayPal choice at checkout, no connect card.

## 3. Restaurant steps (also in the onboarding guide)

1. The restaurant has (or creates) its own Mollie account. In test mode the Mollie test profile is enough.
2. In **its** Mollie dashboard: Settings > Payment methods > PayPal > "Connect with PayPal" (a PayPal business account is needed; in test mode the sandbox flow applies).
3. In the app, as Owner: Zahlungen > "PayPal über Mollie verbinden" > log in at Mollie > grant access.
4. Back on the Zahlungen page the status must read "Verbunden, PayPal aktiv". If it says "PayPal noch nicht aktiviert", finish step 2, then click "PayPal-Status prüfen".

## 4. Test purchase

1. Open the restaurant's public menu, add items, go to the checkout. The "Zahlungsart" choice (Karte, Klarna, Apple Pay und weitere / PayPal) must be visible.
2. Choose PayPal, submit. You are redirected to Mollie's test checkout; pick "paid".
3. Mollie calls `/api/webhooks/mollie`; the order must move to `received` and the receipt must read "Online bezahlt (PayPal)". Redirecting back alone must **not** mark it paid: try the "failed" and "cancelled" test outcomes and an abandoned payment too (order stays `awaiting_payment`, then the timeout sweep cancels it).
4. Refund: Bestellung > Rückerstattung. The refund is created on the restaurant's Mollie payment. Only `refunded` confirms success. Queued, pending and processing refunds stay reserved and show "In Bearbeitung"; Mollie calls the webhook again when they change, and "Status der Rückerstattung prüfen" re-fetches them.
5. Replay the webhook (`curl -d id=tr_xxx .../api/webhooks/mollie`): nothing must change.

## 5. Things to verify against the real API

- OAuth scopes (`payments.read/write`, `refunds.read/write`, `profiles.read`, `organizations.read`) are sufficient and accepted.
- `GET /v2/profiles/me`, `GET /v2/organizations/me` and `GET /v2/methods?profileId=...&testmode=true` work with the OAuth token; the PayPal detection uses the methods list.
- `POST /v2/payments` with `profileId`, `testmode: true`, `method: ["paypal"]` and the `Idempotency-Key` header.
- The token revoke call used on disconnect (`DELETE /oauth2/tokens`) works; failure is non-fatal.
- Mollie refund ids start with `re_` (they are stored in `refunds.stripe_refund_id`, which checks `^re_`).

- Concurrent token refreshes: writes are conditional on the refresh token that was read, so the loser uses the winner's tokens. Verify in the sandbox how Mollie answers a reused refresh token and that it does not revoke the whole grant.
- Mollie calls the payment webhook on refund changes, and `GET /v2/payments/{id}/refunds` works with the OAuth token.
- Whether the payment and profile responses always contain `profileId` and `method`. If not, legitimate payments would be flagged (missing means mismatch).
- Payment expiry: Mollie's `expiresAt` cannot express 30 minutes (unverified). Open payments of orders cancelled by the sweep stay payable until Mollie expires them; a late payment is flagged `payment_after_order_cancelled_flagged`. Tracked in #200.

## 6. Operations

- A webhook that returns 5xx with the audit event `mollie_payment_unverifiable_not_connected` means the restaurant's Mollie connection was unusable; the payment stays `pending` and Mollie retries. Have the restaurant reconnect, then check the payment in the Mollie dashboard.

- Payment flagged for review (`payments.status = 'flagged_for_review'`): see `docs/operations/refund-reconciliation.md`; check the audit log entry (`payment_amount_mismatch_flagged`, `payment_webhook_tenant_mismatch_flagged`, `payment_after_order_cancelled_flagged`, `payment_for_settled_order_flagged`) and the Mollie dashboard.
- Limit: a refund issued in the Mollie Dashboard is **not** recorded in the app, neither for flagged nor for paid PayPal payments (only refunds started in the app are settled). The order list keeps showing "Zu prüfen" for such a payment; the Mollie Dashboard is authoritative. The app cannot refund a flagged payment itself.
- A restaurant shows "Verbindung abgelaufen": Mollie rejected the token refresh; the restaurant reconnects.
- Rotating `MOLLIE_TOKEN_KEY` invalidates all stored connections; every restaurant must reconnect.

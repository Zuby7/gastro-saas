# Runbook: Stripe test mode, end to end

Scope: set up and verify Stripe Connect payments in **test mode** locally and on the deployed Worker. Models: [direct charges](../architecture/adr/0005-stripe-direct-charges.md) for new restaurants, [destination charges](../architecture/adr/0002-stripe-connect-account-model.md) for existing ones. Rules: `.claude/rules/payments.md`. History of the first real setup: [deployment-strategy.md](deployment-strategy.md) ("Stripe test-mode go-live"). Problems: [troubleshooting.md](troubleshooting.md).

## Forbidden

- Live keys. `createStripeClient()` (`apps/web/src/lib/stripe/client.ts`) throws for any `STRIPE_SECRET_KEY` that does not start with `sk_test_` or `rk_test_`. Do not weaken or bypass this gate. Production activation needs explicit written approval from the owner.
- Storing card data, trusting the success redirect as proof of payment, or marking an order paid anywhere except the verified webhook.
- Putting keys in the browser, in commits, in logs, in chat, or as CLI arguments (`wrangler secret put <NAME>` reads the value from stdin).
- Seeding fake `acct_...` ids into any environment that has a real Stripe key (the local demo seed's `acct_demo_seed_test` is for UI browsing only).

## 1. Keys

1. In the Stripe Dashboard, switch to **test mode** (sandbox) and copy the secret key (`sk_test_...`) from Developers -> API keys.
2. Do not retype a key from a screenshot: look-alike characters (`w`/`W`, `J`/`j`, `B`/`8`) produced an invalid key once. Copy the text, then verify before storing it:
   `GET https://api.stripe.com/v1/balance` with the key as bearer token must return `livemode: false`.
3. Local: put it in `apps/web/.env.local` as `STRIPE_SECRET_KEY`. Deployed: `wrangler secret put STRIPE_SECRET_KEY` (stdin).

## 2. Accounts v1 support toggle

New Stripe platforms have `POST /v1/accounts` disabled by default ("Stripe no longer recommends Accounts v1"). Onboarding uses controller properties via the v1 API, so enable it once per platform in test mode: Dashboard -> Settings -> Account features -> **"Support für Accounts v1"** (English UI: support for Accounts v1). Without it, tenant onboarding fails with an error from `accounts.create`. Follow-up before any production activation: evaluate migrating to the Accounts v2 API.

## 3. Webhooks (two endpoints, two secrets)

Two distinct endpoints, each with its own signing secret. They are not interchangeable.

| Endpoint path                  | Env var                         | Events                                                                                                                                                                                                                                                                                      | Notes                                                                |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `/api/webhooks/stripe`         | `STRIPE_WEBHOOK_SECRET`         | `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `payment_intent.payment_failed`, `charge.refunded`, `refund.updated`, `refund.failed`                                                        | Platform-account events (destination charges)                        |
| `/api/webhooks/stripe-connect` | `STRIPE_CONNECT_WEBHOOK_SECRET` | `account.updated`, `account.application.deauthorized`, `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `payment_intent.payment_failed`, `charge.refunded`, `refund.updated`, `refund.failed` | Create it as a **Connect** endpoint ("events on connected accounts") |

Deployed: Dashboard -> Developers -> Webhooks -> add endpoint `https://<NEXT_PUBLIC_APP_URL host>/api/webhooks/stripe` (and the `stripe-connect` one), copy each `whsec_...`, then `wrangler secret put STRIPE_WEBHOOK_SECRET` and `wrangler secret put STRIPE_CONNECT_WEBHOOK_SECRET`. If the public URL changes (custom domain), update both endpoints in the same change.

Local with Stripe CLI (each command prints its own `whsec_...` to put in `apps/web/.env.local`):

```bash
stripe listen --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,payment_intent.payment_failed,charge.refunded,refund.updated,refund.failed --forward-to localhost:3000/api/webhooks/stripe
stripe listen --events account.updated,account.application.deauthorized,checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,payment_intent.payment_failed,charge.refunded,refund.updated,refund.failed --forward-connect-to localhost:3000/api/webhooks/stripe-connect
```

Both routes verify the signature against the raw body and deduplicate by event id (`payment_webhook_events`, `claim_payment_webhook_event()`); duplicates return 200 with `duplicate: true`. A transient database error during processing makes the route answer 5xx and leaves the event claimable again, so Stripe retries it (since #204); only a genuinely missing order/payment row is treated as "not found" and acknowledged.

## 4. Public URL

`NEXT_PUBLIC_APP_URL` (no trailing slash) builds the Checkout `success_url`/`cancel_url` and the Connect return/refresh URLs. Locally it defaults to `http://localhost:3000`; on the Worker it is a plain `vars` entry in `apps/web/wrangler.jsonc`. If it is missing on the Worker, Stripe redirects the customer to `localhost`.

## 5. Connect onboarding of a tenant

1. Sign in as Owner (or any role with `payments.connect`), open `/account/payments`, click **Online-Zahlungen aktivieren**. The server creates a full-dashboard connected account (`country: DE`, `card_payments` and `transfers` capabilities, `metadata.tenant_id`) and a Stripe-hosted Account Link, then redirects.

   **Prefill (#254).** New direct accounts are created with `business_profile` (name, public https menu URL, mcc 5812, product description, support email and phone), `default_currency: eur` and a statement descriptor, taken from the restaurant profile. Missing or invalid values are left out; a local `NEXT_PUBLIC_APP_URL` sends no URL. If Stripe rejects the prefilled request, the server retries once without prefill under `<key>:plain`. The owner still enters business type, personal data, bank account and terms at Stripe.

2. Complete the hosted form. In test mode use Stripe's "use test data" path.
3. Stripe sends `account.updated` to the Connect endpoint; `apply_connect_account_snapshot()` updates `payment_accounts` (`pending` / `restricted` / `enabled`, `charges_enabled`, `payouts_enabled`). The return page (`/account/payments/return`) also re-fetches the account from Stripe server-side, updates the row and redirects to `/account/payments?stripe=return`, because Stripe does not guarantee verification is finished at redirect time. The message there comes from the stored state, never from query parameters. Checkout is refused (`isTenantChargeReady`) until `charges_enabled` is true.

**Idempotency-key caveat.** Account creation sends `Idempotency-Key: stripe-direct-account:<tenantId>` (legacy provisioning: `stripe-express-account:<tenantId>`; after a reconnect the suffix `:g<connection_generation>` is added). The request parameters of an unfinished creation are kept in `payment_accounts.account_request`, so a retry sends the identical request even after a profile edit. Stripe caches the response for 24 hours, **including an error response**. If creation failed (e.g. Accounts v1 not yet enabled) and you fix the cause, retries within 24 hours replay the cached error. Wait for expiry and verify the account before retrying. Open follow-up: do not reuse a key whose cached outcome was an error.

**Express versus custom test account for the demo tenant.** Express accounts cannot be pre-filled via the API, so completing hosted onboarding is manual. The hosted demo tenant (`trattoria-da-mario`) instead points at a fully enabled Stripe **custom** test account created for testing. Do not switch existing accounts in place. Apply the migration and enable Connect payment events before new onboarding. Check direct sessions and refunds in the restaurant dashboard, legacy sessions and refunds on the platform. Both endpoints reject live events. Hosted `payment_accounts` rows must not contain fake ids (see Forbidden).

**Reconnect (#252).** After `account.application.deauthorized` the payments page offers **Stripe wieder verbinden**. `reset_disconnected_connect_account()` (service role only) clears the old account and increments `connection_generation`; a new account is created. The new account always uses direct charges (#258), also if the old one used destination charges; a connected account never changes its model. Payments keep their original account id and charge model. Earlier **direct** payments are refunded in the restaurant's own Stripe dashboard (the order page says so) and are not recorded here. Earlier **destination** payments live on the platform account and are still refunded from the order page.

**Rejected or paused accounts (#258).** None of these states offers an onboarding button; all show **Stand aktualisieren**. `disabled_reason` `rejected.*` or `listed` shows "Von Stripe abgelehnt oder pausiert" with a link to Stripe support; the restaurant has to contact Stripe. `platform_paused` and `rejected.platform_*` were set by the platform itself: the page refers the restaurant to the operator of this application and shows no Stripe support link. `platform_paused` is lifted by the platform in its Stripe Dashboard.

## 6. Test cards

Any future expiry, any CVC, any postcode:

| Card                  | Outcome                           |
| --------------------- | --------------------------------- |
| `4242 4242 4242 4242` | Succeeds                          |
| `4000 0000 0000 0002` | Declined                          |
| `4000 0025 0000 3155` | Requires 3D Secure authentication |

> **PayPal is not available** for Connect payments in this setup (checked 2026-10-09 against the Stripe test account). Stripe answers a Checkout Session with PayPal + Connect with `Your Stripe account currently does not support Connect payments with PayPal` (platform eligibility, https://docs.stripe.com/payments/paypal#connect), and PayPal + `on_behalf_of` with `on_behalf_of cannot be used with the paypal payment method`. PayPal works only on the platform account itself. According to the Stripe docs (read 2026-12-25), PayPal with Connect is reserved for approved marketplaces and is not available to platforms that onboard other businesses to accept payments directly, so applying for access is not a path for this product (see [ADR-0005](../architecture/adr/0005-stripe-direct-charges.md) and issue #193). PayPal runs through Mollie Connect instead (restaurant is the merchant, no Stripe involvement), see [PayPal via Mollie Connect](runbook-mollie-paypal.md). The checkout therefore advertises only card, Klarna and other methods Stripe offers dynamically (Apple Pay, Link, Amazon Pay, bank methods).

## 7. Verify the payment path (manual end-to-end check)

There is no automated Stripe e2e test (Playwright covers only register/login). Verify manually, locally with `stripe listen` running or on the Worker:

1. Open `/r/<slug>` of a tenant whose `payment_accounts` is `enabled` (`charges_enabled`), add a dish, go to checkout, fill the form, submit.
2. You land on Stripe Checkout; pay with `4242 4242 4242 4242`.
3. Stripe redirects to `/r/<slug>/orders/<token>?checkout=success`. Within seconds the page shows "Bestellung eingegangen" once the webhook was processed. Before that it shows the awaiting-payment state: the redirect alone changes nothing.
4. The receipt link (`/beleg`) appears for the paid order.
5. In the database: `payments.status = 'paid'`, `orders.status = 'received'`, one row in `payment_webhook_events` with `processed_at` set. In the staff dashboard `/account/orders` the order shows up.
6. Refund check: as a role with `payments.refund`, refund the order from `/account/orders/<id>`; `refunds.status` becomes `succeeded` (or stays `pending`, shown as "In Bearbeitung", until Stripe reports the final status). Also refund once directly in the Stripe Dashboard: the refund must appear on the order page exactly once.
7. Negative checks worth doing after changes to payment code: decline card (order stays `awaiting_payment`, then cancelled by the timeout sweep after 30 minutes), replay a webhook with the Dashboard "resend" (returns `duplicate: true`), send a request with a bad signature (400). Delivery log shows 5xx for an event: Stripe retries automatically; check the Worker logs for the database error before replaying manually.

"Erneut bezahlen" on the order-status page (shown after returning from Stripe with `?checkout=cancelled`) only reuses the order's still-open Checkout Session within the original payment deadline; it never creates a second session. If the session is expired, the guest sees "Die Zahlungsfrist ist abgelaufen. Bitte bestellen Sie erneut." and has to place a new order; a completed session shows "Zahlung wird bestätigt" without a redirect. The hosted page title is "Bestellung bei <Restaurant>" (item summary as one line item, amount = server total). Reason for reuse-only: a second payable session for the same order could be paid twice. Known limitation, tracked for follow-up: `payment_intent.payment_failed` cancels the order, so after one declined card the guest must reorder instead of retrying on the same order.

If step 3 never completes, see [troubleshooting.md](troubleshooting.md) (wrong webhook secret, endpoint not reachable, localhost redirect).

## Related

- Stuck refunds: [refund-reconciliation.md](refund-reconciliation.md).
- Live-mode switch is a separate, explicitly approved project; it also needs a decision on MFA for Owner/Manager ([assumptions.md](../decisions/assumptions.md)) and dispute handling (ADR-0002).

## A restaurant disconnected Stripe while a guest was paying

The platform cannot expire or look up Checkout Sessions of a disconnected account. A guest with an already open payment page may still pay until the session expires (about 31 minutes), and the order can end up cancelled here. Ask the restaurant to check its Stripe Dashboard for payments from that window and to refund them there.

## A payment on the old account arrives after the reconnect

A late `checkout.session.completed` for a payment taken on the old account is never booked against the new account:

| Situation when the event arrives                                                     | Result                                                                               |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| New account recorded, payment `pending`, `failed` or `cancelled`                     | Payment `flagged_for_review`, audit entry `payment_webhook_tenant_mismatch_flagged`  |
| No new account yet, direct payment                                                   | Same as above                                                                        |
| No new account yet, destination payment, order cancelled                             | Payment `flagged_for_review`, audit entry `payment_after_order_cancelled_flagged`    |
| No new account yet, destination payment, order still awaiting                        | Normal confirmation: the charge is on the platform account and belongs to this order |
| `checkout.session.expired` of the old account (mismatch as above), payment `pending` | Flagged although nothing was paid; there is nothing to refund                        |

The order list shows a flagged payment as "Zu prüfen". Direct-charge events of a deauthorized account usually stop arriving, so also check the old Stripe dashboard (see above). For a flagged payment: check in Stripe whether money was actually taken (restaurant dashboard for direct, platform dashboard for destination payments), then refund it there or hand over the order. Do not edit `payments.status` by hand.

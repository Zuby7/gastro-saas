# ADR-0005: Direct charges, the restaurant bears Stripe fees and disputes

- Status: Accepted, implementation tracked in issue #238
- Date: 2026-12-25
- Supersedes: the account type, charge type and fee model of [ADR-0002](0002-stripe-connect-account-model.md) for newly connected restaurants

## Context

ADR-0002 chose Express accounts and destination charges with `on_behalf_of`, without an application fee. It named the liability as something to settle before production. Checked on 2026-12-25 in Stripe test mode with a 20.00 EUR payment (US test card, so the fee is higher than for an EEA card):

| Model                     | Fee booked on      | Fee      | Restaurant receives |
| ------------------------- | ------------------ | -------- | ------------------- |
| Destination charge, today | Platform           | 0.88 EUR | 20.00 EUR           |
| Direct charge             | Restaurant account | 0.88 EUR | 19.12 EUR           |

So today the platform loses the processing fee on every order. Disputes are also debited from the platform balance first, and with Express accounts the platform covers negative balances. Stripe additionally charges platforms that handle pricing 2 EUR per active account and month plus 0.25 % + 0.10 EUR per payout ([Connect pricing](https://stripe.com/de/connect/pricing)).

Stripe recommends direct charges for SaaS platforms and destination charges for marketplaces ([charge types](https://docs.stripe.com/connect/charges)). gastro-saas is explicitly not a marketplace (`docs/product/non-goals.md`).

## Decision

1. **New accounts** are created with controller properties `fees.payer=account`, `losses.payments=stripe`, `requirement_collection=stripe`, `stripe_dashboard.type=full`. Stripe then collects its fees from the restaurant, charges the platform no Connect fees and carries unrecoverable negative balances.
2. **Direct charges**: the Checkout Session is created on the restaurant's account (`Stripe-Account` header), without `on_behalf_of` or `transfer_data`. A platform fee can be added later with `application_fee_amount`.
3. **Existing accounts stay on destination charges.** Stripe does not allow [changing the fee payer](https://docs.stripe.com/connect/direct-charges-fee-payer-behavior) of an account, and advises against direct charges on legacy Express and Custom accounts. Each payment must record which model it used. One case differs (#258): a disconnected account is replaced by a new account, so the reset switches the restaurant to direct charges. A connected account can never change its model.
4. The test-mode gate stays. This ADR does not approve live payments.

## Consequences

**Account scoping**

- The payment row stores the account and the charge model used. Retrieve, "Erneut bezahlen", expiry and refund calls must use those stored values, not the tenant's current account. All of them need the `Stripe-Account` header for direct charges.
- Direct-charge events arrive on the **Connect** webhook endpoint, which must subscribe to the checkout events and apply the same signature, idempotency, amount and tenant checks. For this model `event.account` is mandatory and must equal the stored account. Today's check only compares it when present.
- Account creation needs a new idempotency key. Reusing `stripe-express-account:<tenantId>` with different parameters within 24 hours makes Stripe return an error.

**Refunds**

- Refunds of direct charges are issued on the restaurant's account, without `reverse_transfer`.
- With insufficient balance, card refunds become `pending` and can fail after 45 days; other methods fail. The app must store the returned `refund.status` instead of assuming success, and process `refund.updated` and `refund.failed` on the Connect endpoint.

**The restaurant gets a full Stripe Dashboard** and can act outside the app. Required handling in #238:

| Case                                        | Decision                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Refund issued directly in Stripe            | Process `charge.refunded` so refundable amount and analytics stay correct                                         |
| Restaurant disconnects the platform         | Process `account.application.deauthorized`: mark the account as not chargeable, so checkout stops                 |
| Restaurant enables a delayed payment method | Offer only methods that confirm immediately; treat `checkout.session.async_payment_*` as a case for manual review |

**Switching an existing test restaurant** is a manual step and only allowed without open payments, because the webhook compares a payment with the tenant's current account. Payments made before the switch keep their stored account and model for refunds.

**Other**

- The restaurant remains the merchant of record, as `on_behalf_of` already made it. This corrects the wording in ADR-0002. Tax and contract effects of the new liability split still need professional review before going live.
- Controller properties on Accounts v1 are used because the existing integration is built on v1 and they provide the needed configuration. Stripe steers new integrations to Accounts v2; moving there is a separate decision.
- Files that still describe the old model and must be updated together with the code in #238: `.claude/rules/payments.md`, `docs/development/architecture-overview.md`, `docs/operations/runbook-stripe-test-mode.md`, `docs/onboarding/onboarding-fuer-gastronomen.md`.

## PayPal

This change does not enable PayPal. Stripe offers PayPal with Connect only to approved marketplaces, not to platforms that onboard other businesses to accept payments directly, and supports neither direct charges nor `on_behalf_of` with it ([PayPal on Stripe](https://docs.stripe.com/payments/paypal), read 2026-12-25). Applying for access is therefore not a path for this product. PayPal stays planned through Mollie Connect (#195, PR #201).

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
3. **Existing accounts stay on destination charges.** Stripe does not allow changing the fee payer of an account, and advises against direct charges on legacy Express and Custom accounts. Each payment must record which model it used.
4. The test-mode gate stays. This ADR does not approve live payments.

## Consequences

- Direct-charge events arrive on the **Connect** webhook endpoint with `event.account` set. That endpoint must subscribe to the checkout events and apply the same signature, idempotency, amount and tenant checks.
- Refunds of direct charges are issued on the restaurant's account, without `reverse_transfer`. They need sufficient balance there.
- Restaurants get a full Stripe Dashboard and handle disputes themselves. The onboarding guide has to explain this.
- The restaurant is the merchant of record. Tax and contract effects need professional review before going live.
- Restaurants connected in test mode under the old model must be reconnected to switch.

## PayPal

This change does not enable PayPal. Stripe offers PayPal with Connect only to approved marketplaces, not to platforms that onboard other businesses to accept payments directly, and supports neither direct charges nor `on_behalf_of` with it ([PayPal on Stripe](https://docs.stripe.com/payments/paypal), read 2026-12-25). Applying for access is therefore not a path for this product. PayPal stays planned through Mollie Connect (#195, PR #201).

# Refund reconciliation runbook

Scope: what to do when a `refunds` row is stuck in a state that requires a human to check the real status at the payment provider (Stripe or Mollie, see `payments.provider`). Background: `apps/web/src/lib/payments/refund-service.ts`.

## What resolves itself

- **Stripe:** `charge.refunded`, `refund.updated` and `refund.failed` update the row, record refunds made directly in the Stripe Dashboard and release the amount if a refund fails, also after it had succeeded. They arrive on the Connect endpoint for direct charges and on the platform endpoint for destination charges.
- **Mollie:** the payment webhook re-fetches open refunds when Mollie calls it again. Staff with `payments.refund` can also use "Status der Rückerstattung prüfen" on the order page.

A `pending` row with a provider refund id is normal: the provider accepted the refund and has not completed it ("In Bearbeitung" in the UI). Card refunds can stay open for a long time if the account has no balance.

## When you need this runbook

1. **`status = 'unconfirmed'`**: the refund request failed ambiguously (network timeout, connection drop), so the provider may or may not have processed it. Further refunds against this payment stay blocked until it is resolved. A Stripe event for this refund resolves it automatically; without one, check by hand.
2. **`status = 'pending'` without a `stripe_refund_id` for more than a few minutes**: the provider call never completed, or storing its result failed. Check the server logs for `finalize_refund(...) failed` or `apply_refund_status(...) failed`.
3. **`status = 'pending'` with a `stripe_refund_id`, although the provider shows a final state**: the event or webhook was lost. For Mollie use the refresh button first; for Stripe check that the endpoint subscribes to the refund events.

## How to check the real status

1. Stripe: open the Dashboard (test mode) of the account that owns the charge (direct charges: the restaurant's account, destination charges: the platform), or run `stripe refunds list --payment-intent <pi_...>` with `--stripe-account <acct_...>` for direct charges. Mollie: open the payment in the restaurant's Mollie Dashboard.
2. Compare with the row: `amount_cents`, `currency`, `created_at` and, if present, `stripe_refund_id`.

## Resolving the row

This needs direct database access (`psql` against `SUPABASE_DB_URL` or the Supabase SQL editor). There is no app UI for it, because finalization is service_role-only. `finalize_refund` accepts `pending` rows, and `unconfirmed` rows when the new status is `succeeded` or `failed`. The statements below are executed by `packages/database/src/refunds.integration.test.ts`.

The provider shows the refund as succeeded:

```sql
select finalize_refund('<refund-id>', 'succeeded', '<provider-refund-id>');
```

The provider shows no matching refund, or a failed one. This releases the reserved amount and allows a new attempt:

```sql
select finalize_refund('<refund-id>', 'failed', null);
```

Still unclear (for example an open support ticket): leave the row as `unconfirmed`.

After resolving, note the manual fix for the tenant: no audit entry is written by these statements.

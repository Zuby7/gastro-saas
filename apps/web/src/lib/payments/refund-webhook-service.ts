import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { recordOrderAuditEvent } from "@/lib/audit/record-order-audit-event";
import { stripeScope } from "@/lib/stripe/charge-model";
import { createStripeClient } from "@/lib/stripe/client";
import { mapStripeRefundStatus } from "./refund-status";
import { fetchOrder, fetchPaymentByPaymentIntentId, type PaymentRecord } from "./webhook-service";

/**
 * Stripe refund events (ADR-0005): `charge.refunded` (also covers refunds
 * issued in the Stripe Dashboard), `refund.updated` and `refund.failed`.
 *
 * Every refund is written through `record_provider_refund()`, which matches the
 * app's own refunds by provider id or `metadata.refund_id` (never counted
 * twice), inserts unknown ones as provider-sourced rows, and only moves a status
 * forward, so repeated and out-of-order deliveries are harmless.
 *
 * Scope is checked against the payment's own stored charge model and account,
 * not the tenant's current account: older payments keep their scope after a
 * restaurant switched accounts.
 */

export const STRIPE_REFUND_EVENT_TYPES = new Set([
  "charge.refunded",
  "refund.updated",
  "refund.failed",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function paymentIntentId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

/** `null` when the event has nothing to do with one of our payments. */
async function findPayment(
  admin: SupabaseClient,
  event: Stripe.Event,
  intentId: string | null,
): Promise<PaymentRecord | null> {
  if (!intentId) return null;
  // A full-dashboard restaurant account may have charges of its own.
  const payment = await fetchPaymentByPaymentIntentId(admin, intentId);
  if (!payment) return null;

  const order = await fetchOrder(admin, payment.orderId);
  const scopeMatches =
    payment.chargeModel === "direct"
      ? event.account === payment.stripeAccountId
      : payment.chargeModel === "destination" && event.account == null;

  if (!order || order.tenantId !== payment.tenantId || !scopeMatches) {
    // The payment stays untouched: flagging a paid payment would block its
    // refunds and distort revenue because of a foreign event.
    console.error("[refund-webhook] scope or tenant mismatch, event ignored", event.id);
    await recordOrderAuditEvent(admin, {
      tenantId: payment.tenantId,
      action: "payment.refund_webhook_scope_mismatch",
      targetType: "order",
      targetId: payment.orderId,
      metadata: { stripeEventId: event.id },
    });
    return null;
  }

  return payment;
}

async function recordRefund(
  admin: SupabaseClient,
  event: Stripe.Event,
  payment: PaymentRecord,
  refund: Stripe.Refund,
): Promise<void> {
  const status = mapStripeRefundStatus(refund.status);
  const appRefundId = refund.metadata?.refund_id;

  const { data, error } = await admin.rpc("record_provider_refund", {
    p_payment_id: payment.id,
    p_provider_refund_id: refund.id,
    p_amount_cents: refund.amount,
    p_currency: refund.currency.toUpperCase(),
    p_status: status,
    p_app_refund_id: appRefundId && UUID_RE.test(appRefundId) ? appRefundId : null,
  });
  if (error) {
    throw new Error(`[refund-webhook] failed to record refund: ${error.message}`);
  }

  const result = (data as Array<{ refund_id: string; changed: boolean; created: boolean }>)?.[0];
  if (!result?.changed) return;

  await recordOrderAuditEvent(admin, {
    tenantId: payment.tenantId,
    action: result.created ? "payment.refund_recorded_from_provider" : `payment.refund_${status}`,
    targetType: "order",
    targetId: payment.orderId,
    metadata: {
      stripeEventId: event.id,
      refundId: result.refund_id,
      paymentId: payment.id,
      stripeRefundId: refund.id,
      amountCents: refund.amount,
      currency: payment.currency,
      status,
    },
  });
}

export async function handleStripeRefundEvent(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  if (event.type === "charge.refunded") {
    const charge = event.data.object as Stripe.Charge;
    const intentId = paymentIntentId(charge.payment_intent);
    const payment = await findPayment(admin, event, intentId);
    if (!payment) return;

    // The charge payload does not carry its refunds; read the current list.
    const list = await createStripeClient().refunds.list(
      { payment_intent: intentId as string, limit: 100 },
      stripeScope({
        charge_model: payment.chargeModel!,
        stripe_account_id: payment.stripeAccountId!,
      }),
    );
    for (const refund of list.data) {
      await recordRefund(admin, event, payment, refund);
    }
    return;
  }

  const refund = event.data.object as Stripe.Refund;
  const payment = await findPayment(admin, event, paymentIntentId(refund.payment_intent));
  if (!payment) return;
  await recordRefund(admin, event, payment, refund);
}

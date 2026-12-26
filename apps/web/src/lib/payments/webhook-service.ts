import type { SupabaseClient } from "@supabase/supabase-js";
import type { ChargeModel } from "@/lib/stripe/charge-model";
import type Stripe from "stripe";
import { recordOrderAuditEvent } from "@/lib/audit/record-order-audit-event";
import { sendOrderConfirmationEmail } from "@/lib/notifications/order-confirmation-email";

/**
 * Payment webhook processing (ticket #25, risk:payment) -- the ONLY code
 * path that is allowed to mark an order "paid"
 * (`.claude/rules/payments.md`).
 *
 * Split out of `apps/web/src/app/api/webhooks/stripe/route.ts` (which only
 * does signature verification + dedup, mirroring
 * `apps/web/src/app/api/webhooks/stripe-connect/route.ts`'s shape) so the
 * actual event-type handling logic can be unit tested directly against a
 * fake Supabase client, without constructing `NextRequest`s or mocking
 * Stripe signature verification for every scenario.
 *
 * Every code path below is careful to never throw for a *business* outcome
 * (amount mismatch, tenant mismatch, stale/out-of-order event, unknown
 * payment) -- `.claude/rules/payments.md`'s "do not resolve a mismatch by
 * trusting the webhook amount ... flag for manual review" and this ticket's
 * explicit "acknowledge the webhook (2xx) after flagging, since retrying
 * won't fix a genuine mismatch" guidance. Only a genuinely unexpected error
 * (e.g. the database being unreachable) propagates, so the caller route can
 * return a 5xx and let Stripe legitimately retry.
 */

export interface OrderRecord {
  id: string;
  tenantId: string;
  status: string;
  totalCents: number;
  currency: string;
}

export interface PaymentRecord {
  id: string;
  tenantId: string;
  orderId: string;
  stripeCheckoutSessionId: string | null;
  stripePaymentIntentId: string | null;
  stripeAccountId: string | null;
  chargeModel: ChargeModel | null;
  amountCents: number;
  currency: string;
  status: string;
}

/**
 * Issue #204: a failed lookup (database unreachable, timeout, ...) is NOT the
 * same as "no such row". Treating it as "not found" made the handler return
 * normally, the route marked the event processed, and Stripe never retried,
 * leaving a paid order stuck in `awaiting_payment`. Every lookup therefore
 * throws on `error` (the route answers 5xx and leaves the event reclaimable)
 * and returns `null` only for a row that genuinely does not exist.
 */
function lookupError(table: string, error: { message?: string }): Error {
  return new Error(
    `[payments-webhook] ${table} lookup failed: ${error.message ?? "unknown error"}`,
  );
}

export async function fetchOrder(
  admin: SupabaseClient,
  orderId: string,
): Promise<OrderRecord | null> {
  const { data, error } = await admin
    .from("orders")
    .select("id, tenant_id, status, total_cents, currency")
    .eq("id", orderId)
    .maybeSingle<{
      id: string;
      tenant_id: string;
      status: string;
      total_cents: number;
      currency: string;
    }>();

  if (error) {
    throw lookupError("orders", error);
  }
  if (!data) {
    return null;
  }

  return {
    id: data.id,
    tenantId: data.tenant_id,
    status: data.status,
    totalCents: data.total_cents,
    currency: data.currency,
  };
}

function mapPaymentRow(data: {
  id: string;
  tenant_id: string;
  order_id: string;
  stripe_checkout_session_id: string;
  stripe_payment_intent_id: string | null;
  stripe_account_id: string;
  charge_model: ChargeModel;
  amount_cents: number;
  currency: string;
  status: string;
}): PaymentRecord {
  return {
    id: data.id,
    tenantId: data.tenant_id,
    orderId: data.order_id,
    stripeCheckoutSessionId: data.stripe_checkout_session_id,
    stripePaymentIntentId: data.stripe_payment_intent_id,
    stripeAccountId: data.stripe_account_id,
    chargeModel: data.charge_model,
    amountCents: data.amount_cents,
    currency: data.currency,
    status: data.status,
  };
}

async function fetchPaymentByCheckoutSessionId(
  admin: SupabaseClient,
  stripeCheckoutSessionId: string,
): Promise<PaymentRecord | null> {
  // `stripe_checkout_session_id` is UNIQUE (migration 20260808140000), so
  // `maybeSingle()` can never see more than one row here.
  const { data, error } = await admin
    .from("payments")
    .select(
      "id, tenant_id, order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_account_id, charge_model, amount_cents, currency, status",
    )
    .eq("stripe_checkout_session_id", stripeCheckoutSessionId)
    .maybeSingle();

  if (error) {
    throw lookupError("payments", error);
  }
  if (!data) {
    return null;
  }

  return mapPaymentRow(data);
}

export async function fetchPaymentByPaymentIntentId(
  admin: SupabaseClient,
  stripePaymentIntentId: string,
): Promise<PaymentRecord | null> {
  const { data, error } = await admin
    .from("payments")
    .select(
      "id, tenant_id, order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_account_id, charge_model, amount_cents, currency, status",
    )
    .eq("stripe_payment_intent_id", stripePaymentIntentId)
    // Unlike the session id, `stripe_payment_intent_id` has no unique
    // constraint. A bare `maybeSingle()` would fail on every redelivery if
    // two rows ever matched (issue #209), so take the newest one, with the id
    // as tie-breaker.
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw lookupError("payments", error);
  }
  if (!data) {
    return null;
  }

  return mapPaymentRow(data);
}

async function fetchTenantStripeAccountId(
  admin: SupabaseClient,
  tenantId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from("payment_accounts")
    .select("stripe_account_id")
    .eq("tenant_id", tenantId)
    .maybeSingle<{ stripe_account_id: string }>();

  // A failed lookup must not be read as "tenant has no account": that would
  // silently skip the connected-account cross-check below.
  if (error) {
    throw lookupError("payment_accounts", error);
  }

  return data?.stripe_account_id ?? null;
}

/**
 * Cross-checks tenant identity from at least two independent sources rather
 * than trusting any single one (`.claude/rules/payments.md`/ADR-0002: "never
 * assume a 1:1 platform-account-to-tenant mapping ... do not guess which
 * value is right"):
 *
 * - The `payments` row itself (our own record, written only once the
 *   tenant's Connect account was verified charge-ready at session-creation
 *   time by `ensure_payment_matches_order()`).
 * - The tenant's *current* `payment_accounts.stripe_account_id` (in case the
 *   account was rotated since the payment was created).
 * - The raw event's own connected-account reference (`event.account`), when
 *   Stripe populates it.
 * - The Checkout Session's `metadata.tenant_id`/`metadata.order_id`
 *   (attached by our own server at session-creation time, ticket #24).
 *
 * Returns `false` (and the caller must flag + refuse to process) if any
 * present source disagrees with the `payments` row.
 */
function tenantIdentityIsConsistent(params: {
  payment: PaymentRecord;
  tenantStripeAccountId: string | null;
  eventAccount: string | null | undefined;
  metadataTenantId: string | null | undefined;
  metadataOrderId: string | null | undefined;
}): boolean {
  const { payment, tenantStripeAccountId, eventAccount, metadataTenantId, metadataOrderId } =
    params;

  if (tenantStripeAccountId !== null && tenantStripeAccountId !== payment.stripeAccountId) {
    return false;
  }

  if (payment.chargeModel === "direct") {
    if (!tenantStripeAccountId || eventAccount !== payment.stripeAccountId) return false;
  } else if (payment.chargeModel !== "destination" || eventAccount != null) {
    return false;
  }

  if (metadataTenantId != null && metadataTenantId !== payment.tenantId) {
    return false;
  }

  if (metadataOrderId != null && metadataOrderId !== payment.orderId) {
    return false;
  }

  return true;
}

export async function flagPaymentForReview(
  admin: SupabaseClient,
  payment: PaymentRecord,
  action:
    | "payment_amount_mismatch_flagged"
    | "payment_webhook_tenant_mismatch_flagged"
    | "payment_after_order_cancelled_flagged",
  metadata: Record<string, unknown>,
): Promise<void> {
  const { error: flagError } = await admin
    .from("payments")
    .update({ status: "flagged_for_review" })
    .eq("id", payment.id);

  // If the flag itself could not be written, the event must stay
  // reclaimable: acknowledging it would lose the only trace that this
  // payment needs manual review.
  if (flagError) {
    throw new Error(
      `[payments-webhook] failed to flag payment ${payment.id} for review: ${flagError.message}`,
    );
  }

  await recordOrderAuditEvent(admin, {
    tenantId: payment.tenantId,
    action,
    targetType: "order",
    targetId: payment.orderId,
    metadata,
  });
}

export async function markOrderReceived(
  admin: SupabaseClient,
  params: {
    order: OrderRecord;
    payment: PaymentRecord;
    stripeEventId: string;
    stripePaymentIntentId: string | null;
    customerEmail: string | null;
    auditMetadata?: Record<string, unknown>;
  },
): Promise<void> {
  const { order, payment, stripeEventId, stripePaymentIntentId, customerEmail } = params;

  // Issue #90: the order's received transition and the payment's paid
  // transition happen atomically in one RPC call, not as two separate
  // round trips -- a crash between them could previously leave an order
  // "received" with its payment still "pending" (permanently non-refundable
  // through the normal UI). See the migration for the full rationale.
  const { data: applied, error: rpcError } = await admin.rpc("mark_order_received_and_paid", {
    p_tenant_id: order.tenantId,
    p_order_id: order.id,
    p_payment_id: payment.id,
    p_stripe_payment_intent_id: stripePaymentIntentId ?? payment.stripePaymentIntentId,
  });

  if (rpcError) {
    // An unexpected DB failure (not the graceful race case below, which the
    // RPC signals via `applied === false` instead of an error) -- propagate
    // so the webhook route returns a 5xx and Stripe retries.
    throw new Error(
      `mark_order_received_and_paid failed for order ${order.id}: ${rpcError.message}`,
    );
  }

  if (!applied) {
    // The state-machine/from-status guard (validate_order_status_event(),
    // ticket #21) is the actual authoritative enforcement point -- the RPC
    // caught its rejection (e.g. a race where the order moved on between our
    // read and this call) and returned false rather than throwing: log and
    // acknowledge without marking the payment paid.
    console.error(
      "[payments-webhook] mark_order_received_and_paid declined (order status already moved on) for order",
      order.id,
    );
    return;
  }

  await recordOrderAuditEvent(admin, {
    tenantId: order.tenantId,
    action: "payment_confirmed",
    targetType: "order",
    targetId: order.id,
    metadata: params.auditMetadata ?? {
      stripeEventId,
      stripeCheckoutSessionId: payment.stripeCheckoutSessionId,
    },
  });

  // Ticket #40: fire the order-confirmation email only AFTER the order's
  // `received` transition and the payment/audit rows above are already
  // durably committed -- `sendOrderConfirmationEmail` itself never throws
  // (see that module's header), and the extra try/catch here is deliberate
  // defense-in-depth so a defect introduced there in the future can still
  // never affect this webhook's own success response to Stripe (acceptance
  // criterion 2, `.claude/rules/payments.md`).
  try {
    await sendOrderConfirmationEmail(admin, {
      tenantId: order.tenantId,
      orderId: order.id,
      recipientEmail: customerEmail,
    });
  } catch (error) {
    console.error(
      "[payments-webhook] order confirmation email threw unexpectedly (ignored)",
      order.id,
      error,
    );
  }
}

type PaymentFailureReason = "payment_failed" | "checkout_session_expired";

/**
 * Closes a still-`pending` payment of a cancelled order and writes the audit
 * event. The `status = 'pending'` filter means a `paid` or
 * `flagged_for_review` payment is never overwritten, whatever this handler
 * read earlier. Throws on a failed write so the event stays reclaimable.
 */
export async function closePendingPayment(
  admin: SupabaseClient,
  params: {
    order: OrderRecord;
    payment: PaymentRecord;
    stripeEventId: string;
    reason: PaymentFailureReason;
    /** Replaces the default `{ stripeEventId }` audit metadata (Mollie). */
    auditMetadata?: Record<string, unknown>;
  },
): Promise<void> {
  const { order, payment, stripeEventId, reason } = params;

  const { error } = await admin
    .from("payments")
    .update({ status: reason === "checkout_session_expired" ? "cancelled" : "failed" })
    .eq("id", payment.id)
    .eq("status", "pending");

  if (error) {
    throw new Error(
      `[payments-webhook] failed to close payment ${payment.id} of cancelled order ${order.id}: ${error.message}`,
    );
  }

  await recordOrderAuditEvent(admin, {
    tenantId: order.tenantId,
    action: reason === "checkout_session_expired" ? "payment_session_expired" : "payment_failed",
    targetType: "order",
    targetId: order.id,
    metadata: params.auditMetadata ?? { stripeEventId },
  });
}

/**
 * Cancels the order, then closes its payment (issue #209). Both writes throw on
 * failure, and a redelivery converges:
 *
 * - Cancellation insert failed: the order is still `awaiting_payment` (or has
 *   moved on by itself), so the retry re-reads it and decides again.
 * - Payment update failed: the order is already `cancelled`, so
 *   `handleFailureForSettledOrder` closes the leftover `pending` payment.
 *
 * The order is deliberately cancelled first: closing the payment first would
 * open a window in which a concurrent successful checkout marks the order
 * `received` while its payment already reads `failed`.
 */
export async function markOrderCancelledForPaymentFailure(
  admin: SupabaseClient,
  params: {
    order: OrderRecord;
    payment: PaymentRecord;
    stripeEventId: string;
    reason: PaymentFailureReason;
    /** Replaces the default `{ stripeEventId }` audit metadata (Mollie). */
    auditMetadata?: Record<string, unknown>;
  },
): Promise<void> {
  const { order } = params;

  const { error: eventError } = await admin.from("order_status_events").insert({
    tenant_id: order.tenantId,
    order_id: order.id,
    from_status: "awaiting_payment",
    to_status: "cancelled",
  });

  if (eventError) {
    throw new Error(
      `[payments-webhook] failed to record cancellation of order ${order.id}: ${eventError.message}`,
    );
  }

  await closePendingPayment(admin, params);
}

/** Entry point of both failure events once the tenant identity is verified. */
async function handlePaymentFailure(
  admin: SupabaseClient,
  params: {
    order: OrderRecord;
    payment: PaymentRecord;
    stripeEventId: string;
    reason: PaymentFailureReason;
  },
): Promise<void> {
  if (params.order.status === "awaiting_payment") {
    await markOrderCancelledForPaymentFailure(admin, params);
    return;
  }

  // Redelivery after a partial failure (or an order cancelled by the timeout
  // sweep): the payment is still open although the order is cancelled.
  if (params.order.status === "cancelled" && params.payment.status === "pending") {
    await closePendingPayment(admin, params);
  }

  // Anything else is stale (e.g. the order was paid in the meantime).
}

async function handleCheckoutSessionCompleted(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  const session = event.data.object as Stripe.Checkout.Session;

  const payment = await fetchPaymentByCheckoutSessionId(admin, session.id);
  if (!payment) {
    console.error("[payments-webhook] no payments row found for checkout session", session.id);
    return;
  }

  const order = await fetchOrder(admin, payment.orderId);
  if (!order || order.tenantId !== payment.tenantId) {
    console.error("[payments-webhook] order not found or tenant mismatch for payment", payment.id);
    return;
  }

  const tenantStripeAccountId = await fetchTenantStripeAccountId(admin, payment.tenantId);
  const metadataTenantId =
    typeof session.metadata?.tenant_id === "string" ? session.metadata.tenant_id : null;
  const metadataOrderId =
    typeof session.metadata?.order_id === "string" ? session.metadata.order_id : null;

  if (
    (payment.chargeModel === "direct" && (!metadataTenantId || !metadataOrderId)) ||
    !tenantIdentityIsConsistent({
      payment,
      tenantStripeAccountId,
      eventAccount: event.account ?? null,
      metadataTenantId,
      metadataOrderId,
    })
  ) {
    await flagPaymentForReview(admin, payment, "payment_webhook_tenant_mismatch_flagged", {
      stripeEventId: event.id,
      stripeCheckoutSessionId: session.id,
    });
    return;
  }

  if (order.status !== "awaiting_payment") {
    // Issue #88: if the order was cancelled (e.g. by the awaiting-payment
    // timeout sweep) and Stripe is now telling us the guest paid anyway --
    // most likely a race between the sweep and a Stripe Checkout Session
    // that hadn't yet expired -- this must NEVER be silently ignored: money
    // was actually taken for an order that will never be fulfilled. Flag the
    // payment for manual reconciliation/refund review, the same mechanism
    // already used for amount/tenant mismatches above. `createCheckoutSessionForOrder`
    // additionally sets Stripe's own `expires_at` to line up with the
    // sweep's timeout so this race is rare in practice; this is the safety
    // net for whatever remains (e.g. the up-to-5-minute gap between sweep
    // runs). A full automatic-refund workflow for this edge case is a
    // worthwhile follow-up ticket, not built here.
    if (order.status === "cancelled" && session.payment_status === "paid") {
      console.error(
        "[payments-webhook] checkout.session.completed paid AFTER order already cancelled -- flagged for review",
        order.id,
      );
      await flagPaymentForReview(admin, payment, "payment_after_order_cancelled_flagged", {
        stripeEventId: event.id,
        stripeCheckoutSessionId: session.id,
        orderStatus: order.status,
      });
      return;
    }

    // Stale/out-of-order delivery: the order already moved on (paid by an
    // earlier delivery of this same event, or already cancelled/expired).
    // Never re-derive state from a delayed event -- the state machine has
    // already spoken.
    console.warn(
      "[payments-webhook] ignoring checkout.session.completed for order not in awaiting_payment",
      order.id,
      order.status,
    );
    return;
  }

  if (session.payment_status !== "paid") {
    // Not paid (yet). Delayed methods are excluded at session creation; should
    // one still occur, checkout.session.async_payment_succeeded/failed below
    // resolve it.
    return;
  }

  const eventAmountCents = session.amount_total;
  const eventCurrency = session.currency?.toUpperCase() ?? null;

  if (
    eventAmountCents !== order.totalCents ||
    eventCurrency !== order.currency ||
    eventAmountCents !== payment.amountCents ||
    eventCurrency !== payment.currency
  ) {
    await flagPaymentForReview(admin, payment, "payment_amount_mismatch_flagged", {
      stripeEventId: event.id,
      stripeCheckoutSessionId: session.id,
      eventAmountCents,
      eventCurrency,
      orderTotalCents: order.totalCents,
      orderCurrency: order.currency,
    });
    return;
  }

  await markOrderReceived(admin, {
    order,
    payment,
    stripeEventId: event.id,
    stripePaymentIntentId:
      typeof session.payment_intent === "string" ? session.payment_intent : null,
    // Stripe's hosted Checkout page always collects an email address from
    // the customer during payment -- there is no `customer_email` column on
    // `orders` to persist this (ticket #40's explicit "don't invent new
    // order fields" guidance), so it's read directly off the completed
    // session here, once, at the moment the confirmation email is sent.
    customerEmail: session.customer_details?.email ?? session.customer_email ?? null,
  });
}

/**
 * `checkout.session.expired` and `checkout.session.async_payment_failed`: the
 * session will never be paid.
 */
async function handleCheckoutSessionNotPaid(
  admin: SupabaseClient,
  event: Stripe.Event,
  reason: PaymentFailureReason,
): Promise<void> {
  const session = event.data.object as Stripe.Checkout.Session;

  const payment = await fetchPaymentByCheckoutSessionId(admin, session.id);
  if (!payment) {
    console.error("[payments-webhook] no payments row found for unpaid session", session.id);
    return;
  }

  const order = await fetchOrder(admin, payment.orderId);
  if (!order || order.tenantId !== payment.tenantId) {
    console.error("[payments-webhook] order not found or tenant mismatch for payment", payment.id);
    return;
  }

  const tenantStripeAccountId = await fetchTenantStripeAccountId(admin, payment.tenantId);
  const metadataTenantId =
    typeof session.metadata?.tenant_id === "string" ? session.metadata.tenant_id : null;
  const metadataOrderId =
    typeof session.metadata?.order_id === "string" ? session.metadata.order_id : null;

  if (
    (payment.chargeModel === "direct" && (!metadataTenantId || !metadataOrderId)) ||
    !tenantIdentityIsConsistent({
      payment,
      tenantStripeAccountId,
      eventAccount: event.account ?? null,
      metadataTenantId,
      metadataOrderId,
    })
  ) {
    await flagPaymentForReview(admin, payment, "payment_webhook_tenant_mismatch_flagged", {
      stripeEventId: event.id,
      stripeCheckoutSessionId: session.id,
    });
    return;
  }

  await handlePaymentFailure(admin, {
    order,
    payment,
    stripeEventId: event.id,
    reason,
  });
}

async function handlePaymentIntentPaymentFailed(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  const paymentIntent = event.data.object as Stripe.PaymentIntent;

  const payment = await fetchPaymentByPaymentIntentId(admin, paymentIntent.id);
  if (!payment) {
    console.error("[payments-webhook] no payments row found for payment intent", paymentIntent.id);
    return;
  }

  const order = await fetchOrder(admin, payment.orderId);
  if (!order || order.tenantId !== payment.tenantId) {
    console.error("[payments-webhook] order not found or tenant mismatch for payment", payment.id);
    return;
  }

  const tenantStripeAccountId = await fetchTenantStripeAccountId(admin, payment.tenantId);

  if (
    !tenantIdentityIsConsistent({
      payment,
      tenantStripeAccountId,
      eventAccount: event.account ?? null,
      metadataTenantId: null,
      metadataOrderId: null,
    })
  ) {
    await flagPaymentForReview(admin, payment, "payment_webhook_tenant_mismatch_flagged", {
      stripeEventId: event.id,
      stripePaymentIntentId: paymentIntent.id,
    });
    return;
  }

  await handlePaymentFailure(admin, {
    order,
    payment,
    stripeEventId: event.id,
    reason: "payment_failed",
  });
}

/**
 * Processes one already signature-verified, not-yet-deduplicated-by-caller
 * Stripe payment event. The caller (`route.ts`) is responsible for
 * signature verification and the `payment_webhook_events` dedup insert --
 * this function is only ever invoked once per genuinely new event ID.
 */
export async function handleStripePaymentWebhookEvent(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed":
      await handleCheckoutSessionCompleted(admin, event);
      return;
    case "checkout.session.async_payment_succeeded":
      // Same verified path: it settles only a still-awaiting order whose
      // identity and amount match, and flags a payment for a cancelled order
      // (with an audit entry) for manual review.
      await handleCheckoutSessionCompleted(admin, event);
      return;
    case "checkout.session.expired":
      await handleCheckoutSessionNotPaid(admin, event, "checkout_session_expired");
      return;
    case "checkout.session.async_payment_failed":
      await handleCheckoutSessionNotPaid(admin, event, "payment_failed");
      return;
    case "payment_intent.payment_failed":
      await handlePaymentIntentPaymentFailed(admin, event);
      return;
    default:
      // Unhandled event types are acknowledged (route returns 200) but
      // otherwise ignored -- Stripe's webhook endpoint configuration should
      // only forward the event types this handler understands, but a
      // future dashboard misconfiguration must never crash the endpoint.
      return;
  }
}

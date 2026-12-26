import type Stripe from "stripe";
import { getMolliePayment, requireMollieCheckoutUrl } from "@/lib/mollie/client";
import { getMollieAccessForTenant } from "@/lib/mollie/tokens";
import { createStripeClient } from "@/lib/stripe/client";
import { stripeScope, type StripeChargeScope } from "@/lib/stripe/charge-model";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { recordOrderAuditEvent } from "@/lib/audit/record-order-audit-event";
import {
  AWAITING_PAYMENT_TIMEOUT_MINUTES,
  CHECKOUT_EXPIRY_SAFETY_MARGIN_SECONDS,
  PaymentAccountNotReadyError,
  STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS,
  type CreateCheckoutSessionInput,
  type CreateCheckoutSessionResult,
  type OrderPaymentSnapshot,
} from "./types";

/**
 * Reads the tenant's Stripe Connect readiness (ticket #23's
 * `payment_accounts`, ADR-0002). Used both *before* order creation
 * (`apps/web/src/app/r/[slug]/checkout/actions.ts` -- reject checkout early
 * rather than create an unpayable order) and again immediately before
 * payment creation below -- the DB-level `ensure_payment_matches_order()`
 * trigger (see the payments migration) re-checks this a third,
 * unbypassable time on INSERT.
 */
export async function isTenantChargeReady(tenantId: string): Promise<boolean> {
  const admin = createSupabaseAdminClient();
  const { data } = await admin
    .from("payment_accounts")
    .select("stripe_account_id, charges_enabled")
    .eq("tenant_id", tenantId)
    .maybeSingle<{ stripe_account_id: string; charges_enabled: boolean }>();

  return Boolean(data?.charges_enabled && data.stripe_account_id);
}

async function fetchChargeReadyAccount(tenantId: string): Promise<StripeChargeScope> {
  const admin = createSupabaseAdminClient();
  const { data } = await admin
    .from("payment_accounts")
    .select("stripe_account_id, charges_enabled, charge_model")
    .eq("tenant_id", tenantId)
    .maybeSingle<StripeChargeScope & { charges_enabled: boolean }>();

  if (!data?.charges_enabled || !data.stripe_account_id) {
    throw new PaymentAccountNotReadyError();
  }

  return data;
}

/**
 * Re-reads the order's own immutable, server-calculated snapshot
 * (`orders.total_cents`/`orders.currency`, guarded against drift by
 * `guard_orders_payment_fields_change()` since the moment
 * `create_order_from_cart()` created it) directly from the database --
 * never the caller's in-memory copy of that same value. This IS the
 * "serverseitige Neuberechnung unmittelbar vor Zahlungserstellung"
 * acceptance criterion: because the order's total is fixed and guarded at
 * creation time, re-deriving it fresh from that immutable row at
 * payment-creation time is equivalent to recalculating it, without
 * inventing a second, parallel total-calculation path that could drift from
 * the order's own guarded total (see the payments migration's header for
 * the same rationale, enforced a second time at the DB layer).
 */
export async function fetchOrderPaymentSnapshot(
  tenantId: string,
  orderId: string,
): Promise<OrderPaymentSnapshot> {
  const admin = createSupabaseAdminClient();
  const { data, error } = await admin
    .from("orders")
    .select("id, tenant_id, status, total_cents, currency")
    .eq("id", orderId)
    .eq("tenant_id", tenantId)
    .maybeSingle<{
      id: string;
      tenant_id: string;
      status: string;
      total_cents: number;
      currency: string;
    }>();

  if (error || !data) {
    throw new Error("Order not found for payment creation.");
  }

  return {
    orderId: data.id,
    tenantId: data.tenant_id,
    status: data.status,
    totalCents: data.total_cents,
    currency: data.currency,
  };
}

/**
 * Methods that confirm later (bank debits, transfers, vouchers). An order waits
 * at most 30 minutes, so Checkout must only offer methods that confirm
 * immediately (ADR-0005). Cards (including Apple Pay and Google Pay), Link and
 * Klarna stay available. Exclusion instead of an allow list, so a method the
 * restaurant has not activated can never make session creation fail.
 */
export const DELAYED_PAYMENT_METHOD_TYPES: Stripe.Checkout.SessionCreateParams.ExcludedPaymentMethodType[] =
  [
    "acss_debit",
    "au_becs_debit",
    "bacs_debit",
    "boleto",
    "customer_balance",
    "konbini",
    "multibanco",
    "nz_bank_account",
    "oxxo",
    "pay_by_bank",
    "payto",
    "sepa_debit",
    "sofort",
    "us_bank_account",
  ];

/** Stripe's hard limit for `product_data.description` is 500 characters. */
const MAX_PRODUCT_DESCRIPTION_LENGTH = 400;
/** Stripe caps `product_data.name` at 250 characters; leave room for the prefix. */
const MAX_TENANT_NAME_LENGTH = 200;

/**
 * Human-readable label for the single Stripe line item: product name
 * "Bestellung bei <Restaurantname>" and a one-line item summary as the
 * description. Purely presentational -- the charged amount always comes from
 * the order's own guarded `total_cents`. Best effort: if the tenant name or
 * the items cannot be read, falls back to a generic name rather than
 * blocking the payment.
 */
async function fetchOrderLineItemLabel(
  tenantId: string,
  orderId: string,
): Promise<{ name: string; description?: string }> {
  try {
    const admin = createSupabaseAdminClient();
    const [tenantResult, itemsResult] = await Promise.all([
      admin.from("tenants").select("name").eq("id", tenantId).maybeSingle<{ name: string }>(),
      admin
        .from("order_items")
        .select("dish_name_snapshot, quantity")
        .eq("order_id", orderId)
        .eq("tenant_id", tenantId)
        .returns<Array<{ dish_name_snapshot: string; quantity: number }>>(),
    ]);

    const tenantName = tenantResult.data?.name?.trim();
    const name = tenantName
      ? `Bestellung bei ${tenantName.slice(0, MAX_TENANT_NAME_LENGTH)}`
      : "Bestellung";

    const summary = (itemsResult.data ?? [])
      .map((item) => `${item.quantity}× ${item.dish_name_snapshot}`)
      .join(", ");
    const description =
      summary.length > MAX_PRODUCT_DESCRIPTION_LENGTH
        ? `${summary.slice(0, MAX_PRODUCT_DESCRIPTION_LENGTH - 1)}…`
        : summary;

    return description ? { name, description } : { name };
  } catch {
    return { name: "Bestellung" };
  }
}

/**
 * Creates (or idempotently re-returns) a Stripe-hosted Checkout Session for
 * an order that was just created in `awaiting_payment` status, and persists
 * a `payments` row.
 *
 * - Direct charge on the restaurant account (#238) or legacy platform
 *   destination charge. Never combine both routing mechanisms.
 * - No custom card form: `mode: 'payment'` with Stripe's own hosted
 *   Checkout page -- this module never collects or sees raw card data.
 * - Idempotent retry: the `Idempotency-Key` sent to Stripe is derived
 *   solely from the order's own unique, immutable id, so a retried call for
 *   the same order (double-submit, Server Action retry) is answered by
 *   Stripe with the *same* Checkout Session object rather than creating a
 *   second one (`.claude/rules/backend-api.md` "idempotency keys for any
 *   endpoint that can be safely retried (payment creation ...)"). The
 *   `payments.stripe_checkout_session_id` unique constraint is a second,
 *   DB-level belt-and-suspenders guard against ever recording two rows for
 *   the same Stripe session.
 * - This function never marks the order (or the payment row) "paid" -- see
 *   `types.ts`/the payments migration header. Only ticket #25's
 *   signature-verified webhook does that.
 */
export async function createCheckoutSessionForOrder(
  input: CreateCheckoutSessionInput,
): Promise<CreateCheckoutSessionResult> {
  const order = await fetchOrderPaymentSnapshot(input.tenantId, input.orderId);

  if (order.status !== "awaiting_payment") {
    throw new Error("This order is not awaiting payment.");
  }

  const account = await fetchChargeReadyAccount(input.tenantId);
  const scope = stripeScope(account);

  const label = await fetchOrderLineItemLabel(input.tenantId, input.orderId);

  const stripe = createStripeClient();
  const origin = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
  const orderStatusUrl = `${origin}/r/${input.tenantSlug}/orders/${input.guestAccessToken}`;

  const sessionParams: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    excluded_payment_method_types: DELAYED_PAYMENT_METHOD_TYPES,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: order.currency.toLowerCase(),
          unit_amount: order.totalCents,
          product_data: {
            name: label.name,
            ...(label.description ? { description: label.description } : {}),
          },
        },
      },
    ],
    ...(account.charge_model === "destination" && {
      payment_intent_data: {
        on_behalf_of: account.stripe_account_id,
        transfer_data: { destination: account.stripe_account_id },
      },
    }),
    // Reaching success_url is never proof of payment
    // (.claude/rules/payments.md) -- both success and cancel return the
    // guest to the same order-status page, which only ever reflects the
    // order's actual, webhook-driven status.
    success_url: `${orderStatusUrl}?checkout=success`,
    cancel_url: `${orderStatusUrl}?checkout=cancelled`,
    metadata: {
      tenant_id: input.tenantId,
      order_id: input.orderId,
    },
    // Issue #88: without this, Stripe defaults an unpaid Checkout Session to
    // stay payable for 24 hours -- long after the awaiting-payment timeout
    // sweep has already cancelled the underlying order (default 30 minutes,
    // see AWAITING_PAYMENT_TIMEOUT_MINUTES). Aligning Stripe's own expiry
    // with the sweep's timeout closes almost all of that window; the
    // webhook handler's `payment_after_order_cancelled_flagged` path is the
    // remaining safety net for the sweep's own cron interval.
    //
    // Stripe requires `expires_at` to be at least 30 minutes in the future
    // *when Stripe processes the request*, not when this line ran -- an
    // exact `Date.now() + 30*60` computed here, with zero margin, risks
    // landing under that floor once real network latency is accounted for,
    // producing a hard `invalid_request_error` in production (mocked
    // Stripe client in tests, so CI can never catch this). Clamp the
    // timeout-derived seconds to Stripe's own floor and add a fixed safety
    // margin on top.
    expires_at:
      Math.floor(Date.now() / 1000) +
      Math.max(AWAITING_PAYMENT_TIMEOUT_MINUTES * 60, STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS) +
      CHECKOUT_EXPIRY_SAFETY_MARGIN_SECONDS,
  };

  const session = await stripe.checkout.sessions.create(sessionParams, {
    ...scope,
    idempotencyKey: `checkout-session:${input.orderId}`,
  });

  if (!session.url) {
    throw new Error("Stripe did not return a hosted checkout URL.");
  }

  const admin = createSupabaseAdminClient();
  const { error: insertError } = await admin.from("payments").insert({
    tenant_id: input.tenantId,
    order_id: input.orderId,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent_id:
      typeof session.payment_intent === "string" ? session.payment_intent : null,
    stripe_account_id: account.stripe_account_id,
    charge_model: account.charge_model,
    amount_cents: order.totalCents,
    currency: order.currency,
  });

  // A unique-violation here means Stripe answered an idempotent retry with
  // the identical session id we already recorded -- expected, not an error;
  // any other insert error (e.g. the DB-level ensure_payment_matches_order()
  // guard rejecting a mismatch) must surface, since it means something is
  // wrong with the payment we just asked Stripe to create.
  if (insertError && insertError.code !== "23505") {
    throw new Error("Failed to record the payment session.");
  }

  await recordOrderAuditEvent(admin, {
    tenantId: input.tenantId,
    action: "payment_started",
    targetType: "order",
    targetId: input.orderId,
    metadata: { stripeCheckoutSessionId: session.id },
  });

  return { checkoutUrl: session.url };
}

type ResumeCheckoutResult =
  { kind: "open"; checkoutUrl: string } | { kind: "complete" } | { kind: "expired" };

/** Mollie counterpart of the reuse-only rule: read the recorded payment, never create one. */
async function resumeMolliePayment(
  admin: ReturnType<typeof createSupabaseAdminClient>,
  tenantId: string,
  molliePaymentId: string,
): Promise<ResumeCheckoutResult> {
  const { accessToken } = await getMollieAccessForTenant(admin, tenantId);
  const payment = await getMolliePayment(accessToken, molliePaymentId);

  if (payment.mode !== "test") {
    throw new Error("Refusing to resume a Mollie payment outside test mode.");
  }
  if (payment.status === "open" && payment.checkoutUrl) {
    return { kind: "open", checkoutUrl: requireMollieCheckoutUrl(payment.checkoutUrl) };
  }
  if (["paid", "authorized", "pending"].includes(payment.status)) {
    return { kind: "complete" };
  }
  return { kind: "expired" };
}

/**
 * "Erneut bezahlen": REUSE ONLY. Looks up the order's latest Stripe Checkout
 * Session (or Mollie payment, issue #195) and never creates a second one (a duplicate session could be paid
 * twice). `open` -> the Stripe URL to redirect to; `complete` -> payment is
 * being confirmed by the webhook (no redirect); `expired` (or no session was
 * ever recorded) -> the guest has to order again. If Stripe cannot be
 * reached, the retrieve error propagates so the caller can answer with a
 * retryable error -- nothing is created in that case either. Never marks
 * anything paid; only the verified webhook does.
 */
export async function resumeCheckoutSessionForOrder(
  input: CreateCheckoutSessionInput,
): Promise<ResumeCheckoutResult> {
  const order = await fetchOrderPaymentSnapshot(input.tenantId, input.orderId);

  if (order.status !== "awaiting_payment") {
    throw new Error("This order is not awaiting payment.");
  }

  const admin = createSupabaseAdminClient();
  const { data: payments, error } = await admin
    .from("payments")
    .select(
      "provider, mollie_payment_id, stripe_checkout_session_id, stripe_account_id, charge_model, created_at",
    )
    .eq("order_id", input.orderId)
    .eq("tenant_id", input.tenantId)
    .order("created_at", { ascending: false })
    .returns<
      Array<
        StripeChargeScope & {
          provider?: "stripe" | "mollie";
          mollie_payment_id?: string | null;
          stripe_checkout_session_id: string | null;
          created_at: string;
        }
      >
    >();

  if (error) throw new Error("Cannot look up the checkout session.");
  const latest = payments?.[0];
  if (latest?.provider === "mollie" && latest.mollie_payment_id) {
    return resumeMolliePayment(admin, input.tenantId, latest.mollie_payment_id);
  }
  if (!latest?.stripe_checkout_session_id) {
    return { kind: "expired" };
  }

  const session = await createStripeClient().checkout.sessions.retrieve(
    latest.stripe_checkout_session_id,
    {},
    stripeScope(latest),
  );

  if (session.status === "open" && session.url) {
    return { kind: "open", checkoutUrl: session.url };
  }
  if (session.status === "complete") {
    return { kind: "complete" };
  }
  return { kind: "expired" };
}

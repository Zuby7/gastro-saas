import type { SupabaseClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import { stripeScope, type StripeChargeScope } from "@/lib/stripe/charge-model";
import { createStripeClient } from "@/lib/stripe/client";
import { MollieApiError, createMollieRefund } from "@/lib/mollie/client";
import { MollieNotConnectedError, getMollieAccessForTenant } from "@/lib/mollie/tokens";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  mapMollieRefundStatus,
  mapStripeRefundStatus,
  type ProviderRefundStatus,
} from "./refund-status";
import { recordMenuAdminAuditEvent } from "@/lib/audit/record-menu-admin-audit-event";

/**
 * Refund issuing (ticket #26, risk:payment) -- `.claude/rules/payments.md`:
 * "Refunds require an explicit `payments.refund` permission, always go
 * through a server-side provider call, and always write an audit entry
 * (actor, amount, reason, provider reference, timestamp). A refund can
 * never exceed the paid amount."
 *
 * Two enforcement layers for `payments.refund`, matching this repo's
 * established tenant-isolation/RBAC standard:
 *   1. The caller (`apps/web/src/app/account/orders/[orderId]/actions.ts`)
 *      must already have called `requireTenantPermission(..., 'payments.refund')`
 *      before invoking this module -- this module does not re-derive the
 *      caller's session itself, it works entirely through the
 *      already-authenticated, RLS-scoped `supabase` client passed in.
 *   2. `refunds_insert_payments_refund`/`refunds_update_payments_refund`
 *      (see the refunds migration) independently re-check the same
 *      permission at the RLS layer -- a bug or bypass in (1) can never let
 *      an unauthorized session write a refund row.
 *
 * Never-exceed-paid-amount: this module never trusts a client-displayed
 * "remaining refundable amount" -- it always re-derives the payment's
 * current state from the database immediately before acting, and the
 * actual, race-proof enforcement is the DB-level
 * `ensure_refund_matches_payment_and_within_limit()` trigger (locks the
 * `payments` row for the duration of the INSERT, see the refunds
 * migration), not this application code. This module's own pre-check exists
 * only to produce a clear, translated error message before ever calling
 * Stripe -- the DB trigger is what actually closes the concurrent-request
 * race.
 *
 * Refund scope follows the payment's stored charge model (ADR-0005). Direct
 * charges are refunded on the restaurant's own account (`Stripe-Account`
 * header), without `reverse_transfer`. Legacy destination charges (ADR-0002)
 * are refunded on the platform account with `reverse_transfer: true`, which
 * claws back the funds already transferred to the connected account. Mollie
 * payments are refunded with the restaurant's OAuth token (ADR-0004).
 *
 * A created refund is not necessarily completed: the provider's status is
 * stored, an open refund stays `pending` (reserved, shown as in progress) and
 * is settled later by the Stripe refund events
 * (`refund-webhook-service.ts`) or by re-fetching from Mollie
 * (`mollie-refund-sync.ts`).
 *
 * Reason mapping: Stripe's own `reason` enum (`duplicate` | `fraudulent` |
 * `requested_by_customer`) is far too restrictive to represent a manager's
 * free-text explanation, so it is not force-fit -- this module always sends
 * `requested_by_customer` (the closest generic fit for a manager-initiated
 * refund) and carries the real, richer reason in both `refunds.reason` (our
 * own table) and Stripe's own `metadata.reason` (best-effort, for anyone
 * looking at the Stripe dashboard directly).
 *
 * Definitive vs. ambiguous Stripe failures (Opus epic-7 batch review finding
 * 1): if `stripe.refunds.create()` throws, this module distinguishes two
 * cases via the Stripe Node SDK's own error classes
 * (`isDefinitiveStripeFailure()` below):
 *   - DEFINITIVE (`StripeCardError` / `StripeInvalidRequestError` /
 *     `StripeAuthenticationError` / `StripePermissionError` /
 *     `StripeIdempotencyError`): Stripe synchronously rejected the request
 *     before it moved any money -- we KNOW for certain the refund did not
 *     happen. These are marked `failed`, which (per the refunds migration)
 *     releases the reserved amount for a genuine retry.
 *   - AMBIGUOUS (anything else -- `StripeConnectionError`, `StripeAPIError`,
 *     a bare network/timeout error, or any other unrecognized throw): the
 *     response was lost before we could confirm one way or the other. Stripe
 *     may well have processed the refund; if we marked this `failed` (as a
 *     naive implementation once did), the reserved amount would be released
 *     and a retry would mint a brand-new `refunds` row with a brand-new
 *     idempotency key (`refund:<new-row-id>`) -- which Stripe cannot
 *     recognize as a retry of the earlier attempt, so a genuinely-succeeded
 *     first attempt plus a retried second attempt would refund the money
 *     TWICE at Stripe while the database only ever shows one `succeeded`
 *     row. To prevent this, an ambiguous failure is marked `unconfirmed`
 *     (see the refunds migration's status check-constraint) instead of
 *     `failed`. `unconfirmed` still counts against the payment's remaining
 *     refundable amount (same as `pending`/`succeeded`) AND (epic-7 batch
 *     review cycle-2 fix) the DB trigger
 *     (`ensure_refund_matches_payment_and_within_limit`) now outright
 *     rejects any further refunds INSERT for the same payment while an
 *     `unconfirmed` row exists, regardless of remaining amount headroom --
 *     this application layer mirrors that with its own pre-check
 *     (`RefundAwaitingReconciliationError`) purely for a clear, translated
 *     message before ever calling Stripe; the DB trigger is what actually
 *     closes the race. Earlier revisions of this comment claimed a careless
 *     retry "cannot double-reserve, let alone double-refund" on the strength
 *     of the amount check alone -- that was false for a second, smaller
 *     partial-refund attempt, which the amount check alone would not have
 *     blocked; this explicit existence check is what makes the guarantee
 *     hold.
 *     `unconfirmed` is never retried automatically. A Stripe refund event
 *     carrying this row's `metadata.refund_id` resolves it; otherwise it is
 *     reconciled by hand, see `docs/operations/refund-reconciliation.md`.
 *
 * Request idempotency (issue #97, risk:payment): two rapid, identical
 * double-clicks of the same partial-refund submission previously each
 * individually passed the never-exceed-paid-amount check (as long as both
 * fit under the remaining headroom) and so created two independent refunds
 * for one intended user action -- only the client-side disabled button
 * guarded against this, which cannot close the race between two requests
 * both already in flight before the disabled state took effect. The caller
 * (`.../actions.ts`) now generates one client-side request token
 * (`crypto.randomUUID()`) per submission attempt and passes it through as
 * `requestToken`; this module writes it into `refunds.request_token`, which
 * is unique per `payment_id` (see the refunds-request-idempotency
 * migration) -- a repeat INSERT with the same token for the same payment is
 * rejected by the database (`DuplicateRefundRequestError`) before ever
 * calling Stripe.
 *
 * Finalization lockdown (issue #93): `authenticated` has no UPDATE on
 * `refunds`. Status changes go only through the service_role RPCs
 * `finalize_refund()` (no provider refund id) and `apply_refund_status()`
 * (idempotent, forward-only), called here through the admin client.
 */

/**
 * Distinguishes a DEFINITIVE Stripe failure (Stripe synchronously rejected
 * the request -- the refund is known NOT to have happened at Stripe) from an
 * AMBIGUOUS one (the response was lost -- e.g. network timeout/connection
 * reset -- and Stripe may or may not have actually processed the refund).
 * See the module header for why this distinction matters.
 */
export function isDefinitiveStripeFailure(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeCardError ||
    error instanceof Stripe.errors.StripeInvalidRequestError ||
    error instanceof Stripe.errors.StripeAuthenticationError ||
    error instanceof Stripe.errors.StripePermissionError ||
    error instanceof Stripe.errors.StripeIdempotencyError ||
    // A 429 means Stripe synchronously rejected the request before doing
    // anything with it (definitive, like the other 4xx classes above) --
    // unlike a connection/timeout error, there is no ambiguity about
    // whether money moved (epic-7 batch review cycle-2 SHOULD-fix; this was
    // previously miscategorized as ambiguous alongside genuine
    // connection/timeout failures).
    error instanceof Stripe.errors.StripeRateLimitError
  );
}

export class PaymentNotRefundableError extends Error {
  constructor(message = "Für diese Bestellung liegt keine bezahlte Zahlung vor.") {
    super(message);
    this.name = "PaymentNotRefundableError";
  }
}

export class RefundExceedsRemainingAmountError extends Error {
  constructor(message = "Der Rückerstattungsbetrag übersteigt den bereits bezahlten Betrag.") {
    super(message);
    this.name = "RefundExceedsRemainingAmountError";
  }
}

export class RefundAccountDisconnectedError extends Error {
  constructor(
    message = "Diese Zahlung lief über ein Stripe-Konto, das nicht mehr mit dieser Anwendung verbunden ist. Bitte erstatten Sie den Betrag direkt in Ihrem eigenen Stripe-Dashboard. Diese Erstattung wird hier nicht angezeigt.",
  ) {
    super(message);
    this.name = "RefundAccountDisconnectedError";
  }
}

export class RefundInvalidAmountError extends Error {
  constructor(message = "Der Rückerstattungsbetrag muss größer als 0 sein.") {
    super(message);
    this.name = "RefundInvalidAmountError";
  }
}

export class RefundAwaitingReconciliationError extends Error {
  constructor(
    message = "Für diese Zahlung liegt eine unbestätigte Rückerstattung vor, die zuerst manuell im Stripe-Dashboard geprüft werden muss. Erst danach kann eine weitere Rückerstattung ausgelöst werden.",
  ) {
    super(message);
    this.name = "RefundAwaitingReconciliationError";
  }
}

export class DuplicateRefundRequestError extends Error {
  constructor(
    message = "Diese Rückerstattung wurde bereits übermittelt. Bitte laden Sie die Seite neu, bevor Sie eine neue Rückerstattung auslösen.",
  ) {
    super(message);
    this.name = "DuplicateRefundRequestError";
  }
}

export class RefundInvalidRequestTokenError extends Error {
  constructor(
    message = "Ungültige Anfrage. Bitte laden Sie die Seite neu und versuchen Sie es erneut.",
  ) {
    super(message);
    this.name = "RefundInvalidRequestTokenError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface PaymentRow {
  id: string;
  tenant_id: string;
  order_id: string;
  stripe_payment_intent_id: string | null;
  amount_cents: number;
  currency: string;
  status: string;
  /** Issue #195: 'stripe' (default) or 'mollie'. */
  provider?: string;
  mollie_payment_id?: string | null;
}

interface RefundRow {
  id: string;
  amount_cents: number;
  status: string;
}

export interface PaymentRefundSummary {
  paymentId: string;
  amountCents: number;
  currency: string;
  refundedOrReservedCents: number;
  remainingRefundableCents: number;
  provider: string;
  refunds: Array<{
    id: string;
    amountCents: number;
    currency: string;
    reason: string;
    status: string;
    stripeRefundId: string | null;
    /** `null` for refunds issued directly at the provider. */
    actorUserId: string | null;
    createdAt: string;
  }>;
}

type RefundEntry = PaymentRefundSummary["refunds"][number];

export interface FlaggedPaymentSummary {
  paymentId: string;
  amountCents: number;
  currency: string;
  provider: string;
  refunds: RefundEntry[];
}

async function readRefunds(
  supabase: SupabaseClient,
  tenantId: string,
  paymentId: string,
): Promise<RefundEntry[]> {
  const { data: refunds } = await supabase
    .from("refunds")
    .select(
      "id, amount_cents, currency, reason, status, stripe_refund_id, actor_user_id, created_at",
    )
    .eq("tenant_id", tenantId)
    .eq("payment_id", paymentId)
    .order("created_at", { ascending: false })
    .returns<
      Array<{
        id: string;
        amount_cents: number;
        currency: string;
        reason: string;
        status: string;
        stripe_refund_id: string | null;
        actor_user_id: string | null;
        created_at: string;
      }>
    >();

  return (refunds ?? []).map((row) => ({
    id: row.id,
    amountCents: row.amount_cents,
    currency: row.currency,
    reason: row.reason,
    status: row.status,
    stripeRefundId: row.stripe_refund_id,
    actorUserId: row.actor_user_id,
    createdAt: row.created_at,
  }));
}

/**
 * The order's `flagged_for_review` payments with their refund history (#257),
 * read with the caller's RLS-scoped client like the summary below. They are
 * shown only: the app cannot refund a payment that is not `paid`.
 */
export async function getFlaggedPaymentSummaries(
  supabase: SupabaseClient,
  params: { tenantId: string; orderId: string },
): Promise<FlaggedPaymentSummary[]> {
  const { data, error } = await supabase
    .from("payments")
    .select("id, amount_cents, currency, provider")
    .eq("tenant_id", params.tenantId)
    .eq("order_id", params.orderId)
    .eq("status", "flagged_for_review")
    .order("created_at", { ascending: false })
    .returns<Array<{ id: string; amount_cents: number; currency: string; provider?: string }>>();

  if (error) {
    throw new Error("Die zu prüfenden Zahlungen konnten nicht geladen werden.");
  }

  return Promise.all(
    (data ?? []).map(async (payment) => ({
      paymentId: payment.id,
      amountCents: payment.amount_cents,
      currency: payment.currency,
      provider: payment.provider ?? "stripe",
      refunds: await readRefunds(supabase, params.tenantId, payment.id),
    })),
  );
}

/**
 * Reads the order's latest `paid` payment plus its full refund history,
 * through the caller's own RLS-scoped session client (`payments_select_payments_read`/
 * `refunds_select_payments_read`, both gated on `payments.read`). Returns
 * `null` if the order has no paid payment (nothing to refund).
 */
export async function getPaymentRefundSummary(
  supabase: SupabaseClient,
  params: { tenantId: string; orderId: string },
): Promise<PaymentRefundSummary | null> {
  const { data: payment } = await supabase
    .from("payments")
    .select(
      "id, tenant_id, order_id, stripe_payment_intent_id, amount_cents, currency, status, provider",
    )
    .eq("tenant_id", params.tenantId)
    .eq("order_id", params.orderId)
    .eq("status", "paid")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle<PaymentRow>();

  if (!payment) {
    return null;
  }

  const rows = await readRefunds(supabase, params.tenantId, payment.id);
  const refundedOrReservedCents = rows
    .filter(
      (row) =>
        row.status === "pending" || row.status === "succeeded" || row.status === "unconfirmed",
    )
    .reduce((sum, row) => sum + row.amountCents, 0);

  return {
    paymentId: payment.id,
    amountCents: payment.amount_cents,
    currency: payment.currency,
    refundedOrReservedCents,
    // Refunds issued at the provider can exceed what was left over.
    remainingRefundableCents: Math.max(0, payment.amount_cents - refundedOrReservedCents),
    provider: payment.provider ?? "stripe",
    refunds: rows,
  };
}

export interface IssueRefundInput {
  tenantId: string;
  orderId: string;
  actorUserId: string;
  amountCents: number;
  reason: string;
  /**
   * Client-generated (crypto.randomUUID()) idempotency token, one per
   * refund submission attempt (issue #97, risk:payment) -- see module
   * header. Required so a double-clicked submission cannot create two
   * independent refund rows.
   */
  requestToken: string;
}

export interface IssueRefundResult {
  refundId: string;
  stripeRefundId: string;
  amountCents: number;
  /** `pending`: accepted by the provider but not completed yet. */
  status: "pending" | "succeeded";
}

/**
 * Issues a full or partial refund for an order's paid payment. Caller must
 * already have verified `payments.refund` before invoking this (see module
 * header). Steps:
 *
 *   1. Re-reads the order's paid payment fresh from the database (never a
 *      caller-supplied "remaining refundable amount").
 *   2. Inserts a `pending` `refunds` row -- the DB trigger
 *      (`ensure_refund_matches_payment_and_within_limit`) locks the payment
 *      row and atomically re-verifies the amount does not exceed what's
 *      still refundable, closing the race between concurrent requests.
 *   3. Creates the refund at the provider (see module header for the scope).
 *   4. Stores the provider's status (`succeeded`, still open `pending`, or
 *      `failed`), or on a thrown error `failed` (definitive rejection) or
 *      `unconfirmed` (ambiguous), and always writes an audit entry with actor,
 *      amount, reason, provider reference, and timestamp
 *      (`audit_logs.created_at`).
 */
export async function issueRefundForOrder(
  supabase: SupabaseClient,
  input: IssueRefundInput,
): Promise<IssueRefundResult> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new RefundInvalidAmountError();
  }

  if (!UUID_RE.test(input.requestToken)) {
    throw new RefundInvalidRequestTokenError();
  }

  const { data: payment } = await supabase
    .from("payments")
    .select(
      "id, tenant_id, order_id, stripe_payment_intent_id, amount_cents, currency, status, provider, mollie_payment_id, charge_model, stripe_account_id",
    )
    .eq("tenant_id", input.tenantId)
    .eq("order_id", input.orderId)
    .eq("status", "paid")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle<PaymentRow & StripeChargeScope>();

  const isMollie = payment?.provider === "mollie";

  if (!payment || (isMollie ? !payment.mollie_payment_id : !payment.stripe_payment_intent_id)) {
    throw new PaymentNotRefundableError();
  }
  const scope = isMollie ? {} : stripeScope(payment);
  const providerName = isMollie ? "Mollie" : "Stripe";

  // Issue #252: a direct charge lives on the account it was taken on. Without
  // access to that account the refund cannot succeed, so say so up front.
  if (!isMollie && payment.charge_model === "direct") {
    const { data: account } = await supabase
      .from("payment_accounts")
      .select("stripe_account_id, disconnected_at")
      .eq("tenant_id", input.tenantId)
      .maybeSingle<{ stripe_account_id: string | null; disconnected_at: string | null }>();
    if (
      account &&
      (account.disconnected_at || account.stripe_account_id !== payment.stripe_account_id)
    ) {
      throw new RefundAccountDisconnectedError();
    }
  }

  const { data: existingRefunds } = await supabase
    .from("refunds")
    .select("amount_cents, status")
    .eq("tenant_id", input.tenantId)
    .eq("payment_id", payment.id)
    .returns<RefundRow[]>();

  // Application-level pre-check: gives a clear, translated error before ever
  // calling Stripe. NOT the race-proof guarantee -- see module header; the
  // DB trigger below re-verifies this atomically regardless.
  if ((existingRefunds ?? []).some((row) => row.status === "unconfirmed")) {
    throw new RefundAwaitingReconciliationError();
  }

  const alreadyReservedCents = (existingRefunds ?? [])
    .filter(
      (row) =>
        row.status === "pending" || row.status === "succeeded" || row.status === "unconfirmed",
    )
    .reduce((sum, row) => sum + row.amount_cents, 0);

  if (alreadyReservedCents + input.amountCents > payment.amount_cents) {
    throw new RefundExceedsRemainingAmountError();
  }

  // Issue #195: resolve the restaurant's Mollie token BEFORE reserving the
  // refund, so a missing/expired connection fails cleanly without leaving a
  // reserved row behind.
  let mollieAccessToken: string | null = null;
  if (isMollie) {
    try {
      mollieAccessToken = (
        await getMollieAccessForTenant(createSupabaseAdminClient(), input.tenantId)
      ).accessToken;
    } catch (error) {
      if (error instanceof MollieNotConnectedError) {
        throw new Error(
          "Die Mollie-Verbindung dieses Restaurants ist nicht aktiv. Bitte unter Zahlungen erneut verbinden, bevor eine PayPal-Zahlung erstattet wird.",
        );
      }
      throw error;
    }
  }

  const { data: reservedRefund, error: insertError } = await supabase
    .from("refunds")
    .insert({
      tenant_id: input.tenantId,
      payment_id: payment.id,
      order_id: input.orderId,
      amount_cents: input.amountCents,
      currency: payment.currency,
      reason: input.reason,
      actor_user_id: input.actorUserId,
      request_token: input.requestToken,
      status: "pending",
    })
    .select("id")
    .single<{ id: string }>();

  if (insertError || !reservedRefund) {
    // The DB is the race-proof source of truth (see module header): a
    // concurrent request could have created the blocking unconfirmed row,
    // pushed the reserved total over the limit, or (issue #97) already
    // reserved the exact same request_token for this payment, between this
    // module's own pre-checks above and this INSERT. `hint` is how the
    // unconfirmed-reconciliation rejection is marked specifically (epic-7
    // cycle-2 fix); a unique-violation (23505) on `request_token` is a
    // double-submit of the same client-generated token (issue #97); anything
    // else mentioning "exceed" is the amount-limit rejection.
    if (insertError?.hint === "unconfirmed_refund_exists") {
      throw new RefundAwaitingReconciliationError();
    }
    if (insertError?.code === "23505") {
      throw new DuplicateRefundRequestError();
    }
    if ((insertError?.message ?? "").toLowerCase().includes("exceed")) {
      throw new RefundExceedsRemainingAmountError();
    }
    throw new Error("Die Rückerstattung konnte nicht angelegt werden.");
  }

  const stripe = isMollie ? null : createStripeClient();
  const admin = createSupabaseAdminClient();
  const auditBase = {
    refundId: reservedRefund.id,
    paymentId: payment.id,
    amountCents: input.amountCents,
    currency: payment.currency,
    reason: input.reason,
  };
  const audit = (action: string, metadata: Record<string, unknown>) =>
    recordMenuAdminAuditEvent(supabase, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      action,
      targetType: "order",
      targetId: input.orderId,
      metadata: { ...auditBase, ...metadata },
    });

  // Both providers return a refund id ('re_...', stored in
  // `refunds.stripe_refund_id`) and a status that may still be open.
  let providerRefund: { id: string; status: ProviderRefundStatus };
  try {
    if (isMollie) {
      // Issue #195: refund on the restaurant's own Mollie payment, with its
      // own OAuth token. The reserved row's id is the idempotency key.
      const mollieRefund = await createMollieRefund(
        mollieAccessToken as string,
        payment.mollie_payment_id as string,
        {
          amountCents: input.amountCents,
          description: input.reason.slice(0, 140),
          idempotencyKey: `refund:${reservedRefund.id}`,
        },
      );
      providerRefund = {
        id: mollieRefund.id,
        status: mapMollieRefundStatus(mollieRefund.status),
      };
    } else {
      const stripeRefund = await (stripe as Stripe).refunds.create(
        {
          payment_intent: payment.stripe_payment_intent_id as string,
          amount: input.amountCents,
          reason: "requested_by_customer",
          ...(payment.charge_model === "destination" && { reverse_transfer: true }),
          metadata: {
            refund_id: reservedRefund.id,
            reason: input.reason,
          },
        },
        { ...scope, idempotencyKey: `refund:${reservedRefund.id}` },
      );
      providerRefund = {
        id: stripeRefund.id,
        status: mapStripeRefundStatus(stripeRefund.status),
      };
    }
  } catch (error) {
    // See module header: a DEFINITIVE failure means the refund is known NOT
    // to have happened, so it's safe to release the reserved amount
    // (`failed`). An AMBIGUOUS failure must keep the reservation
    // (`unconfirmed`), or a naive retry could refund twice.
    const definitive = isMollie
      ? error instanceof MollieApiError && error.isDefinitive
      : isDefinitiveStripeFailure(error);
    const finalStatus = definitive ? "failed" : "unconfirmed";

    const { error: finalizeError } = await admin.rpc("finalize_refund", {
      p_refund_id: reservedRefund.id,
      p_status: finalStatus,
      p_stripe_refund_id: null,
    });

    if (finalizeError) {
      // If this write is lost, the row stays 'pending' and keeps reserving
      // its amount -- log loudly so it surfaces to monitoring (issue #94).
      console.error(
        `[refund-service] finalize_refund(${finalStatus}) failed -- refund row left in 'pending', manual reconciliation required`,
        { refundId: reservedRefund.id, error: finalizeError },
      );
    }

    await audit(definitive ? "payment.refund_failed" : "payment.refund_unconfirmed", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });

    if (definitive) {
      throw new Error(`Die Rückerstattung konnte bei ${providerName} nicht durchgeführt werden.`);
    }

    throw new Error(
      `Die Rückerstattung bei ${providerName} konnte nicht bestätigt werden. Bitte den ${providerName}-Status manuell prüfen, bevor erneut versucht wird.`,
    );
  }

  // Idempotent: a webhook may already have recorded this (or a later) status.
  const { error: applyError } = await admin.rpc("apply_refund_status", {
    p_refund_id: reservedRefund.id,
    p_status: providerRefund.status,
    p_provider_refund_id: providerRefund.id,
  });

  if (applyError) {
    // The provider accepted the request but our row does not say so. Log
    // loudly (issue #94): fix the row by hand, do not repeat the provider call.
    console.error(
      `[refund-service] apply_refund_status(${providerRefund.status}) failed after the provider accepted the refund -- manual reconciliation required`,
      { refundId: reservedRefund.id, stripeRefundId: providerRefund.id, error: applyError },
    );
  }

  await audit(`payment.refund_${providerRefund.status}`, { stripeRefundId: providerRefund.id });

  if (providerRefund.status === "failed") {
    throw new Error(`Die Rückerstattung konnte bei ${providerName} nicht durchgeführt werden.`);
  }

  return {
    refundId: reservedRefund.id,
    stripeRefundId: providerRefund.id,
    amountCents: input.amountCents,
    status: providerRefund.status,
  };
}

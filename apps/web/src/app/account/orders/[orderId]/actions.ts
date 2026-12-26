"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { PermissionDeniedError, requireTenantPermission } from "@/lib/auth/permissions";
import { getCurrentMembership } from "@/lib/tenant/current-membership";
import {
  DuplicateRefundRequestError,
  issueRefundForOrder,
  PaymentNotRefundableError,
  RefundAccountDisconnectedError,
  RefundAwaitingReconciliationError,
  RefundExceedsRemainingAmountError,
  RefundInvalidAmountError,
  RefundInvalidRequestTokenError,
} from "@/lib/payments/refund-service";
import { syncMollieRefunds } from "@/lib/payments/mollie-refund-sync";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { RefundSchema } from "./schemas";

export interface RefundActionState {
  error?: string;
  success?: string;
  fieldErrors?: Record<string, string>;
}

/**
 * Issues a full or partial refund for an order's paid payment (ticket #26,
 * risk:payment). Layer 1 of this repo's "two enforcement layers" standard
 * for `payments.refund` -- layer 2 is the `refunds_insert_payments_refund`/
 * `refunds_update_payments_refund` RLS policies re-checked independently by
 * `apps/web/src/lib/payments/refund-service.ts`'s writes through this same
 * authenticated session client.
 */
export async function issueRefundAction(
  _prevState: RefundActionState,
  formData: FormData,
): Promise<RefundActionState> {
  const parsed = RefundSchema.safeParse({
    orderId: formData.get("orderId"),
    amountEuro: formData.get("amountEuro"),
    reason: formData.get("reason"),
    requestToken: formData.get("requestToken"),
  });

  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (typeof field === "string" && !(field in fieldErrors)) {
        fieldErrors[field] = issue.message;
      }
    }
    return { error: "Bitte korrigieren Sie die markierten Felder.", fieldErrors };
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const membership = await getCurrentMembership(supabase, user.id);
  if (!membership) {
    return { error: "Sie sind noch keinem Restaurant zugeordnet." };
  }

  try {
    await requireTenantPermission(supabase, membership.tenantId, "payments.refund");
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      return {
        error: "Sie haben nicht die erforderliche Berechtigung, Rückerstattungen auszulösen.",
      };
    }
    throw error;
  }

  let refundStatus: "pending" | "succeeded";
  try {
    ({ status: refundStatus } = await issueRefundForOrder(supabase, {
      tenantId: membership.tenantId,
      orderId: parsed.data.orderId,
      actorUserId: user.id,
      amountCents: parsed.data.amountEuro,
      reason: parsed.data.reason,
      requestToken: parsed.data.requestToken,
    }));
  } catch (error) {
    if (
      error instanceof RefundExceedsRemainingAmountError ||
      error instanceof PaymentNotRefundableError ||
      error instanceof RefundAccountDisconnectedError ||
      error instanceof RefundInvalidAmountError ||
      error instanceof RefundAwaitingReconciliationError ||
      error instanceof DuplicateRefundRequestError ||
      error instanceof RefundInvalidRequestTokenError
    ) {
      return { error: error.message };
    }
    return {
      error: "Die Rückerstattung konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.",
    };
  }

  revalidatePath(`/account/orders/${parsed.data.orderId}`);
  return {
    success:
      refundStatus === "pending"
        ? "Die Rückerstattung wurde eingereicht und ist noch in Bearbeitung."
        : "Rückerstattung wurde ausgelöst.",
  };
}

/**
 * Re-reads open PayPal (Mollie) refunds from Mollie and stores their status.
 * Same `payments.refund` permission as issuing a refund.
 */
export async function refreshRefundStatusAction(
  _prevState: RefundActionState,
  formData: FormData,
): Promise<RefundActionState> {
  const orderId = z.string().uuid().safeParse(formData.get("orderId"));
  if (!orderId.success) {
    return { error: "Ungültige Bestellung." };
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const membership = await getCurrentMembership(supabase, user.id);
  if (!membership) {
    return { error: "Sie sind noch keinem Restaurant zugeordnet." };
  }

  try {
    await requireTenantPermission(supabase, membership.tenantId, "payments.refund");
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      return {
        error: "Sie haben nicht die erforderliche Berechtigung, Rückerstattungen zu prüfen.",
      };
    }
    throw error;
  }

  // Read through the caller's RLS-scoped client: only own-tenant payments.
  const { data: payment } = await supabase
    .from("payments")
    .select("id, mollie_payment_id")
    .eq("tenant_id", membership.tenantId)
    .eq("order_id", orderId.data)
    .eq("provider", "mollie")
    .eq("status", "paid")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ id: string; mollie_payment_id: string }>();

  if (!payment) {
    return { error: "Für diese Bestellung liegt keine PayPal-Zahlung vor." };
  }

  try {
    await syncMollieRefunds(createSupabaseAdminClient(), {
      tenantId: membership.tenantId,
      orderId: orderId.data,
      paymentId: payment.id,
      molliePaymentId: payment.mollie_payment_id,
    });
  } catch {
    return {
      error: "Der Status konnte nicht abgerufen werden. Bitte versuchen Sie es später erneut.",
    };
  }

  revalidatePath(`/account/orders/${orderId.data}`);
  return { success: "Der Status wurde aktualisiert." };
}

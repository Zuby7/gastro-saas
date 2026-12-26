import type { SupabaseClient } from "@supabase/supabase-js";
import { recordOrderAuditEvent } from "@/lib/audit/record-order-audit-event";
import { listMollieRefunds } from "@/lib/mollie/client";
import { getMollieAccessForTenant } from "@/lib/mollie/tokens";
import { mapMollieRefundStatus } from "./refund-status";

/**
 * Settles open Mollie refunds by re-fetching them from Mollie with the
 * restaurant's own token. Used by the payment webhook (Mollie also calls it on
 * refund changes) and by the manual refresh on the order page. `admin` is a
 * service-role client; the caller has established tenant and payment.
 */
export async function syncMollieRefunds(
  admin: SupabaseClient,
  params: { tenantId: string; orderId: string; paymentId: string; molliePaymentId: string },
): Promise<void> {
  const { data: open, error } = await admin
    .from("refunds")
    .select("id, stripe_refund_id, amount_cents")
    .eq("tenant_id", params.tenantId)
    .eq("payment_id", params.paymentId)
    .eq("status", "pending")
    .not("stripe_refund_id", "is", null)
    .returns<Array<{ id: string; stripe_refund_id: string; amount_cents: number }>>();

  if (error) {
    throw new Error("mollie refunds: lookup failed");
  }
  if (!open?.length) return;

  const access = await getMollieAccessForTenant(admin, params.tenantId);
  const remote = await listMollieRefunds(access.accessToken, params.molliePaymentId);

  for (const row of open) {
    const found = remote.find((refund) => refund.id === row.stripe_refund_id);
    if (!found) continue;
    const status = mapMollieRefundStatus(found.status);
    if (status === "pending") continue;

    const { data: changed, error: applyError } = await admin.rpc("apply_refund_status", {
      p_refund_id: row.id,
      p_status: status,
      p_provider_refund_id: found.id,
    });
    if (applyError) {
      throw new Error("mollie refunds: status update failed");
    }
    if (!changed) continue;

    await recordOrderAuditEvent(admin, {
      tenantId: params.tenantId,
      action: `payment.refund_${status}`,
      targetType: "order",
      targetId: params.orderId,
      metadata: {
        provider: "mollie",
        refundId: row.id,
        paymentId: params.paymentId,
        amountCents: row.amount_cents,
        stripeRefundId: found.id,
      },
    });
  }
}

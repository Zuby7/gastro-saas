import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { PermissionDeniedError, requireTenantPermission } from "@/lib/auth/permissions";
import { getCurrentMembership } from "@/lib/tenant/current-membership";
import {
  getFlaggedPaymentSummaries,
  getPaymentRefundSummary,
  type PaymentRefundSummary,
} from "@/lib/payments/refund-service";
import { RefundForm } from "./refund-form";
import { RefundStatusRefresh } from "./refund-status-refresh";
import { formatPrice } from "@/lib/public-menu/format";
import { staffOrderStatusColumnLabel } from "@/lib/orders/status-labels";
import type { OrderStatus } from "@gastro-saas/domain";

interface OrderRow {
  id: string;
  status: OrderStatus;
  fulfillment_type: string;
  customer_name: string;
  total_cents: number;
  currency: string;
  created_at: string;
}

const REFUND_STATUS_LABEL: Record<string, string> = {
  pending: "Ausstehend",
  succeeded: "Erfolgreich",
  failed: "Fehlgeschlagen",
  // Ambiguous Stripe failure (network timeout/connection drop) -- Stripe may
  // or may not have actually processed the refund; still reserved against
  // the payment's remaining refundable amount pending manual reconciliation
  // (Opus epic-7 batch review finding 1).
  unconfirmed: "Ungeklärt (manuell prüfen)",
};

function RefundHistory({ refunds }: { refunds: PaymentRefundSummary["refunds"] }) {
  if (refunds.length === 0) {
    return <p className="text-sm text-foreground">Bisher keine Rückerstattungen.</p>;
  }

  return (
    <div className="data-scroll" role="region" aria-label="Rückerstattungshistorie" tabIndex={0}>
      <table className="w-full text-left text-sm text-foreground">
        <caption className="sr-only">Rückerstattungshistorie</caption>
        <thead>
          <tr>
            <th scope="col" className="py-1">
              Betrag
            </th>
            <th scope="col" className="py-1">
              Grund
            </th>
            <th scope="col" className="py-1">
              Status
            </th>
            <th scope="col" className="py-1">
              Zeitpunkt
            </th>
          </tr>
        </thead>
        <tbody>
          {refunds.map((refund) => (
            <tr key={refund.id} className="border-t border-neutral-200">
              <td className="py-1">{formatPrice(refund.amountCents, refund.currency)}</td>
              <td className="py-1">{refund.reason}</td>
              <td className="py-1">
                {refund.status === "pending" && refund.stripeRefundId
                  ? "In Bearbeitung"
                  : (REFUND_STATUS_LABEL[refund.status] ?? refund.status)}
              </td>
              <td className="py-1">{new Date(refund.createdAt).toLocaleString("de-DE")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Minimal staff-facing order detail + refund admin view (ticket #26). Epic 8
 * (kitchen/live order dashboard) has not shipped yet, so this deliberately
 * does not attempt a full order-management surface -- it is scoped exactly
 * to what this ticket needs: look up one order by id, show its payment/
 * refund history, and let a `payments.refund` holder issue a refund.
 *
 * Gated on `payments.read` for the page itself (viewing payment/refund
 * history is a financial-data read); the refund form additionally requires
 * `payments.refund` (checked separately so a `payments.read`-only viewer
 * sees the history without a refund control they can't use).
 */
export default async function OrderDetailPage({
  params,
}: {
  params: Promise<{ orderId: string }>;
}) {
  const { orderId } = await params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const membership = await getCurrentMembership(supabase, user.id);
  if (!membership) {
    redirect("/account");
  }

  try {
    await requireTenantPermission(supabase, membership.tenantId, "payments.read");
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      return (
        <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-4 bg-surface-secondary p-8">
          <p role="alert" className="text-foreground">
            Sie haben nicht die erforderliche Berechtigung, um Zahlungs-/Rückerstattungsdaten
            einzusehen.
          </p>
          <Link
            href="/account"
            className="font-medium text-link-foreground underline hover:text-brand-700"
          >
            Zurück
          </Link>
        </main>
      );
    }
    throw error;
  }

  const { data: order } = await supabase
    .from("orders")
    .select("id, status, fulfillment_type, customer_name, total_cents, currency, created_at")
    .eq("id", orderId)
    .eq("tenant_id", membership.tenantId)
    .maybeSingle<OrderRow>();

  if (!order) {
    notFound();
  }

  const summary = await getPaymentRefundSummary(supabase, {
    tenantId: membership.tenantId,
    orderId: order.id,
  });
  const flagged = await getFlaggedPaymentSummaries(supabase, {
    tenantId: membership.tenantId,
    orderId: order.id,
  });

  let canRefund = false;
  try {
    await requireTenantPermission(supabase, membership.tenantId, "payments.refund");
    canRefund = true;
  } catch (error) {
    if (!(error instanceof PermissionDeniedError)) {
      throw error;
    }
  }

  return (
    <main className="min-h-screen bg-surface-secondary">
      <div className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
        <div className="flex items-center justify-between">
          <h1 className="font-display text-2xl font-semibold text-foreground">
            Bestellung von {order.customer_name}
          </h1>
          <Link
            href="/account/orders"
            className="text-sm font-medium text-link-foreground underline hover:text-brand-700"
          >
            Zurück
          </Link>
        </div>

        <section
          aria-labelledby="order-details-heading"
          className="flex flex-col gap-2 rounded-lg border border-neutral-200 bg-surface p-6"
        >
          <h2 id="order-details-heading" className="text-lg font-medium text-foreground">
            Bestelldetails
          </h2>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-foreground">
            <dt>Status</dt>
            <dd>{staffOrderStatusColumnLabel(order.status)}</dd>
            <dt>Art</dt>
            <dd>
              {order.fulfillment_type === "pickup"
                ? "Abholung"
                : order.fulfillment_type === "table"
                  ? "Am Tisch"
                  : "Lieferung"}
            </dd>
            <dt>Gesamtbetrag</dt>
            <dd>{formatPrice(order.total_cents, order.currency)}</dd>
          </dl>
          <div className="mt-2 text-xs text-foreground-secondary [overflow-wrap:anywhere]">
            Bestell-ID: {order.id}
          </div>
        </section>

        <section
          aria-labelledby="refund-history-heading"
          className="flex flex-col gap-3 rounded-lg border border-neutral-200 bg-surface p-6"
        >
          <h2 id="refund-history-heading" className="text-lg font-medium text-foreground">
            Zahlung &amp; Rückerstattungen
          </h2>

          {flagged.map((payment) => (
            <div key={payment.paymentId} className="flex flex-col gap-2">
              <h3 className="font-medium text-foreground">Zu prüfen</h3>
              <p className="text-sm text-foreground">
                Diese Zahlung ist zur Prüfung markiert und zählt nicht als bezahlt. Bitte prüfen Sie
                sie beim Zahlungsanbieter und erstatten Sie dort bei Bedarf.
                {payment.provider === "mollie"
                  ? " Erstattungen aus dem Mollie-Dashboard werden hier nicht angezeigt."
                  : ""}
              </p>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-foreground">
                <dt>Angeforderter Betrag</dt>
                <dd>{formatPrice(payment.amountCents, payment.currency)}</dd>
              </dl>
              <RefundHistory refunds={payment.refunds} />
            </div>
          ))}

          {!summary && flagged.length > 0 ? null : !summary ? (
            <p className="text-sm text-foreground">
              Für diese Bestellung liegt keine bezahlte Zahlung vor.
            </p>
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-foreground">
                <dt>Bezahlter Betrag</dt>
                <dd>{formatPrice(summary.amountCents, summary.currency)}</dd>
                <dt>Bereits rückerstattet/reserviert</dt>
                <dd>{formatPrice(summary.refundedOrReservedCents, summary.currency)}</dd>
                <dt>Noch rückerstattbar</dt>
                <dd>{formatPrice(summary.remainingRefundableCents, summary.currency)}</dd>
              </dl>

              <RefundHistory refunds={summary.refunds} />

              {canRefund &&
              summary.provider === "mollie" &&
              summary.refunds.some((r) => r.status === "pending" && r.stripeRefundId) ? (
                <RefundStatusRefresh orderId={order.id} />
              ) : null}

              {canRefund ? (
                <RefundForm
                  orderId={order.id}
                  remainingRefundableCents={summary.remainingRefundableCents}
                />
              ) : null}
            </>
          )}
        </section>
      </div>
    </main>
  );
}

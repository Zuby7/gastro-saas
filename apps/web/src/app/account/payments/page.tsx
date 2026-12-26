import { FlaskConical } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getAccountContext } from "@/lib/auth/account-context";
import { PermissionDeniedError, requireTenantPermission } from "@/lib/auth/permissions";
import { isMollieConfigured } from "@/lib/mollie/client";
import { getConnectProgress, type ConnectProgressRow } from "@/lib/payments/connect-progress";
import { MollieCard } from "./mollie-card";
import { StripeSetupCard } from "./stripe-setup-card";

const MOLLIE_FLASH_MESSAGES: Record<string, string> = {
  connected: "Mollie wurde verbunden. PayPal ist aktiv und im Checkout verfügbar.",
  connected_no_paypal:
    "Mollie wurde verbunden, aber PayPal ist in Ihrem Mollie-Konto noch nicht aktiviert. Aktivieren Sie PayPal im Mollie-Dashboard und prüfen Sie den Status erneut.",
  disconnected: "Die Verbindung wurde getrennt.",
  forbidden: "Sie haben nicht die erforderliche Berechtigung, die PayPal-Verbindung zu ändern.",
  unavailable: "PayPal über Mollie ist auf dieser Plattform noch nicht eingerichtet.",
  denied: "Die Freigabe bei Mollie wurde abgebrochen. Es wurde nichts verbunden.",
  invalid_state:
    "Die Verbindungsanfrage ist abgelaufen oder ungültig. Bitte starten Sie die Verbindung erneut.",
  failed: "Die Verbindung mit Mollie ist fehlgeschlagen. Bitte versuchen Sie es erneut.",
};

interface PaymentAccountRow extends ConnectProgressRow {
  charge_model: "destination" | "direct";
}

/**
 * Ticket #23: Stripe Connect onboarding status + entry point. Gated on
 * `payments.read` server-side -- a member without the permission sees a
 * plain access-denied message instead of the connection status/button.
 * TEST MODE ONLY: the underlying Stripe calls (`lib/stripe/client.ts`)
 * hard-refuse a non-test-mode secret key.
 */
export default async function PaymentsPage({
  searchParams,
}: { searchParams?: Promise<{ mollie?: string; stripe?: string }> } = {}) {
  const { supabase, user, membership } = await getAccountContext();

  if (!user) {
    redirect("/login");
  }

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
            Sie haben nicht die erforderliche Berechtigung, um den Zahlungsstatus einzusehen.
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

  // The account read and the (UX-only) `payments.connect` check are independent.
  const canConnectPromise = (async () => {
    // payments.connect (issue #95) is a separate, Owner-only permission from
    // the payments.read that gates this whole page -- a Manager can view
    // status but must not see a button that would just fail server-side.
    try {
      await requireTenantPermission(supabase, membership.tenantId, "payments.connect");
      return true;
    } catch (error) {
      if (error instanceof PermissionDeniedError) {
        return false;
      }
      throw error;
    }
  })();

  const [{ data: account }, canConnect, { data: mollieRows }] = await Promise.all([
    supabase
      .from("payment_accounts")
      .select(
        "stripe_account_id, charge_model, status, requirements_summary, disconnected_at, last_event_at",
      )
      .eq("tenant_id", membership.tenantId)
      .maybeSingle<PaymentAccountRow>(),
    canConnectPromise,
    supabase.rpc("get_mollie_connection_status", { p_tenant_id: membership.tenantId }),
  ]);
  const mollieStatus = Array.isArray(mollieRows) ? mollieRows[0] : null;
  const query = await searchParams;
  const code = query?.mollie;
  const flashMessage =
    code && Object.hasOwn(MOLLIE_FLASH_MESSAGES, code)
      ? (MOLLIE_FLASH_MESSAGES[code] ?? null)
      : null;

  return (
    <main className="min-h-screen bg-surface-secondary">
      <div className="pay-settings mx-auto flex flex-col gap-6 p-8">
        <div className="flex items-center justify-between">
          <h1 className="font-display text-2xl font-semibold text-foreground">Zahlungen</h1>
          <Link
            href="/account"
            className="text-sm font-medium text-link-foreground underline hover:text-brand-700"
          >
            Zurück
          </Link>
        </div>

        <p className="test-note">
          <FlaskConical size={18} aria-hidden="true" />
          Test-Modus: Stripe und PayPal verarbeiten nur Testzahlungen. Es fließt kein echtes Geld.
        </p>

        <StripeSetupCard
          progress={getConnectProgress(account)}
          chargeModel={account?.charge_model ?? "direct"}
          canConnect={canConnect}
          returned={query?.stripe === "return"}
        />
        {/* Dormant unless the platform configured Mollie (or a connection already exists). */}
        {isMollieConfigured() || mollieStatus ? (
          <MollieCard
            connected={Boolean(mollieStatus)}
            needsReauth={mollieStatus?.status === "needs_reauth"}
            paypalEnabled={Boolean(mollieStatus?.paypal_enabled)}
            canConnect={canConnect}
            flashMessage={flashMessage}
          />
        ) : null}
      </div>
    </main>
  );
}

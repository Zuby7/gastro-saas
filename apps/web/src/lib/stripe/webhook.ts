import { NextResponse, type NextRequest } from "next/server";
import type Stripe from "stripe";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { handleStripePaymentWebhookEvent } from "@/lib/payments/webhook-service";
import { createStripeClient } from "./client";
import { summarizeAccount } from "./connect";

/** Separate secrets, identical verification, retry and deduplication semantics. */
export async function receiveStripeWebhook(
  request: NextRequest,
  source: "platform" | "connect",
  getSecret: () => string,
) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new NextResponse("Missing signature", { status: 400 });

  let event: Stripe.Event;
  try {
    event = await createStripeClient().webhooks.constructEventAsync(
      await request.text(),
      signature,
      getSecret(),
    );
  } catch {
    return new NextResponse("Invalid signature", { status: 400 });
  }

  // Reject misrouted or live events before claiming their IDs.
  if (
    event.livemode !== false ||
    (source === "connect" ? !event.account?.startsWith("acct_") : event.account != null)
  ) {
    return new NextResponse("Invalid event scope", { status: 400 });
  }

  const admin = createSupabaseAdminClient();
  const { data, error } = await admin.rpc("claim_payment_webhook_event", {
    p_stripe_event_id: event.id,
    p_stripe_account_id: event.account ?? null,
    p_event_type: event.type,
  });
  const processed = data?.[0]?.already_processed;
  if (error || typeof processed !== "boolean") {
    return new NextResponse("Failed to record webhook event", { status: 500 });
  }
  if (processed) return NextResponse.json({ received: true, duplicate: true });

  try {
    if (source === "connect" && event.type === "account.updated") {
      const account = event.data.object;
      if (account.id !== event.account) {
        return new NextResponse("Invalid account", { status: 400 });
      }
      const snapshot = summarizeAccount(account);
      const { error: applyError } = await admin.rpc("apply_connect_account_snapshot", {
        p_stripe_account_id: account.id,
        p_event_at: new Date(event.created * 1000).toISOString(),
        p_status: snapshot.status,
        p_charges_enabled: snapshot.chargesEnabled,
        p_payouts_enabled: snapshot.payoutsEnabled,
        p_requirements_summary: snapshot.requirementsSummary,
      });
      if (applyError) throw applyError;
    } else {
      await handleStripePaymentWebhookEvent(admin, event);
    }

    const { error: finishError } = await admin
      .from("payment_webhook_events")
      .update({ processed_at: new Date().toISOString() })
      .eq("stripe_event_id", event.id);
    if (finishError) throw finishError;
  } catch {
    // Leave processed_at null so a retry can reclaim this event.
    console.error("[stripe-webhook] processing failed", source, event.id);
    return new NextResponse("Processing failed", { status: 500 });
  }
  return NextResponse.json({ received: true });
}

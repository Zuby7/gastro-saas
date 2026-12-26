"use server";

import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { PermissionDeniedError, requireTenantPermission } from "@/lib/auth/permissions";
import { getCurrentMembership } from "@/lib/tenant/current-membership";
import { recordMenuAdminAuditEvent } from "@/lib/audit/record-menu-admin-audit-event";
import { createStripeClient } from "@/lib/stripe/client";
import { createConnectedAccount, createOnboardingAccountLink } from "@/lib/stripe/connect";
import type { ChargeModel } from "@/lib/stripe/charge-model";
import { buildAccountPrefill, type AccountPrefill } from "@/lib/stripe/prefill";
import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";

export interface PaymentsOnboardingFormState {
  error?: string;
}

interface AccountRequest {
  email: string | null;
  prefill: AccountPrefill;
}

const CREATE_FAILED =
  "Die Einrichtung konnte nicht gestartet werden. Bitte versuchen Sie es erneut.";

/** Best effort: prefill is a convenience and never a reason to fail. */
async function loadPrefill(supabase: SupabaseClient, tenantId: string): Promise<AccountPrefill> {
  try {
    const [{ data: tenant }, { data: profile }] = await Promise.all([
      supabase
        .from("tenants")
        .select("name, slug")
        .eq("id", tenantId)
        .maybeSingle<{ name: string; slug: string }>(),
      supabase
        .from("restaurant_profiles")
        .select("display_name, contact_email, phone")
        .eq("tenant_id", tenantId)
        .maybeSingle<{
          display_name: string;
          contact_email: string | null;
          phone: string | null;
        }>(),
    ]);
    return buildAccountPrefill({
      tenantName: tenant?.name,
      slug: tenant?.slug,
      displayName: profile?.display_name,
      contactEmail: profile?.contact_email,
      phone: profile?.phone,
      appUrl: process.env.NEXT_PUBLIC_APP_URL,
    });
  } catch {
    return {};
  }
}

/**
 * Creates the account under `key`. If Stripe rejects a prefilled request, one
 * retry without prefill under a second key (a key cannot be reused with other
 * parameters). Both keys are stable, so repeating this never adds accounts.
 */
async function createAccountWithFallback(
  stripe: Stripe,
  input: { tenantId: string; chargeModel: ChargeModel },
  request: AccountRequest,
  key: string,
): Promise<Stripe.Account> {
  const base = { ...input, email: request.email };
  const prefilled = input.chargeModel === "direct" && Object.keys(request.prefill).length > 0;
  try {
    return await createConnectedAccount(
      stripe,
      prefilled ? { ...base, prefill: request.prefill } : base,
      { idempotencyKey: key },
    );
  } catch (error) {
    const rejected = (error as { type?: string } | null)?.type === "StripeInvalidRequestError";
    if (!prefilled || !rejected) throw error;
    return createConnectedAccount(stripe, base, { idempotencyKey: `${key}:plain` });
  }
}

/**
 * Ticket #23 / #254: creates the tenant's Stripe connected account (if it
 * does not exist yet, or the previous one was disconnected) and redirects to
 * a fresh Stripe-hosted Account Link. Personal data, bank account and terms
 * are only ever entered at Stripe. Gated server-side on the Owner-only
 * `payments.connect` permission (issue #95); the `payment_accounts` writes go
 * through the service-role client only.
 */
export async function startStripeOnboardingAction(
  _prevState: PaymentsOnboardingFormState,
  _formData: FormData,
): Promise<PaymentsOnboardingFormState> {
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
    await requireTenantPermission(supabase, membership.tenantId, "payments.connect");
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      return {
        error: "Sie haben nicht die erforderliche Berechtigung, das Stripe-Konto zu verbinden.",
      };
    }
    throw error;
  }

  const { data: existing } = await supabase
    .from("payment_accounts")
    .select("stripe_account_id, disconnected_at")
    .eq("tenant_id", membership.tenantId)
    .maybeSingle<{ stripe_account_id: string | null; disconnected_at?: string | null }>();

  let accountId = existing?.stripe_account_id ?? null;

  if (existing?.disconnected_at) {
    // Atomic and a no-op unless still disconnected, so a double click resets
    // once. The old account id must not be used afterwards either way.
    const { data: reset, error: resetError } = await createSupabaseAdminClient().rpc(
      "reset_disconnected_connect_account",
      { p_tenant_id: membership.tenantId },
    );
    if (resetError) {
      return { error: CREATE_FAILED };
    }
    accountId = null;
    if (reset) {
      await recordMenuAdminAuditEvent(supabase, {
        tenantId: membership.tenantId,
        actorUserId: user.id,
        action: "payment_account.reconnect_started",
        targetType: "payment_account",
        targetId: membership.tenantId,
      });
    }
  }

  let redirectUrl: string;
  try {
    const stripe = createStripeClient();

    if (!accountId) {
      // Written through the service-role admin client, never the caller's own
      // session client: `payment_accounts` intentionally grants
      // `authenticated` no INSERT/UPDATE at all -- `stripe_account_id` must
      // only ever be a value this server itself just received from Stripe.
      const admin = createSupabaseAdminClient();

      // Phase 1 (issue #92): a provisioning row exists BEFORE Stripe is
      // called, so a retry after a later failure has a stable identity.
      const { error: provisionError } = await admin
        .from("payment_accounts")
        .upsert(
          { tenant_id: membership.tenantId, created_by_user_id: user.id, charge_model: "direct" },
          { onConflict: "tenant_id", ignoreDuplicates: true },
        );
      if (provisionError) {
        return { error: CREATE_FAILED };
      }

      // Write once: a retry must send Stripe the same parameters as the first
      // attempt even if the restaurant edited its profile in between.
      const request: AccountRequest = {
        email: user.email ?? null,
        prefill: await loadPrefill(supabase, membership.tenantId),
      };
      const { error: requestError } = await admin
        .from("payment_accounts")
        .update({ account_request: request })
        .eq("tenant_id", membership.tenantId)
        .is("account_request", null)
        .is("stripe_account_id", null);

      // Stripe idempotency keys only last about 24h, so the row is re-read
      // right before calling Stripe and a recorded account is reused.
      const { data: row, error: readError } = await admin
        .from("payment_accounts")
        .select("stripe_account_id, charge_model, connection_generation, account_request")
        .eq("tenant_id", membership.tenantId)
        .maybeSingle<{
          stripe_account_id: string | null;
          charge_model: ChargeModel;
          connection_generation: number;
          account_request: AccountRequest | null;
        }>();

      if (
        requestError ||
        readError ||
        !row ||
        !["direct", "destination"].includes(row.charge_model)
      ) {
        return { error: CREATE_FAILED };
      }

      if (row.stripe_account_id) {
        accountId = row.stripe_account_id;
      } else {
        // Phase 2: tenant and generation make the key; a reconnect must not
        // replay the disconnected account.
        const prefix =
          row.charge_model === "direct" ? "stripe-direct-account" : "stripe-express-account";
        const generation = row.connection_generation ? `:g${row.connection_generation}` : "";
        const account = await createAccountWithFallback(
          stripe,
          { tenantId: membership.tenantId, chargeModel: row.charge_model },
          row.account_request ?? request,
          `${prefix}:${membership.tenantId}${generation}`,
        );
        accountId = account.id;

        // Phase 3: record the account on the provisioning row, but never over
        // another account or after a reset started a new generation.
        const { data: recorded, error: updateError } = await admin
          .from("payment_accounts")
          .update({ stripe_account_id: accountId, account_request: null })
          .eq("tenant_id", membership.tenantId)
          .is("stripe_account_id", null)
          .eq("connection_generation", row.connection_generation)
          .select("stripe_account_id");
        if (updateError) {
          return { error: CREATE_FAILED };
        }

        if (recorded?.length) {
          await recordMenuAdminAuditEvent(supabase, {
            tenantId: membership.tenantId,
            actorUserId: user.id,
            action: "payment_account.connect_started",
            targetType: "payment_account",
            targetId: membership.tenantId,
          });
        } else {
          // A concurrent attempt won: continue with what is stored.
          const { data: current, error: currentError } = await admin
            .from("payment_accounts")
            .select("stripe_account_id")
            .eq("tenant_id", membership.tenantId)
            .maybeSingle<{ stripe_account_id: string | null }>();
          if (currentError || !current?.stripe_account_id) {
            return { error: CREATE_FAILED };
          }
          accountId = current.stripe_account_id;
        }
      }
    }

    const origin = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
    const accountLink = await createOnboardingAccountLink(stripe, {
      accountId,
      returnUrl: `${origin}/account/payments/return`,
      refreshUrl: `${origin}/account/payments/refresh`,
    });
    redirectUrl = accountLink.url;
  } catch (error) {
    // Type only: Stripe messages can echo prefilled contact data.
    console.error(
      "[payments] Stripe account setup failed",
      (error as { type?: string } | null)?.type ?? "unknown",
    );
    return { error: CREATE_FAILED };
  }

  redirect(redirectUrl);
}

import type Stripe from "stripe";
import type { ChargeModel } from "./charge-model";
import type { AccountPrefill } from "./prefill";
import {
  deriveConnectAccountStatus,
  summarizeConnectAccountRequirements,
  type ConnectAccountStatus,
} from "@gastro-saas/domain";

interface ConnectAccountSnapshot {
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  status: ConnectAccountStatus;
  requirementsSummary: string | null;
}

/**
 * New accounts use direct charges (#238). Keep the original Express request
 * only for previously reserved accounts. No documents are handled by this
 * server: Stripe's hosted onboarding (Account Link, created separately)
 * collects them directly.
 *
 * `options.idempotencyKey` (issue #92): the caller passes a key derived from
 * the tenant's `payment_accounts` row (its primary key, `tenant_id`) so that
 * a retry after a failure elsewhere in the onboarding flow (e.g. the
 * subsequent DB write) reuses the exact same Stripe account instead
 * of creating a second, orphaned one.
 */
export async function createConnectedAccount(
  stripe: Stripe,
  input: {
    tenantId: string;
    email?: string | null;
    chargeModel: ChargeModel;
    prefill?: AccountPrefill;
  },
  options?: Stripe.RequestOptions,
): Promise<Stripe.Account> {
  return stripe.accounts.create(
    {
      ...(input.chargeModel === "direct"
        ? {
            controller: {
              fees: { payer: "account" },
              losses: { payments: "stripe" },
              requirement_collection: "stripe",
              stripe_dashboard: { type: "full" },
            },
          }
        : { type: "express" }),
      country: "DE",
      email: input.email ?? undefined,
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: { tenant_id: input.tenantId },
      // Prefill was only verified for direct-charge accounts.
      ...(input.chargeModel === "direct" && input.prefill),
    },
    options,
  );
}

/**
 * Creates a fresh Stripe-hosted onboarding Account Link. Account Links
 * expire quickly and are single-use -- callers must always request a new
 * one rather than caching/reusing an old `url` (this is also how the
 * refresh_url flow is handled: generate a new link and redirect again).
 */
export async function createOnboardingAccountLink(
  stripe: Stripe,
  input: { accountId: string; returnUrl: string; refreshUrl: string },
): Promise<Stripe.AccountLink> {
  return stripe.accountLinks.create({
    account: input.accountId,
    type: "account_onboarding",
    return_url: input.returnUrl,
    refresh_url: input.refreshUrl,
  });
}

export async function retrieveAccount(stripe: Stripe, accountId: string): Promise<Stripe.Account> {
  return stripe.accounts.retrieve(accountId);
}

/** Reduces a Stripe Account object to the fields this app persists/displays. */
export function summarizeAccount(account: Stripe.Account): ConnectAccountSnapshot {
  const chargesEnabled = Boolean(account.charges_enabled);
  const payoutsEnabled = Boolean(account.payouts_enabled);
  const requirements = {
    disabledReason: account.requirements?.disabled_reason ?? null,
    currentlyDueCount: account.requirements?.currently_due?.length ?? 0,
    pastDueCount: account.requirements?.past_due?.length ?? 0,
  };

  return {
    chargesEnabled,
    payoutsEnabled,
    status: deriveConnectAccountStatus({ chargesEnabled, payoutsEnabled, ...requirements }),
    requirementsSummary: summarizeConnectAccountRequirements(requirements),
  };
}

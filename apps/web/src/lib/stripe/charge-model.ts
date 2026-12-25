export type ChargeModel = "destination" | "direct";

export interface StripeChargeScope {
  charge_model: ChargeModel;
  stripe_account_id: string;
}

/** Never fall back to the platform if a direct charge lost its account. */
export function stripeScope(row: StripeChargeScope) {
  if (row.charge_model === "destination") return {};
  if (row.charge_model === "direct" && row.stripe_account_id?.startsWith("acct_")) {
    return { stripeAccount: row.stripe_account_id };
  }
  throw new Error("Missing or invalid Stripe payment scope.");
}

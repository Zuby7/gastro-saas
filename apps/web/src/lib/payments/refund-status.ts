/**
 * Provider refund status -> our `refunds.status`. A refund the provider has
 * accepted but not completed stays `pending`: it keeps reserving its amount and
 * is never shown as refunded.
 */
export type ProviderRefundStatus = "pending" | "succeeded" | "failed";

/** Stripe: succeeded | pending | requires_action | failed | canceled. */
export function mapStripeRefundStatus(status: string | null | undefined): ProviderRefundStatus {
  if (status === "succeeded") return "succeeded";
  if (status === "failed" || status === "canceled") return "failed";
  // pending, requires_action and anything unknown: not finished yet.
  return "pending";
}

/** Mollie: queued | pending | processing | refunded | failed | canceled. */
export function mapMollieRefundStatus(status: string): ProviderRefundStatus {
  if (status === "refunded") return "succeeded";
  if (status === "failed" || status === "canceled") return "failed";
  return "pending";
}

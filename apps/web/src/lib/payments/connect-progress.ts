/** Issue #254: the setup states a restaurant sees, derived from the synced row. */
export type ConnectProgress =
  "not_started" | "disconnected" | "details_missing" | "checking" | "active";

export interface ConnectProgressRow {
  stripe_account_id?: string | null;
  status: "pending" | "restricted" | "enabled";
  requirements_summary: string | null;
  disconnected_at?: string | null;
  last_event_at?: string | null;
}

export function getConnectProgress(account: ConnectProgressRow | null): ConnectProgress {
  if (account?.disconnected_at) return "disconnected";
  if (!account?.stripe_account_id) return "not_started";
  if (account.status === "enabled") return "active";
  // Without any report from Stripe we cannot claim it is checking anything.
  if (!account.last_event_at) return "details_missing";

  // Format: summarizeConnectAccountRequirements() in packages/domain.
  const parts = account.requirements_summary?.split(", ") ?? [];
  const onStripe = parts.every(
    (part) => part.startsWith("disabled_reason=") && /pending_verification|under_review/.test(part),
  );
  return onStripe ? "checking" : "details_missing";
}

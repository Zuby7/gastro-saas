import { describe, expect, it } from "vitest";
import { getConnectProgress, type ConnectProgressRow } from "./connect-progress";

const row: ConnectProgressRow = {
  stripe_account_id: "acct_1",
  status: "pending",
  requirements_summary: null,
  last_event_at: "2026-12-27T10:00:00Z",
};

describe("getConnectProgress", () => {
  it.each([
    [null, "not_started"],
    [{ ...row, stripe_account_id: null }, "not_started"],
    [{ ...row, disconnected_at: "2026-12-27T10:00:00Z" }, "disconnected"],
    [{ ...row, status: "enabled" }, "active"],
    [{ ...row, last_event_at: null }, "details_missing"],
    [{ ...row, requirements_summary: "1 currently_due" }, "details_missing"],
    [{ ...row, requirements_summary: "disabled_reason=rejected.fraud" }, "blocked"],
    [{ ...row, requirements_summary: "disabled_reason=rejected.other, 2 past_due" }, "blocked"],
    [{ ...row, requirements_summary: "disabled_reason=platform_paused" }, "paused_by_platform"],
    [
      { ...row, requirements_summary: "disabled_reason=rejected.platform_fraud, 1 past_due" },
      "rejected_by_platform",
    ],
    [{ ...row, requirements_summary: "disabled_reason=listed" }, "blocked"],
    [{ ...row, requirements_summary: "disabled_reason=under_review" }, "checking"],
    [row, "checking"],
  ] as const)("maps %o to %s", (input, expected) => {
    expect(getConnectProgress(input as ConnectProgressRow | null)).toBe(expected);
  });
});

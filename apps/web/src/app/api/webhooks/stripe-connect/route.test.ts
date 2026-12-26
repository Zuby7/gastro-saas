import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const constructEventMock = vi.fn();
const claimEventMock = vi.fn();
const paymentMock = vi.fn();
vi.mock("@/lib/payments/webhook-service", () => ({
  handleStripePaymentWebhookEvent: (...args: unknown[]) => paymentMock(...args),
}));
const applySnapshotMock = vi.fn();
const disconnectMock = vi.fn();
const auditMock = vi.fn();
const refundMock = vi.fn();
vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/payments/refund-webhook-service", () => ({
  STRIPE_REFUND_EVENT_TYPES: new Set(["charge.refunded", "refund.updated", "refund.failed"]),
  handleStripeRefundEvent: (...args: unknown[]) => refundMock(...args),
}));
const updateWebhookEventMock = vi.fn();

vi.mock("@/lib/stripe/client", () => ({
  createStripeClient: () => ({
    webhooks: { constructEventAsync: constructEventMock },
  }),
  getStripeConnectWebhookSecret: () => "whsec_test",
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    rpc: (fn: string, args: unknown) => {
      if (fn === "claim_payment_webhook_event") return claimEventMock(args);
      if (fn === "apply_connect_account_snapshot") return applySnapshotMock(args);
      if (fn === "disconnect_connect_account") return disconnectMock(args);
      throw new Error(`unexpected rpc ${fn}`);
    },
    from: (table: string) => {
      if (table === "payment_webhook_events") {
        return {
          update: (payload: unknown) => {
            updateWebhookEventMock(payload);
            return { eq: async () => ({ error: null }) };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

function makeRequest(body: string, signature: string | null = "sig_test") {
  const headers: Record<string, string> = {};
  if (signature) headers["stripe-signature"] = signature;
  return new NextRequest("http://localhost/api/webhooks/stripe-connect", {
    method: "POST",
    body,
    headers,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  claimEventMock.mockResolvedValue({ data: [{ already_processed: false }], error: null });
  applySnapshotMock.mockResolvedValue({ data: null, error: null });
  disconnectMock.mockResolvedValue({ data: ["tenant-1"], error: null });
});

describe("POST /api/webhooks/stripe-connect", () => {
  it.each([
    { livemode: true, account: "acct_1" },
    { livemode: false, account: undefined },
  ])("rejects live or misrouted events before claiming them: %j", async (scope) => {
    constructEventMock.mockReturnValue({
      id: "evt_fake",
      type: "checkout.session.completed",
      ...scope,
    });
    const { POST } = await import("./route");
    expect((await POST(makeRequest("{}"))).status).toBe(400);
    expect(claimEventMock).not.toHaveBeenCalled();
  });

  it("rejects requests without a stripe-signature header", async () => {
    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}", null));
    expect(response.status).toBe(400);
    expect(constructEventMock).not.toHaveBeenCalled();
  });

  it("rejects requests with an invalid signature", async () => {
    constructEventMock.mockImplementation(() => {
      throw new Error("invalid signature");
    });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));
    expect(response.status).toBe(400);
    expect(claimEventMock).not.toHaveBeenCalled();
  });

  it("deduplicates a genuinely already-processed event and does not reprocess it", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_1",
      type: "account.updated",
      account: "acct_1",
      created: 1_700_000_000,
    });
    claimEventMock.mockResolvedValue({ data: [{ already_processed: true }], error: null });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));
    const json = await response.json();

    expect(json).toEqual({ received: true, duplicate: true });
    expect(applySnapshotMock).not.toHaveBeenCalled();
  });

  it("dispatches a verified direct charge once and leaves failed deliveries retryable", async () => {
    const event = {
      livemode: false,
      account: "acct_1",
      id: "evt_direct",
      type: "checkout.session.completed",
    };
    constructEventMock.mockReturnValue(event);
    paymentMock.mockRejectedValueOnce(new Error("db offline"));
    const { POST } = await import("./route");
    expect((await POST(makeRequest("raw body"))).status).toBe(500);
    expect(updateWebhookEventMock).not.toHaveBeenCalled();
    expect((await POST(makeRequest("raw body"))).status).toBe(200);
    expect(constructEventMock).toHaveBeenCalledWith("raw body", "sig_test", "whsec_test");
    expect(paymentMock).toHaveBeenCalledWith(expect.anything(), event);
    claimEventMock.mockResolvedValueOnce({ data: [{ already_processed: true }] });
    await POST(makeRequest("raw body"));
    expect(paymentMock).toHaveBeenCalledTimes(2);
    expect(updateWebhookEventMock).toHaveBeenCalledTimes(1);
  });

  it("updates payment_accounts on a verified account.updated event", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_2",
      type: "account.updated",
      account: "acct_1",
      created: 1_700_000_000,
      data: {
        object: {
          id: "acct_1",
          charges_enabled: true,
          payouts_enabled: true,
          requirements: { disabled_reason: null, currently_due: [], past_due: [] },
        },
      },
    });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));
    const json = await response.json();

    expect(json).toEqual({ received: true });
    expect(applySnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({
        p_stripe_account_id: "acct_1",
        p_event_at: new Date(1_700_000_000 * 1000).toISOString(),
        p_status: "enabled",
        p_charges_enabled: true,
        p_payouts_enabled: true,
      }),
    );
    expect(updateWebhookEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("ignores unrelated event types but still dedups/acknowledges them", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_3",
      type: "capability.updated",
      account: "acct_1",
      created: 1_700_000_000,
    });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));

    expect(await response.json()).toEqual({ received: true });
    expect(applySnapshotMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it("marks exactly the account of event.account as not chargeable on deauthorization", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_deauth",
      type: "account.application.deauthorized",
      account: "acct_1",
      created: 1_700_000_000,
      // The object is the application, not the account.
      data: { object: { id: "ca_platform", object: "application" } },
    });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));

    expect(response.status).toBe(200);
    expect(disconnectMock).toHaveBeenCalledExactlyOnceWith({
      p_stripe_account_id: "acct_1",
      p_event_at: new Date(1_700_000_000 * 1000).toISOString(),
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: "tenant-1", action: "payment_account.disconnected" }),
    );
  });

  it("leaves a failed deauthorization retryable", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_deauth",
      type: "account.application.deauthorized",
      account: "acct_1",
      created: 1_700_000_000,
    });
    disconnectMock.mockResolvedValue({ data: null, error: { message: "db" } });

    const { POST } = await import("./route");
    expect((await POST(makeRequest("{}"))).status).toBe(500);
    expect(updateWebhookEventMock).not.toHaveBeenCalled();
  });

  it.each(["charge.refunded", "refund.updated", "refund.failed"])(
    "routes %s to the refund handler",
    async (type) => {
      const event = { livemode: false, id: "evt_r", type, account: "acct_1", created: 1 };
      constructEventMock.mockReturnValue(event);

      const { POST } = await import("./route");
      expect((await POST(makeRequest("{}"))).status).toBe(200);
      expect(refundMock).toHaveBeenCalledWith(expect.anything(), event);
      expect(paymentMock).not.toHaveBeenCalled();
    },
  );

  it("claim RPC failure is a hard error (never silently swallowed)", async () => {
    constructEventMock.mockReturnValue({
      livemode: false,
      id: "evt_4",
      type: "account.updated",
      account: "acct_1",
      created: 1,
    });
    claimEventMock.mockResolvedValue({ data: null, error: { message: "db error" } });

    const { POST } = await import("./route");
    const response = await POST(makeRequest("{}"));
    expect(response.status).toBe(500);
    expect(applySnapshotMock).not.toHaveBeenCalled();
  });

  // Regression test for the epic-7 batch review finding: a plain
  // unique-violation-means-duplicate dedup check made a claimed-but-never-
  // completed row permanently unreclaimable by Stripe's own retry of the
  // same event id. `claim_payment_webhook_event()` fixes this by only
  // reporting `already_processed: true` once processing genuinely finished
  // (the DB-level claim/reclaim semantics are covered by the integration
  // test; this proves the route's own reprocess-vs-duplicate branching).
  describe("retry semantics (epic-7 batch review fix)", () => {
    it("first delivery: processing throws -> 500, event left reclaimable (processed_at update never called)", async () => {
      constructEventMock.mockReturnValue({
        livemode: false,
        id: "evt_retry",
        type: "account.updated",
        account: "acct_1",
        created: 1_700_000_000,
        data: { object: { id: "acct_1", charges_enabled: true, payouts_enabled: true } },
      });
      applySnapshotMock.mockRejectedValueOnce(new Error("transient db blip"));

      const { POST } = await import("./route");
      const response = await POST(makeRequest("{}"));

      expect(response.status).toBe(500);
      expect(updateWebhookEventMock).not.toHaveBeenCalled();
    });

    it("second delivery of the SAME event id (still unprocessed) is genuinely reprocessed", async () => {
      const event = {
        livemode: false,
        id: "evt_retry",
        type: "account.updated",
        account: "acct_1",
        created: 1_700_000_000,
        data: { object: { id: "acct_1", charges_enabled: true, payouts_enabled: true } },
      };
      constructEventMock.mockReturnValue(event);
      // Claim RPC reports not-yet-processed both times (the DB row was
      // claimed but never reached processed_at after the first failure).
      claimEventMock.mockResolvedValue({ data: [{ already_processed: false }], error: null });

      const { POST } = await import("./route");
      const response = await POST(makeRequest("{}"));
      const json = await response.json();

      expect(json).toEqual({ received: true });
      expect(applySnapshotMock).toHaveBeenCalledTimes(1);
      expect(updateWebhookEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ processed_at: expect.any(String) }),
      );
    });

    it("third delivery of an already-successfully-processed event is a true no-op duplicate", async () => {
      constructEventMock.mockReturnValue({
        livemode: false,
        id: "evt_retry",
        type: "account.updated",
        account: "acct_1",
        created: 1_700_000_000,
      });
      claimEventMock.mockResolvedValue({ data: [{ already_processed: true }], error: null });

      const { POST } = await import("./route");
      const response = await POST(makeRequest("{}"));
      const json = await response.json();

      expect(json).toEqual({ received: true, duplicate: true });
      expect(applySnapshotMock).not.toHaveBeenCalled();
    });
  });
});

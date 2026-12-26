import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MollieNotConnectedError } from "@/lib/mollie/tokens";
import type { MolliePayment } from "@/lib/mollie/client";

const getMolliePaymentMock = vi.fn();
const getAccessMock = vi.fn();
const auditMock = vi.fn();
const emailMock = vi.fn();

vi.mock("@/lib/mollie/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mollie/client")>();
  return { ...actual, getMolliePayment: (...args: unknown[]) => getMolliePaymentMock(...args) };
});
vi.mock("@/lib/mollie/tokens", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mollie/tokens")>();
  return { ...actual, getMollieAccessForTenant: (...args: unknown[]) => getAccessMock(...args) };
});
const syncRefundsMock = vi.fn();
vi.mock("./mollie-refund-sync", () => ({
  syncMollieRefunds: (...args: unknown[]) => syncRefundsMock(...args),
}));
vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/notifications/order-confirmation-email", () => ({
  sendOrderConfirmationEmail: (...args: unknown[]) => emailMock(...args),
}));

import { handleMolliePaymentWebhook } from "./mollie-webhook-service";

interface State {
  payment: Record<string, unknown> | null;
  order: Record<string, unknown> | null;
  rpcResult: boolean;
  /** Order/payment status another process committed before a declined RPC. */
  movedOn?: { order: string; payment?: string };
  /** The row is already `paid` in the database although we read `pending`. */
  settledConcurrently?: boolean;
  paymentError?: { message: string } | null;
  orderError?: { message: string } | null;
}

let state: State;
const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
const paymentUpdates: Array<Record<string, unknown>> = [];
const statusEvents: Array<Record<string, unknown>> = [];
const statusFilters: Array<[string, unknown]> = [];

function fakeAdmin(): SupabaseClient {
  return {
    from: (table: string) => {
      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: state.payment,
                  error: state.paymentError ?? null,
                }),
              }),
            }),
          }),
          update: (values: Record<string, unknown>) => {
            paymentUpdates.push(values);
            const query = {
              eq: (column: string, value: unknown) => {
                if (column !== "id") statusFilters.push([column, value]);
                return query;
              },
              in: (column: string, values: unknown) => {
                statusFilters.push([column, values]);
                return query;
              },
              select: async () => ({
                data: state.settledConcurrently ? [] : [{ id: "pay-1" }],
                error: null,
              }),
            };
            return query;
          },
        };
      }
      if (table === "orders") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: state.order, error: state.orderError ?? null }),
            }),
          }),
        };
      }
      if (table === "order_status_events") {
        return {
          insert: async (values: Record<string, unknown>) => {
            statusEvents.push(values);
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (state.movedOn) {
        state.order!.status = state.movedOn.order;
        state.payment!.status = state.movedOn.payment ?? state.payment!.status;
      }
      return { data: state.rpcResult, error: null };
    },
  } as unknown as SupabaseClient;
}

function molliePayment(overrides: Partial<MolliePayment> = {}): MolliePayment {
  return {
    id: "tr_abc123",
    status: "paid",
    amountCents: 1234,
    currency: "EUR",
    method: "paypal",
    mode: "test",
    profileId: "pfl_1",
    metadata: { orderId: "order-1", tenantId: "tenant-1" },
    checkoutUrl: null,
    ...overrides,
  };
}

beforeEach(() => {
  state = {
    payment: {
      id: "pay-1",
      tenant_id: "tenant-1",
      order_id: "order-1",
      amount_cents: 1234,
      currency: "EUR",
      status: "pending",
      provider: "mollie",
    },
    order: {
      id: "order-1",
      tenant_id: "tenant-1",
      status: "awaiting_payment",
      total_cents: 1234,
      currency: "EUR",
    },
    rpcResult: true,
  };
  rpcCalls.length = 0;
  paymentUpdates.length = 0;
  statusEvents.length = 0;
  statusFilters.length = 0;
  getMolliePaymentMock.mockReset().mockResolvedValue(molliePayment());
  getAccessMock.mockReset().mockResolvedValue({ accessToken: "tok", profileId: "pfl_1" });
  auditMock.mockReset();
  emailMock.mockReset();
  syncRefundsMock.mockReset();
  vi.unstubAllEnvs();
});

const flaggedActions = () =>
  auditMock.mock.calls.map((call) => (call[1] as { action: string }).action);

describe("handleMolliePaymentWebhook", () => {
  it("marks the order received and the payment paid exactly once via the atomic RPC", async () => {
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");

    expect(rpcCalls).toEqual([
      {
        fn: "mark_order_received_and_paid",
        args: {
          p_tenant_id: "tenant-1",
          p_order_id: "order-1",
          p_payment_id: "pay-1",
          p_stripe_payment_intent_id: null,
        },
      },
    ]);
    expect(getAccessMock).toHaveBeenCalledWith(expect.anything(), "tenant-1");
    expect(getMolliePaymentMock).toHaveBeenCalledWith("tok", "tr_abc123");
    expect(flaggedActions()).toContain("payment_confirmed");
  });

  it("is idempotent: a replay for an already paid payment changes nothing and never calls Mollie", async () => {
    state.payment!.status = "paid";
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(getMolliePaymentMock).not.toHaveBeenCalled();
  });

  it("settles open refunds when Mollie calls again for an already paid payment", async () => {
    state.payment!.status = "paid";
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");

    expect(syncRefundsMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: "tenant-1",
      orderId: "order-1",
      paymentId: "pay-1",
      molliePaymentId: "tr_abc123",
    });
    expect(rpcCalls.filter((call) => call.fn === "mark_order_received_and_paid")).toHaveLength(0);
    expect(paymentUpdates).toHaveLength(0);
  });

  it("lets a failed refund lookup surface so Mollie retries", async () => {
    state.payment!.status = "paid";
    syncRefundsMock.mockRejectedValueOnce(new Error("mollie down"));
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow();
  });

  it("is idempotent when the order already moved on (race): no second paid transition", async () => {
    state.order!.status = "received";
    // Settled by this payment: a concurrent delivery committed after our read,
    // so the status filter of the flag update matches no row.
    state.settledConcurrently = true;
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(statusFilters).toEqual([["status", ["pending", "failed", "cancelled"]]]);
    expect(flaggedActions()).toEqual([]);
  });

  it("acknowledges unknown payment ids silently without calling Mollie", async () => {
    state.payment = null;
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_unknown")).resolves.toBeUndefined();
    expect(getAccessMock).not.toHaveBeenCalled();
    expect(getMolliePaymentMock).not.toHaveBeenCalled();
    expect(rpcCalls).toHaveLength(0);
  });

  it.each([
    ["amount", { amountCents: 1 }],
    ["currency", { currency: "USD" }],
  ])("flags (never pays) on %s mismatch", async (_name, override) => {
    getMolliePaymentMock.mockResolvedValue(molliePayment(override));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);
    expect(flaggedActions()).toContain("payment_amount_mismatch_flagged");
  });

  it("flags (never pays) when metadata.orderId does not match our row", async () => {
    getMolliePaymentMock.mockResolvedValue(
      molliePayment({ metadata: { orderId: "other-order", tenantId: "tenant-1" } }),
    );
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(flaggedActions()).toContain("payment_webhook_tenant_mismatch_flagged");
  });

  it("flags (never pays) when the payment belongs to another tenant (metadata or profile)", async () => {
    getMolliePaymentMock.mockResolvedValue(
      molliePayment({ metadata: { orderId: "order-1", tenantId: "tenant-2" } }),
    );
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);

    auditMock.mockReset();
    paymentUpdates.length = 0;
    getMolliePaymentMock.mockResolvedValue(molliePayment({ profileId: "pfl_other" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(flaggedActions()).toContain("payment_webhook_tenant_mismatch_flagged");
  });

  it("flags a mollie payment id mismatch in the fetched payment", async () => {
    getMolliePaymentMock.mockResolvedValue(molliePayment({ id: "tr_different" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
  });

  it("flags a live payment while live mode is not allowed, and a non-PayPal method", async () => {
    getMolliePaymentMock.mockResolvedValue(molliePayment({ mode: "live" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);

    paymentUpdates.length = 0;
    getMolliePaymentMock.mockResolvedValue(molliePayment({ method: "creditcard" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);
  });

  it("rejects a live payment even when MOLLIE_LIVE_ALLOWED=1", async () => {
    vi.stubEnv("MOLLIE_LIVE_ALLOWED", "1");
    getMolliePaymentMock.mockResolvedValue(molliePayment({ mode: "live" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
  });

  it.each(["open", "pending", "authorized"])("does nothing for status %s", async (status) => {
    getMolliePaymentMock.mockResolvedValue(molliePayment({ status }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toHaveLength(0);
    expect(statusEvents).toHaveLength(0);
  });

  it.each([
    ["failed", "failed"],
    ["canceled", "failed"],
    ["expired", "cancelled"],
  ])(
    "cancels the awaiting order on Mollie status %s (payment -> %s)",
    async (status, paymentStatus) => {
      getMolliePaymentMock.mockResolvedValue(molliePayment({ status }));
      await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
      expect(statusEvents).toEqual([
        expect.objectContaining({ from_status: "awaiting_payment", to_status: "cancelled" }),
      ]);
      expect(paymentUpdates).toEqual([{ status: paymentStatus }]);
      expect(rpcCalls).toHaveLength(0);
    },
  );

  it("closes a still pending payment when its order is already cancelled (redelivery, #209)", async () => {
    state.order!.status = "cancelled";
    getMolliePaymentMock.mockResolvedValue(molliePayment({ status: "expired" }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(statusEvents).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "cancelled" }]);
    expect(statusFilters).toEqual([["status", "pending"]]);
  });

  it("flags a paid payment that arrives after the order was cancelled", async () => {
    state.order!.status = "cancelled";
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(flaggedActions()).toContain("payment_after_order_cancelled_flagged");
  });

  it("leaves a possibly paid payment pending and retries (5xx) when the restaurant is not connected, with an accurately named audit event", async () => {
    getAccessMock.mockRejectedValue(new MollieNotConnectedError());
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow(
      /will be retried/,
    );
    expect(getMolliePaymentMock).not.toHaveBeenCalled();
    expect(rpcCalls).toHaveLength(0);
    // Never irreversibly flagged for something we could not even verify.
    expect(paymentUpdates).toHaveLength(0);
    expect(flaggedActions()).toEqual(["mollie_payment_unverifiable_not_connected"]);
  });

  it("throws (5xx, Mollie retries) on a payments lookup DB error instead of answering neutrally", async () => {
    state.paymentError = { message: "connection reset" };
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow(
      /payments lookup failed/,
    );
    expect(getMolliePaymentMock).not.toHaveBeenCalled();
  });

  it("throws on an order lookup DB error, but only a genuinely missing payment is a neutral no-op", async () => {
    state.orderError = { message: "timeout" };
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow(
      /order lookup failed/,
    );
    expect(rpcCalls).toHaveLength(0);

    state.payment = null;
    state.paymentError = null;
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_none")).resolves.toBeUndefined();
  });

  it("requires profile id and method to be present: missing means mismatch and flags", async () => {
    getMolliePaymentMock.mockResolvedValue(molliePayment({ profileId: null }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);

    paymentUpdates.length = 0;
    getAccessMock.mockResolvedValue({ accessToken: "tok", profileId: null });
    getMolliePaymentMock.mockResolvedValue(molliePayment());
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);

    paymentUpdates.length = 0;
    getAccessMock.mockResolvedValue({ accessToken: "tok", profileId: "pfl_1" });
    getMolliePaymentMock.mockResolvedValue(molliePayment({ method: null }));
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(rpcCalls).toHaveLength(0);
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);
  });

  it("propagates unexpected Mollie/DB failures so the route can answer 5xx", async () => {
    getMolliePaymentMock.mockRejectedValue(new Error("mollie down"));
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow(
      "mollie down",
    );
  });

  it("flags the payment when the order was cancelled while it was being confirmed", async () => {
    state.rpcResult = false;
    state.movedOn = { order: "cancelled" };
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(paymentUpdates).toEqual([{ status: "flagged_for_review" }]);
    expect(flaggedActions()).toEqual(["payment_after_order_cancelled_flagged"]);
    expect(auditMock.mock.calls[0]![1]).toMatchObject({
      metadata: { provider: "mollie", molliePaymentId: "tr_abc123" },
    });
  });

  it("flags the payment when another payment settled the order meanwhile", async () => {
    state.rpcResult = false;
    state.movedOn = { order: "received" };
    await handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123");
    expect(flaggedActions()).toEqual(["payment_for_settled_order_flagged"]);
  });

  it("throws (Mollie retries) when the RPC declines although the order still awaits payment", async () => {
    state.rpcResult = false;
    await expect(handleMolliePaymentWebhook(fakeAdmin(), "tr_abc123")).rejects.toThrow(/declined/);
    expect(paymentUpdates).toHaveLength(0);
  });
});

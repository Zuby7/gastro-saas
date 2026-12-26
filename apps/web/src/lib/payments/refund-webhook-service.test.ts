import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.fn();
const auditMock = vi.fn();
const fetchPaymentMock = vi.fn();
const fetchOrderMock = vi.fn();
vi.mock("@/lib/stripe/client", () => ({
  createStripeClient: () => ({ refunds: { list: (...args: unknown[]) => listMock(...args) } }),
}));
vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("./webhook-service", () => ({
  fetchPaymentByPaymentIntentId: (...args: unknown[]) => fetchPaymentMock(...args),
  fetchOrder: (...args: unknown[]) => fetchOrderMock(...args),
}));

import { handleStripeRefundEvent } from "./refund-webhook-service";

const APP_REFUND_ID = "11111111-1111-4111-8111-111111111111";
const rpcMock = vi.fn();
const admin = { rpc: (...args: unknown[]) => rpcMock(...args) } as unknown as SupabaseClient;

const refund = (overrides: Record<string, unknown> = {}) => ({
  id: "re_1",
  amount: 500,
  currency: "eur",
  status: "succeeded",
  payment_intent: "pi_1",
  metadata: { refund_id: APP_REFUND_ID },
  ...overrides,
});

const event = (type: string, object: unknown, account: string | null = "acct_1") =>
  ({ id: "evt_1", type, account, data: { object } }) as unknown as Stripe.Event;

function payment(chargeModel: "direct" | "destination") {
  return {
    id: "pay-1",
    tenantId: "tenant-1",
    orderId: "order-1",
    stripeAccountId: "acct_1",
    chargeModel,
    currency: "EUR",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchPaymentMock.mockResolvedValue(payment("direct"));
  fetchOrderMock.mockResolvedValue({ id: "order-1", tenantId: "tenant-1" });
  rpcMock.mockResolvedValue({
    data: [{ refund_id: "refund-1", changed: true, created: false }],
    error: null,
  });
});

describe("handleStripeRefundEvent", () => {
  it.each([
    ["refund.updated", "succeeded", "succeeded"],
    ["refund.updated", "requires_action", "pending"],
    ["refund.failed", "failed", "failed"],
    ["refund.updated", "canceled", "failed"],
  ])("records %s with status %s as %s", async (type, stripeStatus, status) => {
    await handleStripeRefundEvent(admin, event(type, refund({ status: stripeStatus })));

    expect(rpcMock).toHaveBeenCalledWith("record_provider_refund", {
      p_payment_id: "pay-1",
      p_provider_refund_id: "re_1",
      p_amount_cents: 500,
      p_currency: "EUR",
      p_status: status,
      p_app_refund_id: APP_REFUND_ID,
    });
    expect(listMock).not.toHaveBeenCalled();
  });

  it("reads the refunds of a charge.refunded event on the restaurant account", async () => {
    listMock.mockResolvedValue({ data: [refund(), refund({ id: "re_dash", metadata: {} })] });
    rpcMock.mockResolvedValue({
      data: [{ refund_id: "refund-2", changed: true, created: true }],
      error: null,
    });

    await handleStripeRefundEvent(admin, event("charge.refunded", { payment_intent: "pi_1" }));

    expect(listMock).toHaveBeenCalledWith(
      { payment_intent: "pi_1", limit: 100 },
      { stripeAccount: "acct_1" },
    );
    expect(rpcMock).toHaveBeenLastCalledWith(
      "record_provider_refund",
      expect.objectContaining({ p_provider_refund_id: "re_dash", p_app_refund_id: null }),
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "payment.refund_recorded_from_provider" }),
    );
  });

  it("accepts platform events for destination charges, without an account header", async () => {
    fetchPaymentMock.mockResolvedValue(payment("destination"));
    listMock.mockResolvedValue({ data: [refund()] });

    await handleStripeRefundEvent(
      admin,
      event("charge.refunded", { payment_intent: "pi_1" }, null),
    );

    expect(listMock).toHaveBeenCalledWith({ payment_intent: "pi_1", limit: 100 }, {});
    expect(rpcMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["direct", "acct_other"],
    ["direct", null],
    ["destination", "acct_1"],
  ] as const)("ignores a %s payment event from account %s", async (model, account) => {
    fetchPaymentMock.mockResolvedValue(payment(model));
    await handleStripeRefundEvent(admin, event("refund.updated", refund(), account));
    expect(rpcMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("ignores a payment whose order belongs to another tenant", async () => {
    fetchOrderMock.mockResolvedValue({ id: "order-1", tenantId: "tenant-2" });
    await handleStripeRefundEvent(admin, event("refund.updated", refund()));
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("ignores charges that are not ours", async () => {
    fetchPaymentMock.mockResolvedValue(null);
    await handleStripeRefundEvent(admin, event("refund.updated", refund()));
    expect(rpcMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("writes no audit entry for a repeated or stale delivery", async () => {
    rpcMock.mockResolvedValue({
      data: [{ refund_id: "refund-1", changed: false, created: false }],
      error: null,
    });
    await handleStripeRefundEvent(admin, event("refund.updated", refund()));
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("throws when recording fails so Stripe retries", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "db down" } });
    await expect(handleStripeRefundEvent(admin, event("refund.updated", refund()))).rejects.toThrow(
      /db down/,
    );
  });
});

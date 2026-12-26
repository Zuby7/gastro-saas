import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.fn();
const accessMock = vi.fn();
const auditMock = vi.fn();
vi.mock("@/lib/mollie/client", () => ({
  listMollieRefunds: (...args: unknown[]) => listMock(...args),
}));
vi.mock("@/lib/mollie/tokens", () => ({
  getMollieAccessForTenant: (...args: unknown[]) => accessMock(...args),
}));
vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));

import { syncMollieRefunds } from "./mollie-refund-sync";

const params = {
  tenantId: "tenant-1",
  orderId: "order-1",
  paymentId: "pay-1",
  molliePaymentId: "tr_abc",
};
const filters: Array<[string, unknown]> = [];
const rpcMock = vi.fn();
let open: Array<{ id: string; stripe_refund_id: string; amount_cents: number }>;

function fakeAdmin() {
  const chain = {
    eq: (column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    },
    not: () => chain,
    returns: async () => ({ data: open, error: null }),
  };
  return {
    from: () => ({ select: () => chain }),
    rpc: (...args: unknown[]) => rpcMock(...args),
  } as unknown as SupabaseClient;
}

beforeEach(() => {
  vi.clearAllMocks();
  filters.length = 0;
  open = [{ id: "refund-1", stripe_refund_id: "re_1", amount_cents: 500 }];
  accessMock.mockResolvedValue({ accessToken: "tok" });
  rpcMock.mockResolvedValue({ data: true, error: null });
});

describe("syncMollieRefunds", () => {
  it.each([
    ["refunded", "succeeded"],
    ["failed", "failed"],
    ["canceled", "failed"],
  ])("settles a %s refund as %s for this tenant's payment only", async (remote, status) => {
    listMock.mockResolvedValue([{ id: "re_1", status: remote }]);
    await syncMollieRefunds(fakeAdmin(), params);

    expect(filters).toEqual(
      expect.arrayContaining([
        ["tenant_id", "tenant-1"],
        ["payment_id", "pay-1"],
      ]),
    );
    expect(accessMock).toHaveBeenCalledWith(expect.anything(), "tenant-1");
    expect(rpcMock).toHaveBeenCalledWith("apply_refund_status", {
      p_refund_id: "refund-1",
      p_status: status,
      p_provider_refund_id: "re_1",
    });
    expect(auditMock).toHaveBeenCalledOnce();
  });

  it.each(["queued", "pending", "processing"])("leaves a %s refund open", async (remote) => {
    listMock.mockResolvedValue([{ id: "re_1", status: remote }]);
    await syncMollieRefunds(fakeAdmin(), params);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("does not call Mollie without open refunds", async () => {
    open = [];
    await syncMollieRefunds(fakeAdmin(), params);
    expect(accessMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("writes no second audit entry when the status was already applied", async () => {
    listMock.mockResolvedValue([{ id: "re_1", status: "refunded" }]);
    rpcMock.mockResolvedValue({ data: false, error: null });
    await syncMollieRefunds(fakeAdmin(), params);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("throws when the status cannot be stored", async () => {
    listMock.mockResolvedValue([{ id: "re_1", status: "refunded" }]);
    rpcMock.mockResolvedValue({ data: null, error: { message: "db" } });
    await expect(syncMollieRefunds(fakeAdmin(), params)).rejects.toThrow();
  });
});

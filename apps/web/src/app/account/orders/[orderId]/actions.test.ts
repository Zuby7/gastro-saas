import { beforeEach, describe, expect, it, vi } from "vitest";

const getUserMock = vi.fn();
const rpcMock = vi.fn();
const fromMock = vi.fn();
const issueRefundForOrderMock = vi.fn();
const redirectMock = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

const syncRefundsMock = vi.fn();
vi.mock("@/lib/payments/mollie-refund-sync", () => ({
  syncMollieRefunds: (...args: unknown[]) => syncRefundsMock(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({ admin: true }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => redirectMock(url),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: getUserMock },
    from: fromMock,
    rpc: rpcMock,
  }),
}));

vi.mock("@/lib/payments/refund-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/payments/refund-service")>(
    "@/lib/payments/refund-service",
  );
  return {
    ...actual,
    issueRefundForOrder: (...args: unknown[]) => issueRefundForOrderMock(...args),
  };
});

function membershipTable() {
  return {
    select: () => ({
      eq: () => ({
        limit: () => ({
          maybeSingle: async () => ({
            data: { tenant_id: "tenant-1", role: "owner" },
            error: null,
          }),
        }),
      }),
    }),
  };
}

function refundFormData(overrides: Partial<Record<string, string>> = {}): FormData {
  const fd = new FormData();
  fd.set("orderId", overrides.orderId ?? "11111111-1111-4111-8111-111111111111");
  fd.set("amountEuro", overrides.amountEuro ?? "5,00");
  fd.set("reason", overrides.reason ?? "Kunde unzufrieden");
  fd.set("requestToken", overrides.requestToken ?? "33333333-3333-4333-8333-333333333333");
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  getUserMock.mockResolvedValue({ data: { user: { id: "user-1" } } });
  fromMock.mockImplementation((table: string) => {
    if (table === "tenant_memberships") {
      return membershipTable();
    }
    throw new Error(`unexpected table: ${table}`);
  });
});

describe("issueRefundAction", () => {
  it("denies issuing a refund when the caller lacks payments.refund (permission-denied case)", async () => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") {
        return { data: null, error: { message: "insufficient_privilege" } };
      }
      throw new Error(`unexpected rpc: ${fn}`);
    });

    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData());

    expect(result.error).toContain("nicht die erforderliche Berechtigung");
    expect(issueRefundForOrderMock).not.toHaveBeenCalled();
  });

  it("rejects invalid input (non-numeric amount, empty reason) before checking permissions", async () => {
    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction(
      {},
      refundFormData({ amountEuro: "not-a-number", reason: "" }),
    );

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.amountEuro).toBeDefined();
    expect(result.fieldErrors?.reason).toBeDefined();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([
    ["5", 500],
    ["12,50", 1250],
    ["12.50", 1250],
    ["1.250,00", 125000],
  ])("converts the euro input %j to %i cents on the server", async (input, cents) => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") return { data: null, error: null };
      throw new Error(`unexpected rpc: ${fn}`);
    });
    issueRefundForOrderMock.mockResolvedValue({
      refundId: "refund-1",
      stripeRefundId: "re_test_abc",
      amountCents: cents,
    });

    const { issueRefundAction } = await import("./actions");
    await issueRefundAction({}, refundFormData({ amountEuro: input }));

    expect(issueRefundForOrderMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountCents: cents }),
    );
  });

  it.each(["0", "0,00", "-5", "12,505", "", "abc"])(
    "rejects the invalid euro amount %j with a field error",
    async (input) => {
      const { issueRefundAction } = await import("./actions");
      const result = await issueRefundAction({}, refundFormData({ amountEuro: input }));

      expect(result.fieldErrors?.amountEuro).toBeDefined();
      expect(issueRefundForOrderMock).not.toHaveBeenCalled();
    },
  );

  it("issues a refund scoped to the caller's own tenant when authorized", async () => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") return { data: null, error: null };
      throw new Error(`unexpected rpc: ${fn}`);
    });
    issueRefundForOrderMock.mockResolvedValue({
      refundId: "refund-1",
      stripeRefundId: "re_test_abc",
      amountCents: 500,
    });

    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData());

    expect(result.success).toBeDefined();
    expect(issueRefundForOrderMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: "tenant-1",
        actorUserId: "user-1",
        amountCents: 500,
        reason: "Kunde unzufrieden",
        requestToken: "33333333-3333-4333-8333-333333333333",
      }),
    );
  });

  it("rejects a missing/invalid (non-UUID) request token before checking permissions (issue #97, risk:payment)", async () => {
    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData({ requestToken: "not-a-uuid" }));

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.requestToken).toBeDefined();
    expect(rpcMock).not.toHaveBeenCalled();
    expect(issueRefundForOrderMock).not.toHaveBeenCalled();
  });

  // Issue #97, risk:payment: two rapid double-clicks submit the identical
  // client-generated request token -- the server (via refund-service.ts's
  // unique-constraint-backed DuplicateRefundRequestError) must surface a
  // clear, specific error rather than silently creating a second refund.
  it("surfaces a clear error when the same request token is submitted twice (double-click double-submit)", async () => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") return { data: null, error: null };
      throw new Error(`unexpected rpc: ${fn}`);
    });
    const { DuplicateRefundRequestError } = await import("@/lib/payments/refund-service");
    issueRefundForOrderMock.mockRejectedValue(new DuplicateRefundRequestError());

    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData());

    expect(result.error).toMatch(/bereits übermittelt/);
  });

  it("surfaces a clear error when the requested amount would exceed the remaining refundable amount", async () => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") return { data: null, error: null };
      throw new Error(`unexpected rpc: ${fn}`);
    });
    const { RefundExceedsRemainingAmountError } = await import("@/lib/payments/refund-service");
    issueRefundForOrderMock.mockRejectedValue(new RefundExceedsRemainingAmountError());

    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData({ amountEuro: "9999,99" }));

    expect(result.error).toMatch(/übersteigt/);
  });

  it("surfaces a clear, specific error (not the generic retry message) when an unconfirmed refund already awaits manual reconciliation for this payment (epic-7 cycle-2 fix)", async () => {
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === "require_tenant_permission") return { data: null, error: null };
      throw new Error(`unexpected rpc: ${fn}`);
    });
    const { RefundAwaitingReconciliationError } = await import("@/lib/payments/refund-service");
    issueRefundForOrderMock.mockRejectedValue(new RefundAwaitingReconciliationError());

    const { issueRefundAction } = await import("./actions");
    const result = await issueRefundAction({}, refundFormData({ amountEuro: "1" }));

    expect(result.error).toMatch(/manuell.*(geprüft|prüfen)/i);
  });
});

describe("refreshRefundStatusAction", () => {
  const orderId = "11111111-1111-4111-8111-111111111111";
  const formData = () => {
    const fd = new FormData();
    fd.set("orderId", orderId);
    return fd;
  };

  function paymentsTable(data: unknown, filters: Array<[string, unknown]>) {
    const chain = {
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => ({ data, error: null }),
    };
    return { select: () => chain };
  }

  it("requires payments.refund", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "insufficient_privilege" } });
    const { refreshRefundStatusAction } = await import("./actions");

    const result = await refreshRefundStatusAction({}, formData());

    expect(result.error).toContain("Berechtigung");
    expect(syncRefundsMock).not.toHaveBeenCalled();
  });

  it("syncs only the session tenant's payment", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    const filters: Array<[string, unknown]> = [];
    fromMock.mockImplementation((table: string) =>
      table === "tenant_memberships"
        ? membershipTable()
        : paymentsTable({ id: "pay-1", mollie_payment_id: "tr_abc" }, filters),
    );
    const { refreshRefundStatusAction } = await import("./actions");

    const result = await refreshRefundStatusAction({}, formData());

    expect(result.success).toBeDefined();
    expect(filters).toContainEqual(["tenant_id", "tenant-1"]);
    expect(syncRefundsMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: "tenant-1",
      orderId,
      paymentId: "pay-1",
      molliePaymentId: "tr_abc",
    });
  });

  it("does nothing for an order without a PayPal payment of this tenant", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    fromMock.mockImplementation((table: string) =>
      table === "tenant_memberships" ? membershipTable() : paymentsTable(null, []),
    );
    const { refreshRefundStatusAction } = await import("./actions");

    expect((await refreshRefundStatusAction({}, formData())).error).toBeDefined();
    expect(syncRefundsMock).not.toHaveBeenCalled();
  });
});

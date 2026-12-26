import { beforeEach, describe, expect, it, vi } from "vitest";

const createCheckoutSessionMock = vi.fn();
const retrieveCheckoutSessionMock = vi.fn();
const recordOrderAuditEventMock = vi.fn();

vi.mock("@/lib/stripe/client", () => ({
  createStripeClient: () => ({
    checkout: {
      sessions: {
        create: (...args: unknown[]) => createCheckoutSessionMock(...args),
        retrieve: (...args: unknown[]) => retrieveCheckoutSessionMock(...args),
      },
    },
  }),
}));

vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => recordOrderAuditEventMock(...args),
}));

interface FakeState {
  order: {
    id: string;
    tenant_id: string;
    status: string;
    total_cents: number;
    currency: string;
  } | null;
  paymentAccount: {
    charge_model: string;
    stripe_account_id: string;
    charges_enabled: boolean;
  } | null;
  paymentsInsertError: { code: string; message: string } | null;
  tenantName: string | null;
  orderItems: Array<{ dish_name_snapshot: string; quantity: number }>;
  existingPayments: Array<{
    charge_model: string;
    stripe_account_id: string;
    stripe_checkout_session_id: string;
    created_at: string;
  }>;
}

let state: FakeState;
const paymentsInsertCalls: unknown[] = [];

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    from: (table: string) => {
      if (table === "orders") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: state.order,
                  error: state.order ? null : { message: "not found" },
                }),
              }),
            }),
          }),
        };
      }
      if (table === "payment_accounts") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: state.paymentAccount, error: null }),
            }),
          }),
        };
      }
      if (table === "tenants") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: state.tenantName === null ? null : { name: state.tenantName },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "order_items") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({ returns: async () => ({ data: state.orderItems, error: null }) }),
            }),
          }),
        };
      }
      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  returns: async () => ({ data: state.existingPayments, error: null }),
                }),
              }),
            }),
          }),
          insert: async (payload: unknown) => {
            paymentsInsertCalls.push(payload);
            return { error: state.paymentsInsertError };
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  paymentsInsertCalls.length = 0;
  state = {
    order: {
      id: "order-1",
      tenant_id: "tenant-1",
      status: "awaiting_payment",
      total_cents: 2599,
      currency: "EUR",
    },
    paymentAccount: {
      charge_model: "destination",
      stripe_account_id: "acct_123",
      charges_enabled: true,
    },
    paymentsInsertError: null,
    tenantName: "Trattoria Roma",
    orderItems: [
      { dish_name_snapshot: "Pizza Margherita", quantity: 2 },
      { dish_name_snapshot: "Cola", quantity: 1 },
    ],
    existingPayments: [],
  };
  createCheckoutSessionMock.mockResolvedValue({
    id: "cs_test_abc",
    url: "https://checkout.stripe.com/c/pay/cs_test_abc",
    payment_intent: "pi_test_abc",
  });
});

describe("isTenantChargeReady", () => {
  it("returns true only when payment_accounts.charges_enabled is true", async () => {
    const { isTenantChargeReady } = await import("./service");
    await expect(isTenantChargeReady("tenant-1")).resolves.toBe(true);

    state.paymentAccount = {
      charge_model: "destination",
      stripe_account_id: "acct_123",
      charges_enabled: false,
    };
    await expect(isTenantChargeReady("tenant-1")).resolves.toBe(false);

    state.paymentAccount = null;
    await expect(isTenantChargeReady("tenant-1")).resolves.toBe(false);
  });
});

describe("createCheckoutSessionForOrder line item label", () => {
  const input = {
    tenantId: "tenant-1",
    tenantSlug: "demo",
    orderId: "order-1",
    guestAccessToken: "raw-token",
  };

  it("uses 'Bestellung bei <Restaurant>' with an item summary as ONE line item with the unchanged server total", async () => {
    const { createCheckoutSessionForOrder } = await import("./service");
    await createCheckoutSessionForOrder(input);

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      {
        line_items: Array<{
          quantity: number;
          price_data: { unit_amount: number; product_data: { name: string; description?: string } };
        }>;
      },
    ];
    expect(params.line_items).toHaveLength(1);
    expect(params.line_items[0]!.price_data.unit_amount).toBe(2599);
    expect(params.line_items[0]!.price_data.product_data.name).toBe(
      "Bestellung bei Trattoria Roma",
    );
    expect(params.line_items[0]!.price_data.product_data.description).toBe(
      "2× Pizza Margherita, 1× Cola",
    );
    expect(params.line_items[0]!.price_data.product_data.name).not.toContain("order-1");
  });

  it("offers no delayed payment method and leaves card, wallets, Link and Klarna available", async () => {
    const { createCheckoutSessionForOrder } = await import("./service");
    await createCheckoutSessionForOrder(input);

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      { excluded_payment_method_types: string[]; payment_method_types?: string[] },
    ];
    expect(params.excluded_payment_method_types).toEqual(
      expect.arrayContaining(["sepa_debit", "sofort", "customer_balance", "multibanco"]),
    );
    for (const method of ["card", "link", "klarna"]) {
      expect(params.excluded_payment_method_types).not.toContain(method);
    }
    expect(params.payment_method_types).toBeUndefined();
  });

  it("caps a very long tenant name so the Stripe product name stays within 250 characters", async () => {
    state.tenantName = "R".repeat(400);
    const { createCheckoutSessionForOrder } = await import("./service");
    await createCheckoutSessionForOrder(input);

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      { line_items: Array<{ price_data: { product_data: { name: string } } }> },
    ];
    expect(params.line_items[0]!.price_data.product_data.name.length).toBeLessThanOrEqual(250);
  });

  it("falls back to a generic name and no description when tenant/items are unavailable", async () => {
    state.tenantName = null;
    state.orderItems = [];
    const { createCheckoutSessionForOrder } = await import("./service");
    await createCheckoutSessionForOrder(input);

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      { line_items: Array<{ price_data: { product_data: Record<string, unknown> } }> },
    ];
    expect(params.line_items[0]!.price_data.product_data).toEqual({ name: "Bestellung" });
  });
});

describe("resumeCheckoutSessionForOrder (reuse only)", () => {
  const input = {
    tenantId: "tenant-1",
    tenantSlug: "demo",
    orderId: "order-1",
    guestAccessToken: "raw-token",
  };

  beforeEach(() => {
    state.existingPayments = [
      {
        charge_model: "destination",
        stripe_account_id: "acct_original",
        stripe_checkout_session_id: "cs_test_latest",
        created_at: "2026-11-22T10:00:00Z",
      },
    ];
  });

  it("returns the Stripe URL of a still-open session", async () => {
    retrieveCheckoutSessionMock.mockResolvedValue({
      status: "open",
      url: "https://checkout.stripe.com/c/pay/cs_test_latest",
    });
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).resolves.toEqual({
      kind: "open",
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_latest",
    });
    expect(retrieveCheckoutSessionMock).toHaveBeenCalledWith("cs_test_latest", {}, {});
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("resumes a direct checkout on the original account without creating another", async () => {
    state.existingPayments[0]!.charge_model = "direct";
    retrieveCheckoutSessionMock.mockResolvedValue({
      status: "open",
      url: "https://checkout.stripe.com/test",
    });
    const { resumeCheckoutSessionForOrder } = await import("./service");
    await resumeCheckoutSessionForOrder(input);
    expect(retrieveCheckoutSessionMock).toHaveBeenCalledWith(
      "cs_test_latest",
      {},
      {
        stripeAccount: "acct_original",
      },
    );
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("reports a completed session without a URL and never creates a session", async () => {
    retrieveCheckoutSessionMock.mockResolvedValue({ status: "complete", url: null });
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).resolves.toEqual({ kind: "complete" });
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("reports an expired session and never creates a new one", async () => {
    retrieveCheckoutSessionMock.mockResolvedValue({ status: "expired", url: null });
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).resolves.toEqual({ kind: "expired" });
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("propagates a retrieve failure and creates nothing", async () => {
    retrieveCheckoutSessionMock.mockRejectedValue(new Error("stripe 503"));
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).rejects.toThrow("stripe 503");
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("treats an order without any recorded session as expired, creating nothing", async () => {
    state.existingPayments = [];
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).resolves.toEqual({ kind: "expired" });
    expect(retrieveCheckoutSessionMock).not.toHaveBeenCalled();
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("refuses orders that are no longer awaiting payment", async () => {
    state.order = { ...state.order!, status: "received" };
    const { resumeCheckoutSessionForOrder } = await import("./service");

    await expect(resumeCheckoutSessionForOrder(input)).rejects.toThrow("not awaiting payment");
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });
});

describe("createCheckoutSessionForOrder", () => {
  it("creates a direct charge without transfer fields and records its scope", async () => {
    state.paymentAccount!.charge_model = "direct";
    const { createCheckoutSessionForOrder } = await import("./service");
    await createCheckoutSessionForOrder({
      tenantId: "tenant-1",
      tenantSlug: "demo",
      orderId: "order-1",
      guestAccessToken: "raw-token",
    });
    const [params, options] = createCheckoutSessionMock.mock.calls[0]!;
    expect(params).not.toHaveProperty("payment_intent_data");
    expect(params.line_items[0].price_data.unit_amount).toBe(2599);
    expect(options).toEqual({
      stripeAccount: "acct_123",
      idempotencyKey: "checkout-session:order-1",
    });
    expect(paymentsInsertCalls[0]).toMatchObject({
      stripe_account_id: "acct_123",
      charge_model: "direct",
      amount_cents: 2599,
    });
  });

  it("creates a destination-charge Checkout Session using the order's own immutable total, never a caller-supplied amount", async () => {
    const { createCheckoutSessionForOrder } = await import("./service");

    const result = await createCheckoutSessionForOrder({
      tenantId: "tenant-1",
      tenantSlug: "demo",
      orderId: "order-1",
      guestAccessToken: "raw-token",
    });

    expect(result.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_test_abc");

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      {
        line_items: Array<{ price_data: { unit_amount: number; currency: string } }>;
        payment_intent_data: { on_behalf_of: string; transfer_data: { destination: string } };
        success_url: string;
        cancel_url: string;
        expires_at: number;
      },
    ];
    expect(params.line_items[0]!.price_data.unit_amount).toBe(2599);
    expect(params.line_items[0]!.price_data.currency).toBe("eur");
    expect(params.payment_intent_data.on_behalf_of).toBe("acct_123");
    expect(params.payment_intent_data.transfer_data.destination).toBe("acct_123");
    expect(params.success_url).toContain("/r/demo/orders/raw-token");
    expect(params.cancel_url).toContain("/r/demo/orders/raw-token");

    // Issue #88: Stripe's own session expiry must line up with the
    // awaiting-payment timeout sweep's default (30 minutes plus a fixed
    // safety margin -- see service.ts), not Stripe's 24-hour default, so a
    // guest can't pay hours after the sweep already cancelled the order.
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(params.expires_at).toBeGreaterThanOrEqual(nowSeconds + 30 * 60 + 60 - 5);
    expect(params.expires_at).toBeLessThanOrEqual(nowSeconds + 30 * 60 + 60 + 5);

    expect(paymentsInsertCalls[0]).toMatchObject({
      tenant_id: "tenant-1",
      order_id: "order-1",
      stripe_checkout_session_id: "cs_test_abc",
      stripe_payment_intent_id: "pi_test_abc",
      stripe_account_id: "acct_123",
      charge_model: "destination",
      amount_cents: 2599,
      currency: "EUR",
    });

    expect(recordOrderAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: "tenant-1",
        action: "payment_started",
        targetId: "order-1",
      }),
    );
  });

  it("sends an Idempotency-Key derived solely from the order id, so a retry can never create two Stripe sessions", async () => {
    const { createCheckoutSessionForOrder } = await import("./service");

    await createCheckoutSessionForOrder({
      tenantId: "tenant-1",
      tenantSlug: "demo",
      orderId: "order-1",
      guestAccessToken: "raw-token",
    });

    const [, options] = createCheckoutSessionMock.mock.calls[0] as [
      unknown,
      { idempotencyKey: string },
    ];
    expect(options.idempotencyKey).toBe("checkout-session:order-1");
  });

  it("tolerates a duplicate-session insert (Stripe idempotent replay) without throwing", async () => {
    state.paymentsInsertError = { code: "23505", message: "duplicate key value" };

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(
      createCheckoutSessionForOrder({
        tenantId: "tenant-1",
        tenantSlug: "demo",
        orderId: "order-1",
        guestAccessToken: "raw-token",
      }),
    ).resolves.toMatchObject({ checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_abc" });
  });

  it("rejects a non-duplicate payments-insert failure (e.g. the DB-level amount/readiness guard)", async () => {
    state.paymentsInsertError = { code: "23514", message: "check_violation" };

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(
      createCheckoutSessionForOrder({
        tenantId: "tenant-1",
        tenantSlug: "demo",
        orderId: "order-1",
        guestAccessToken: "raw-token",
      }),
    ).rejects.toThrow();
  });

  it("refuses to create a payment session when the tenant's Connect account is not charge-ready", async () => {
    state.paymentAccount = {
      charge_model: "destination",
      stripe_account_id: "acct_123",
      charges_enabled: false,
    };

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(
      createCheckoutSessionForOrder({
        tenantId: "tenant-1",
        tenantSlug: "demo",
        orderId: "order-1",
        guestAccessToken: "raw-token",
      }),
    ).rejects.toThrow(/nicht verfügbar/);
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("refuses to create a payment session when there is no connected account at all", async () => {
    state.paymentAccount = null;

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(
      createCheckoutSessionForOrder({
        tenantId: "tenant-1",
        tenantSlug: "demo",
        orderId: "order-1",
        guestAccessToken: "raw-token",
      }),
    ).rejects.toThrow(/nicht verfügbar/);
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("refuses to create a payment session for an order that is not awaiting_payment", async () => {
    state.order = { ...state.order!, status: "cancelled" };

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(
      createCheckoutSessionForOrder({
        tenantId: "tenant-1",
        tenantSlug: "demo",
        orderId: "order-1",
        guestAccessToken: "raw-token",
      }),
    ).rejects.toThrow("not awaiting payment");
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("issue #88: keeps expires_at at least Stripe's 30-minute floor plus a real safety margin, even accounting for latency between Date.now() here and Stripe's request-processing time", async () => {
    const { createCheckoutSessionForOrder } = await import("./service");

    const beforeSeconds = Math.floor(Date.now() / 1000);
    await createCheckoutSessionForOrder({
      tenantId: "tenant-1",
      tenantSlug: "demo",
      orderId: "order-1",
      guestAccessToken: "raw-token",
    });

    const [params] = createCheckoutSessionMock.mock.calls[0] as [{ expires_at: number }];

    // Even measured from the *latest* possible "now" (right after the call
    // returns), the margin above Stripe's hard 30-minute floor must still be
    // strictly positive -- i.e. this never resolves to exactly 1800s, which
    // is the bug: zero margin risks landing under the floor once Stripe's
    // own request-processing latency is added.
    const afterSeconds = Math.floor(Date.now() / 1000);
    const worstCaseSecondsUntilExpiry = params.expires_at - afterSeconds;
    expect(worstCaseSecondsUntilExpiry).toBeGreaterThan(30 * 60);

    // And from the earliest possible "now" (right before the call), it must
    // not have drifted an unreasonable amount above the expected margin.
    const bestCaseSecondsUntilExpiry = params.expires_at - beforeSeconds;
    expect(bestCaseSecondsUntilExpiry).toBeLessThanOrEqual(30 * 60 + 60 + 5);
  });

  it("never trusts a caller-supplied total: the Checkout Session amount always comes from the order's own DB row", async () => {
    // Even though nothing in this input carries a total, this test asserts
    // the contract explicitly: CreateCheckoutSessionInput has no
    // amount/total field at all, so there is no parallel path to trust.
    const { createCheckoutSessionForOrder } = await import("./service");
    state.order = { ...state.order!, total_cents: 999999 };

    await createCheckoutSessionForOrder({
      tenantId: "tenant-1",
      tenantSlug: "demo",
      orderId: "order-1",
      guestAccessToken: "raw-token",
    });

    const [params] = createCheckoutSessionMock.mock.calls[0] as [
      { line_items: Array<{ price_data: { unit_amount: number } }> },
    ];
    expect(params.line_items[0]!.price_data.unit_amount).toBe(999999);
  });
});

describe("createCheckoutSessionForOrder -- additional failure modes", () => {
  const input = {
    tenantId: "tenant-1",
    tenantSlug: "demo",
    orderId: "order-1",
    guestAccessToken: "raw-token",
  };

  it("throws when the order cannot be found for the tenant, before calling Stripe", async () => {
    state.order = null;

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(createCheckoutSessionForOrder(input)).rejects.toThrow(
      "Order not found for payment creation.",
    );
    expect(createCheckoutSessionMock).not.toHaveBeenCalled();
    expect(paymentsInsertCalls).toHaveLength(0);
  });

  it("throws and records no payment when Stripe returns no hosted checkout URL", async () => {
    createCheckoutSessionMock.mockResolvedValue({ id: "cs_test_abc", url: null });

    const { createCheckoutSessionForOrder } = await import("./service");

    await expect(createCheckoutSessionForOrder(input)).rejects.toThrow(
      "Stripe did not return a hosted checkout URL.",
    );
    expect(paymentsInsertCalls).toHaveLength(0);
  });
});

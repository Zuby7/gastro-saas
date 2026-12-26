import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stripeRefundsCreateMock = vi.fn();
const recordMenuAdminAuditEventMock = vi.fn();
const finalizeRefundRpcMock = vi.fn();

vi.mock("@/lib/stripe/client", () => ({
  createStripeClient: () => ({
    refunds: { create: (...args: unknown[]) => stripeRefundsCreateMock(...args) },
  }),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    rpc: (name: string, params: Record<string, unknown>) => finalizeRefundRpcMock(name, params),
  }),
}));

vi.mock("@/lib/audit/record-menu-admin-audit-event", () => ({
  recordMenuAdminAuditEvent: (...args: unknown[]) => recordMenuAdminAuditEventMock(...args),
}));

interface FakePayment {
  stripe_account_id: string;
  charge_model: string;
  id: string;
  tenant_id: string;
  order_id: string;
  stripe_payment_intent_id: string | null;
  amount_cents: number;
  currency: string;
  status: string;
}

interface FakeRefundRow {
  id: string;
  amount_cents: number;
  currency: string;
  reason: string;
  status: string;
  stripe_refund_id: string | null;
  actor_user_id: string;
  created_at: string;
}

interface State {
  account: { stripe_account_id: string | null; disconnected_at: string | null };
  payment: FakePayment | null;
  refunds: FakeRefundRow[];
  refundsInsertError: { message: string; hint?: string; code?: string } | null;
  refundIdCounter: number;
}

let state: State;
let updateCalls: Array<{ id: string; payload: Record<string, unknown> }>;
let insertedRefund: Record<string, unknown> | undefined;

function fakeSupabase() {
  return {
    from(table: string) {
      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: state.payment, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }

      if (table === "refunds") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                returns: async () => ({ data: state.refunds, error: null }),
                order: () => ({
                  returns: async () => ({ data: state.refunds, error: null }),
                }),
              }),
            }),
          }),
          insert: (payload: Record<string, unknown>) => {
            insertedRefund = payload;
            return {
              select: () => ({
                single: async () => {
                  if (state.refundsInsertError) {
                    return { data: null, error: state.refundsInsertError };
                  }
                  const id = `refund-${state.refundIdCounter++}`;
                  return { data: { id }, error: null };
                },
              }),
            };
          },
        };
      }

      if (table === "payment_accounts") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: state.account }) }) }),
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  updateCalls = [];
  insertedRefund = undefined;
  state = {
    account: { stripe_account_id: "acct_original", disconnected_at: null },
    payment: {
      id: "payment-1",
      charge_model: "destination",
      stripe_account_id: "acct_original",
      tenant_id: "tenant-1",
      order_id: "order-1",
      stripe_payment_intent_id: "pi_test_abc",
      amount_cents: 2000,
      currency: "EUR",
      status: "paid",
    },
    refunds: [],
    refundsInsertError: null,
    refundIdCounter: 1,
  };
  stripeRefundsCreateMock.mockResolvedValue({ id: "re_test_abc", status: "succeeded" });
  finalizeRefundRpcMock.mockImplementation(
    (
      _name: string,
      params: {
        p_refund_id: string;
        p_status: string;
        p_stripe_refund_id?: string | null;
        p_provider_refund_id?: string;
      },
    ) => {
      updateCalls.push({
        id: params.p_refund_id,
        payload: {
          status: params.p_status,
          stripe_refund_id: params.p_provider_refund_id ?? params.p_stripe_refund_id ?? null,
        },
      });
      return Promise.resolve({ error: null });
    },
  );
});

describe("isDefinitiveStripeFailure", () => {
  it("treats a 429 StripeRateLimitError as DEFINITIVE, not ambiguous (epic-7 cycle-2 SHOULD-fix)", async () => {
    const { isDefinitiveStripeFailure } = await import("./refund-service");

    expect(
      isDefinitiveStripeFailure(
        new Stripe.errors.StripeRateLimitError({ message: "Too many requests" }),
      ),
    ).toBe(true);
  });
});

describe("issueRefundForOrder", () => {
  it("refunds direct charges on the original account, without reversing a transfer", async () => {
    state.payment!.charge_model = "direct";
    const { issueRefundForOrder } = await import("./refund-service");
    await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 450,
      reason: "Test",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });
    const [params, options] = stripeRefundsCreateMock.mock.calls[0]!;
    expect(params).not.toHaveProperty("reverse_transfer");
    expect(options).toEqual({ stripeAccount: "acct_original", idempotencyKey: "refund:refund-1" });
    expect(params).toMatchObject({ payment_intent: "pi_test_abc", amount: 450 });
    expect(recordMenuAdminAuditEventMock).toHaveBeenCalled();
  });

  it.each([
    { stripe_account_id: "acct_new", disconnected_at: null },
    { stripe_account_id: "acct_original", disconnected_at: "2026-12-27T10:00:00Z" },
  ])("points to the restaurant's Stripe dashboard for a lost account", async (account) => {
    state.payment!.charge_model = "direct";
    state.account = account;
    const { issueRefundForOrder } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 450,
        reason: "Test",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toThrow("Ihrem eigenen Stripe-Dashboard");
    expect(insertedRefund).toBeUndefined();
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  it("issues a full refund with reverse_transfer set (destination-charge clawback) and writes an audit entry", async () => {
    const { issueRefundForOrder } = await import("./refund-service");

    const result = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 2000,
      reason: "Kunde unzufrieden",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.stripeRefundId).toBe("re_test_abc");
    expect(insertedRefund).toMatchObject({
      tenant_id: "tenant-1",
      payment_id: "payment-1",
      order_id: "order-1",
      amount_cents: 2000,
      currency: "EUR",
      reason: "Kunde unzufrieden",
      actor_user_id: "user-1",
      request_token: "11111111-1111-4111-8111-111111111111",
      status: "pending",
    });

    const [params, options] = stripeRefundsCreateMock.mock.calls[0] as [
      { payment_intent: string; amount: number; reverse_transfer: boolean },
      { idempotencyKey: string },
    ];
    expect(params.payment_intent).toBe("pi_test_abc");
    expect(params.amount).toBe(2000);
    expect(params.reverse_transfer).toBe(true);
    expect(options).not.toHaveProperty("stripeAccount");
    expect(options.idempotencyKey).toContain("refund-");

    expect(updateCalls[0]).toMatchObject({
      payload: { status: "succeeded", stripe_refund_id: "re_test_abc" },
    });

    expect(recordMenuAdminAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: "tenant-1",
        actorUserId: "user-1",
        action: "payment.refund_succeeded",
        targetType: "order",
        targetId: "order-1",
        metadata: expect.objectContaining({
          amountCents: 2000,
          reason: "Kunde unzufrieden",
          stripeRefundId: "re_test_abc",
        }),
      }),
    );
  });

  it("issues a partial refund for less than the full paid amount", async () => {
    const { issueRefundForOrder } = await import("./refund-service");

    const result = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 500,
      reason: "Ein Gericht fehlte",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.amountCents).toBe(500);
    expect(insertedRefund).toMatchObject({ amount_cents: 500 });
  });

  it("supports multiple partial refunds against the same payment, summing correctly", async () => {
    state.refunds = [
      {
        id: "refund-0",
        amount_cents: 700,
        currency: "EUR",
        reason: "erste Teilerstattung",
        status: "succeeded",
        stripe_refund_id: "re_prev",
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];

    const { issueRefundForOrder } = await import("./refund-service");

    // 700 already refunded + 1300 requested = 2000, exactly the paid amount.
    const result = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 1300,
      reason: "Rest erstatten",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.amountCents).toBe(1300);
  });

  it("rejects a refund that would exceed the remaining refundable amount, without calling Stripe", async () => {
    state.refunds = [
      {
        id: "refund-0",
        amount_cents: 1600,
        currency: "EUR",
        reason: "erste Teilerstattung",
        status: "succeeded",
        stripe_refund_id: "re_prev",
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];

    const { issueRefundForOrder, RefundExceedsRemainingAmountError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 500,
        reason: "Zu viel verlangt",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundExceedsRemainingAmountError);

    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
    expect(insertedRefund).toBeUndefined();
  });

  it("rejects a refund exceeding the full paid amount even as a single request", async () => {
    const { issueRefundForOrder, RefundExceedsRemainingAmountError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 5000,
        reason: "zu viel",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundExceedsRemainingAmountError);
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  it("surfaces the DB-level 'exceed' guard as the same typed error if the app-level pre-check is somehow bypassed", async () => {
    state.refundsInsertError = { message: "would exceed the paid amount 2000 for payment x" };

    const { issueRefundForOrder, RefundExceedsRemainingAmountError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 100,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundExceedsRemainingAmountError);
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  // Epic-7 batch review cycle-2 finding: a SECOND refund attempt against a
  // payment with an existing 'unconfirmed' row must be rejected outright --
  // even when there is still amount headroom, which the pre-existing
  // amount-only check would have let through.
  it("rejects a further refund attempt while an unconfirmed refund exists for the same payment, even with amount headroom, without calling Stripe again", async () => {
    state.refunds = [
      {
        id: "refund-0",
        // Small first attempt -- leaves plenty of headroom under
        // amount_cents (2000), so only the existence check (not the amount
        // check) can be the thing blocking the second attempt.
        amount_cents: 200,
        currency: "EUR",
        reason: "erste Erstattung (Netzwerkfehler)",
        status: "unconfirmed",
        stripe_refund_id: null,
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];

    const { issueRefundForOrder, RefundAwaitingReconciliationError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 100,
        reason: "zweiter Versuch",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundAwaitingReconciliationError);

    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
    expect(insertedRefund).toBeUndefined();
  });

  it("surfaces the DB trigger's unconfirmed-reconciliation rejection (hint=unconfirmed_refund_exists) as the same typed error if the app-level pre-check is somehow bypassed by a concurrent request, calling Stripe at most once", async () => {
    state.refundsInsertError = {
      message: "Payment payment-1 has an unconfirmed refund pending manual reconciliation",
      hint: "unconfirmed_refund_exists",
    };

    const { issueRefundForOrder, RefundAwaitingReconciliationError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 100,
        reason: "zweiter Versuch",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundAwaitingReconciliationError);

    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  it("throws PaymentNotRefundableError when the order has no paid payment", async () => {
    state.payment = null;

    const { issueRefundForOrder, PaymentNotRefundableError } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 100,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(PaymentNotRefundableError);
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  it("marks the refund row 'unconfirmed' (not 'failed') and still writes an audit entry when a plain/unrecognized error is thrown by the Stripe call, since it cannot be confirmed as a definitive rejection (Opus epic-7 batch review finding 1)", async () => {
    // A bare Error (not one of the Stripe SDK's own error classes) is
    // treated as AMBIGUOUS, not DEFINITIVE -- see isDefinitiveStripeFailure()
    // and the module header. This replaces the pre-fix assumption that ANY
    // thrown error meant a confirmed, safe-to-retry failure.
    stripeRefundsCreateMock.mockRejectedValue(new Error("Stripe is down"));

    const { issueRefundForOrder } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 500,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toThrow(/nicht bestätigt werden/);

    expect(updateCalls[0]).toMatchObject({ payload: { status: "unconfirmed" } });
    expect(recordMenuAdminAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "payment.refund_unconfirmed" }),
    );
  });

  it("marks the refund row 'failed' (not 'unconfirmed') for a DEFINITIVE Stripe error, freeing the amount for a genuine retry (Opus epic-7 batch review finding 1)", async () => {
    stripeRefundsCreateMock.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        message: "No such payment_intent",
        type: "invalid_request_error",
      }),
    );

    const { issueRefundForOrder } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 2000,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toThrow(/nicht durchgeführt werden/);

    expect(updateCalls[0]).toMatchObject({ payload: { status: "failed" } });
    expect(recordMenuAdminAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "payment.refund_failed" }),
    );

    // A 'failed' row does not reserve any amount -- a genuine retry for the
    // full paid amount must be allowed.
    state.refunds = [
      {
        id: "refund-1",
        amount_cents: 2000,
        currency: "EUR",
        reason: "grund",
        status: "failed",
        stripe_refund_id: null,
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];
    stripeRefundsCreateMock.mockResolvedValue({ id: "re_retry", status: "succeeded" });
    const retryResult = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 2000,
      reason: "erneuter Versuch",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });
    expect(retryResult.stripeRefundId).toBe("re_retry");
  });

  it("marks the refund row 'unconfirmed' (not 'failed') for an AMBIGUOUS Stripe/network failure, and that amount still counts against the remaining refundable budget (Opus epic-7 batch review finding 1)", async () => {
    stripeRefundsCreateMock.mockRejectedValue(
      new Stripe.errors.StripeConnectionError({
        message: "An error occurred while communicating with Stripe (ETIMEDOUT).",
      }),
    );

    const { issueRefundForOrder } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 2000,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toThrow(/nicht bestätigt werden/);

    expect(updateCalls[0]).toMatchObject({ payload: { status: "unconfirmed" } });
    expect(recordMenuAdminAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "payment.refund_unconfirmed" }),
    );

    // The ambiguous attempt leaves an 'unconfirmed' row -- any further
    // attempt against this payment, of ANY amount, must be rejected outright
    // (epic-7 cycle-2 fix) since we can't be sure Stripe didn't already
    // process the first one; this is no longer just an amount-headroom
    // check, since even a tiny 1-cent retry (well within the amount that
    // would otherwise fit) must still be blocked.
    state.refunds = [
      {
        id: "refund-1",
        amount_cents: 2000,
        currency: "EUR",
        reason: "grund",
        status: "unconfirmed",
        stripe_refund_id: null,
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];
    const { RefundAwaitingReconciliationError } = await import("./refund-service");
    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 1,
        reason: "erneuter Versuch",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundAwaitingReconciliationError);
    // Still only the one Stripe call from the original ambiguous attempt --
    // the retry must never reach Stripe at all.
    expect(stripeRefundsCreateMock).toHaveBeenCalledTimes(1);
  });

  // Issue #97, risk:payment: two rapid double-clicked submissions carry the
  // SAME client-generated request token -- the unique index on
  // refunds(payment_id, request_token) rejects the repeat INSERT (surfaced
  // here as a 23505 unique-violation from the fake insert), so only one
  // refund is ever created and Stripe is called at most once.
  it("rejects a second refund insert carrying the same request_token for the same payment (double-click), without calling Stripe again", async () => {
    state.refundsInsertError = {
      message:
        'duplicate key value violates unique constraint "refunds_payment_id_request_token_idx"',
      code: "23505",
    };

    const { issueRefundForOrder, DuplicateRefundRequestError } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 500,
        reason: "Doppelklick",
        requestToken: "22222222-2222-4222-8222-222222222222",
      }),
    ).rejects.toBeInstanceOf(DuplicateRefundRequestError);

    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid (non-UUID) request token before ever touching the database", async () => {
    const { issueRefundForOrder, RefundInvalidRequestTokenError } =
      await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 500,
        reason: "grund",
        requestToken: "not-a-uuid",
      }),
    ).rejects.toBeInstanceOf(RefundInvalidRequestTokenError);
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
    expect(insertedRefund).toBeUndefined();
  });

  it("rejects a zero or negative refund amount before ever touching the database", async () => {
    const { issueRefundForOrder, RefundInvalidAmountError } = await import("./refund-service");

    await expect(
      issueRefundForOrder(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
        actorUserId: "user-1",
        amountCents: 0,
        reason: "grund",
        requestToken: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toBeInstanceOf(RefundInvalidAmountError);
    expect(stripeRefundsCreateMock).not.toHaveBeenCalled();
  });

  // Regression test for issue #94: a lost/failed finalize_refund() call must
  // never be swallowed silently -- the refund still succeeds (Stripe already
  // moved the money), but the failure to record that is logged loudly so it
  // surfaces to monitoring instead of leaving the row stuck 'pending'
  // unnoticed.
  it("logs loudly (console.error) when storing the status fails after a successful Stripe refund, without throwing to the caller", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    finalizeRefundRpcMock.mockResolvedValueOnce({
      error: { message: "connection reset", code: "08006" },
    });

    const { issueRefundForOrder } = await import("./refund-service");

    const result = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 2000,
      reason: "grund",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.stripeRefundId).toBe("re_test_abc");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("apply_refund_status(succeeded) failed"),
      expect.objectContaining({ refundId: expect.any(String) }),
    );

    consoleErrorSpy.mockRestore();
  });
});

describe("getPaymentRefundSummary", () => {
  it("returns null when the order has no paid payment", async () => {
    state.payment = null;
    const { getPaymentRefundSummary } = await import("./refund-service");

    await expect(
      getPaymentRefundSummary(fakeSupabase() as never, {
        tenantId: "tenant-1",
        orderId: "order-1",
      }),
    ).resolves.toBeNull();
  });

  it("computes the remaining refundable amount from pending+succeeded refunds only", async () => {
    state.refunds = [
      {
        id: "refund-0",
        amount_cents: 500,
        currency: "EUR",
        reason: "erste Teilerstattung",
        status: "succeeded",
        stripe_refund_id: "re_a",
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
      {
        id: "refund-1",
        amount_cents: 300,
        currency: "EUR",
        reason: "gescheiterter Versuch",
        status: "failed",
        stripe_refund_id: null,
        actor_user_id: "user-1",
        created_at: new Date().toISOString(),
      },
    ];

    const { getPaymentRefundSummary } = await import("./refund-service");
    const summary = await getPaymentRefundSummary(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
    });

    expect(summary).not.toBeNull();
    // Only the succeeded 500 counts against the paid 2000 -- the failed 300
    // does not reserve any of the remaining refundable amount.
    expect(summary!.refundedOrReservedCents).toBe(500);
    expect(summary!.remainingRefundableCents).toBe(1500);
    expect(summary!.refunds).toHaveLength(2);
  });

  it.each([
    ["pending", "pending"],
    ["requires_action", "pending"],
    ["succeeded", "succeeded"],
  ])("stores a %s Stripe refund as %s with its provider id", async (stripeStatus, status) => {
    stripeRefundsCreateMock.mockResolvedValue({ id: "re_open", status: stripeStatus });
    const { issueRefundForOrder } = await import("./refund-service");

    const result = await issueRefundForOrder(fakeSupabase() as never, {
      tenantId: "tenant-1",
      orderId: "order-1",
      actorUserId: "user-1",
      amountCents: 500,
      reason: "grund",
      requestToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.status).toBe(status);
    expect(finalizeRefundRpcMock).toHaveBeenCalledWith("apply_refund_status", {
      p_refund_id: "refund-1",
      p_status: status,
      p_provider_refund_id: "re_open",
    });
    expect(recordMenuAdminAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: `payment.refund_${status}` }),
    );
  });

  it.each(["failed", "canceled"])(
    "never reports a %s Stripe refund as succeeded",
    async (stripeStatus) => {
      stripeRefundsCreateMock.mockResolvedValue({ id: "re_bad", status: stripeStatus });
      const { issueRefundForOrder } = await import("./refund-service");

      await expect(
        issueRefundForOrder(fakeSupabase() as never, {
          tenantId: "tenant-1",
          orderId: "order-1",
          actorUserId: "user-1",
          amountCents: 500,
          reason: "grund",
          requestToken: "11111111-1111-4111-8111-111111111111",
        }),
      ).rejects.toThrow(/nicht durchgeführt/);

      expect(updateCalls).toEqual([
        { id: "refund-1", payload: { status: "failed", stripe_refund_id: "re_bad" } },
      ]);
    },
  );
});

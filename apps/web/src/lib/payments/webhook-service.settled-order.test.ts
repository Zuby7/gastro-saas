import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

/**
 * Issue #246: a provider-confirmed payment never disappears silently, paid
 * payments are never moved, and audit events follow actual row changes. The
 * fake below applies filters and ordering to in-memory rows.
 */

const auditMock = vi.fn();
const emailMock = vi.fn();

vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/notifications/order-confirmation-email", () => ({
  sendOrderConfirmationEmail: (...args: unknown[]) => emailMock(...args),
}));

type Row = Record<string, unknown>;

interface World {
  order: Row | null;
  payments: Row[];
  /** What another process commits right before the confirmation RPC runs. */
  beforeRpc: (() => void) | null;
  rpcDeclines: boolean;
  orderRereadError: boolean;
  intentWriteError: boolean;
}

let world: World;
const updates: Row[] = [];

function paymentRow(overrides: Row = {}): Row {
  return {
    id: "payment-1",
    tenant_id: "tenant-1",
    order_id: "order-1",
    stripe_checkout_session_id: "cs_test_abc",
    stripe_payment_intent_id: null,
    stripe_account_id: "acct_123",
    charge_model: "destination",
    amount_cents: 2599,
    currency: "EUR",
    status: "pending",
    created_at: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

function query(rows: () => Row[], update: Row | null, error: () => { message: string } | null) {
  const filters: Array<(row: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  const run = () => {
    const failure = error();
    if (failure) return { data: null, error: failure };
    const found = rows().filter((row) => filters.every((matches) => matches(row)));
    for (const [column, ascending] of [...orders].reverse()) {
      found.sort(
        (a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1),
      );
    }
    if (update) for (const row of found) Object.assign(row, update);
    return { data: found.map((row) => ({ ...row })), error: null };
  };
  const builder = {
    eq: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return builder;
    },
    is: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      filters.push((row) => values.includes(row[column]));
      return builder;
    },
    order: (column: string, options: { ascending: boolean }) => {
      orders.push([column, options.ascending]);
      return builder;
    },
    limit: () => builder,
    select: () => builder,
    maybeSingle: async () => {
      const result = run();
      return { data: result.data?.[0] ?? null, error: result.error };
    },
    then: (resolve: (result: unknown) => unknown) => Promise.resolve(run()).then(resolve),
  };
  return builder;
}

function makeAdmin() {
  let orderReads = 0;
  return {
    from(table: string) {
      if (table === "orders") {
        return {
          select: () =>
            query(
              () => (world.order ? [world.order] : []),
              null,
              () =>
                world.orderRereadError && orderReads++ > 0 ? { message: "reset by peer" } : null,
            ),
        };
      }
      if (table === "payments") {
        return {
          select: () =>
            query(
              () => world.payments,
              null,
              () => null,
            ),
          update: (values: Row) => {
            updates.push(values);
            return query(
              () => world.payments,
              values,
              () =>
                world.intentWriteError && "stripe_payment_intent_id" in values
                  ? { message: "reset by peer" }
                  : null,
            );
          },
        };
      }
      if (table === "payment_accounts") {
        return {
          select: () =>
            query(
              () => [{ tenant_id: "tenant-1", stripe_account_id: "acct_123" }],
              null,
              () => null,
            ),
        };
      }
      return {
        insert: async (values: Row) => {
          world.order!.status = values.to_status;
          return { error: null };
        },
      };
    },
    rpc: async () => {
      world.beforeRpc?.();
      if (world.rpcDeclines || world.order?.status !== "awaiting_payment") {
        return { data: false, error: null };
      }
      world.order.status = "received";
      Object.assign(world.payments[0]!, { status: "paid" });
      return { data: true, error: null };
    },
  };
}

function event(type: string, object: Row): Stripe.Event {
  return { id: `evt_${type}`, type, account: null, data: { object } } as unknown as Stripe.Event;
}

const session = (overrides: Row = {}) => ({
  id: "cs_test_abc",
  payment_status: "paid",
  amount_total: 2599,
  currency: "eur",
  payment_intent: "pi_test_abc",
  metadata: { tenant_id: "tenant-1", order_id: "order-1" },
  ...overrides,
});

const completed = (overrides: Row = {}) => event("checkout.session.completed", session(overrides));
const expired = () =>
  event("checkout.session.expired", session({ payment_status: "unpaid", payment_intent: null }));
const intentFailed = () => event("payment_intent.payment_failed", { id: "pi_test_abc" });

async function handle(stripeEvent: Stripe.Event) {
  const { handleStripePaymentWebhookEvent } = await import("./webhook-service");
  return handleStripePaymentWebhookEvent(makeAdmin() as never, stripeEvent);
}

const actions = () => auditMock.mock.calls.map((call) => (call[1] as { action: string }).action);
const payment = () => world.payments[0]!;

beforeEach(() => {
  vi.clearAllMocks();
  updates.length = 0;
  world = {
    order: {
      id: "order-1",
      tenant_id: "tenant-1",
      status: "awaiting_payment",
      total_cents: 2599,
      currency: "EUR",
    },
    payments: [paymentRow()],
    beforeRpc: null,
    rpcDeclines: false,
    orderRereadError: false,
    intentWriteError: false,
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the order moves on while the payment is being confirmed", () => {
  it("flags the payment, with its intent id, when the order was cancelled", async () => {
    world.beforeRpc = () => (world.order!.status = "cancelled");

    await handle(completed());

    expect(payment()).toMatchObject({
      status: "flagged_for_review",
      stripe_payment_intent_id: "pi_test_abc",
    });
    expect(actions()).toEqual(["payment_after_order_cancelled_flagged"]);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("changes nothing when a concurrent delivery already settled it with this payment", async () => {
    world.beforeRpc = () => {
      world.order!.status = "received";
      payment().status = "paid";
    };

    await handle(completed());

    expect(payment().status).toBe("paid");
    expect(actions()).toEqual([]);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("flags the payment when another payment already settled the order", async () => {
    world.beforeRpc = () => (world.order!.status = "received");

    await handle(completed());

    expect(payment().status).toBe("flagged_for_review");
    expect(actions()).toEqual(["payment_for_settled_order_flagged"]);
  });

  it("throws for a retry when declined although the order still awaits payment", async () => {
    world.rpcDeclines = true;
    await expect(handle(completed())).rejects.toThrow(/was declined/);
    expect(updates).toEqual([]);
  });

  it("throws for a retry when the order cannot be found again", async () => {
    world.beforeRpc = () => (world.order = null);
    await expect(handle(completed())).rejects.toThrow(/disappeared/);
    expect(updates).toEqual([]);
  });

  it("throws for a retry when the order cannot be read again", async () => {
    world.rpcDeclines = true;
    world.orderRereadError = true;
    await expect(handle(completed())).rejects.toThrow(/orders lookup failed/);
    expect(updates).toEqual([]);
  });
});

describe("the database declines because the payment is no longer pending (issue #257)", () => {
  it("acknowledges a flagged payment of a waiting order without moving either", async () => {
    payment().status = "flagged_for_review";
    world.rpcDeclines = true;

    await handle(completed());

    expect(world.order!.status).toBe("awaiting_payment");
    expect(payment()).toMatchObject({
      status: "flagged_for_review",
      stripe_payment_intent_id: "pi_test_abc",
    });
    expect(actions()).toEqual([]);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled"])("flags a %s payment of a waiting order", async (status) => {
    payment().status = status;
    world.rpcDeclines = true;

    await handle(completed());

    expect(payment().status).toBe("flagged_for_review");
    expect(actions()).toEqual(["payment_for_settled_order_flagged"]);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it("acknowledges an already paid payment without changing anything", async () => {
    payment().status = "paid";
    world.rpcDeclines = true;

    await handle(completed());

    expect(updates).toEqual([]);
    expect(actions()).toEqual([]);
  });
});

describe("a paid session with a mismatching tenant or account (issue #257)", () => {
  const foreign = { metadata: { tenant_id: "other", order_id: "order-1" } };

  it.each(["failed", "cancelled"])("flags a %s payment and audits it once", async (status) => {
    payment().status = status;

    await handle(completed(foreign));
    await handle(completed(foreign));

    expect(payment().status).toBe("flagged_for_review");
    expect(actions()).toEqual(["payment_webhook_tenant_mismatch_flagged"]);
  });

  it("leaves a closed payment alone when the session is not paid", async () => {
    payment().status = "failed";

    await handle(completed({ ...foreign, payment_status: "unpaid" }));

    expect(payment().status).toBe("failed");
    expect(actions()).toEqual([]);
  });
});

describe("closed as unpaid, then confirmed as paid", () => {
  it("flags an expired-then-paid payment exactly once", async () => {
    await handle(expired());
    expect(payment().status).toBe("cancelled");

    await handle(completed());
    await handle(completed());

    expect(payment()).toMatchObject({
      status: "flagged_for_review",
      stripe_payment_intent_id: "pi_test_abc",
    });
    expect(actions()).toEqual(["payment_session_expired", "payment_after_order_cancelled_flagged"]);
  });

  it("flags a payment that succeeds after a declined first attempt", async () => {
    payment().stripe_payment_intent_id = "pi_test_abc";
    await handle(intentFailed());
    expect(payment().status).toBe("failed");

    await handle(completed());

    expect(payment().status).toBe("flagged_for_review");
    expect(actions()).toEqual(["payment_failed", "payment_after_order_cancelled_flagged"]);
  });
});

describe("paid payments stay paid", () => {
  beforeEach(() => {
    Object.assign(payment(), { status: "paid", stripe_payment_intent_id: "pi_test_abc" });
  });

  it.each([
    ["a redelivery for a cancelled order", "cancelled", () => completed()],
    ["a tenant mismatch", "received", () => completed({ metadata: { tenant_id: "other" } })],
    ["an amount mismatch", "awaiting_payment", () => completed({ amount_total: 1 })],
    ["a late expiry", "cancelled", () => expired()],
    ["a late failure", "cancelled", () => intentFailed()],
  ])("%s neither moves it nor writes an audit event", async (_name, status, makeEvent) => {
    world.order!.status = status;

    await handle(makeEvent());

    expect(payment().status).toBe("paid");
    expect(actions()).toEqual([]);
  });
});

describe("flagging", () => {
  it("moves only a pending payment on a mismatch", async () => {
    payment().status = "failed";
    await handle(completed({ amount_total: 1 }));
    expect(payment().status).toBe("failed");
    expect(actions()).toEqual([]);
  });

  it("never overwrites a stored payment intent id", async () => {
    payment().stripe_payment_intent_id = "pi_test_original";
    await handle(completed({ amount_total: 1 }));
    expect(payment()).toMatchObject({
      status: "flagged_for_review",
      stripe_payment_intent_id: "pi_test_original",
    });
  });

  it("stores the intent id on redelivery when that write failed, without a second audit", async () => {
    world.intentWriteError = true;
    await expect(handle(completed({ amount_total: 1 }))).rejects.toThrow(/payment intent/);

    world.intentWriteError = false;
    await handle(completed({ amount_total: 1 }));

    expect(payment().stripe_payment_intent_id).toBe("pi_test_abc");
    expect(actions()).toEqual(["payment_amount_mismatch_flagged"]);
  });

  it("writes no failure audit event when the payment is already flagged", async () => {
    payment().status = "flagged_for_review";
    await handle(expired());
    expect(world.order!.status).toBe("cancelled");
    expect(payment().status).toBe("flagged_for_review");
    expect(actions()).toEqual([]);
  });
});

describe("two payment rows with the same intent id", () => {
  it("acts on the newer row only", async () => {
    world.payments = [
      paymentRow({ id: "payment-old", stripe_payment_intent_id: "pi_test_abc" }),
      paymentRow({
        id: "payment-new",
        stripe_checkout_session_id: "cs_test_new",
        stripe_payment_intent_id: "pi_test_abc",
        created_at: "2026-12-01T11:00:00Z",
      }),
    ];

    await handle(intentFailed());

    expect(world.payments.map((row) => row.status)).toEqual(["pending", "failed"]);
    expect(actions()).toEqual(["payment_failed"]);
  });
});

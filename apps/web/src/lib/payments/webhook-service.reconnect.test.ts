import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

/**
 * Issue #258: a payment taken on the old account is confirmed after the
 * restaurant reset it and connected a new one. The money must be marked for
 * review, never silently booked or dropped. Runbook:
 * docs/operations/runbook-stripe-test-mode.md.
 */

const auditMock = vi.fn();

vi.mock("@/lib/audit/record-order-audit-event", () => ({
  recordOrderAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/notifications/order-confirmation-email", () => ({
  sendOrderConfirmationEmail: vi.fn(),
}));

type Row = Record<string, unknown>;

let order: Row;
let payment: Row;
/** `payment_accounts.stripe_account_id` after the reset; null before the new account exists. */
let currentAccount: string | null;
const rpcMock = vi.fn();

function query(row: () => Row, update?: Row) {
  const filters: Array<(candidate: Row) => boolean> = [];
  const run = () => {
    const found = [row()].filter((candidate) => filters.every((matches) => matches(candidate)));
    if (update) for (const candidate of found) Object.assign(candidate, update);
    return { data: found.map((candidate) => ({ ...candidate })), error: null };
  };
  const builder = {
    eq: (column: string, value: unknown) => {
      filters.push((candidate) => candidate[column] === value);
      return builder;
    },
    is: (column: string, value: unknown) => {
      filters.push((candidate) => candidate[column] === value);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      filters.push((candidate) => values.includes(candidate[column]));
      return builder;
    },
    order: () => builder,
    limit: () => builder,
    select: () => builder,
    maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
    then: (resolve: (result: unknown) => unknown) => Promise.resolve(run()).then(resolve),
  };
  return builder;
}

const admin = {
  from(table: string) {
    const row = () =>
      table === "orders"
        ? order
        : table === "payments"
          ? payment
          : { tenant_id: "tenant-1", stripe_account_id: currentAccount };
    return {
      select: () => query(row),
      update: (values: Row) => query(row, values),
    };
  },
  rpc: rpcMock,
};

async function confirm(account: string | null) {
  const { handleStripePaymentWebhookEvent } = await import("./webhook-service");
  await handleStripePaymentWebhookEvent(
    admin as never,
    {
      id: "evt_late",
      type: "checkout.session.completed",
      account,
      data: {
        object: {
          id: "cs_test_old",
          payment_status: "paid",
          amount_total: 2599,
          currency: "eur",
          payment_intent: "pi_test_old",
          metadata: { tenant_id: "tenant-1", order_id: "order-1" },
        },
      },
    } as unknown as Stripe.Event,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  order = {
    id: "order-1",
    tenant_id: "tenant-1",
    status: "cancelled",
    total_cents: 2599,
    currency: "EUR",
  };
  payment = {
    id: "payment-1",
    tenant_id: "tenant-1",
    order_id: "order-1",
    stripe_checkout_session_id: "cs_test_old",
    stripe_payment_intent_id: null,
    stripe_account_id: "acct_old",
    charge_model: "destination",
    amount_cents: 2599,
    currency: "EUR",
    status: "pending",
  };
  currentAccount = "acct_new";
});

describe("late payment on the old account after a reset (#258)", () => {
  it.each([
    { model: "destination", account: "acct_new", orderStatus: "cancelled" },
    { model: "destination", account: "acct_new", orderStatus: "awaiting_payment" },
    { model: "destination", account: null, orderStatus: "cancelled" },
    { model: "direct", account: "acct_new", orderStatus: "cancelled" },
    { model: "direct", account: null, orderStatus: "awaiting_payment" },
    { model: "destination", account: "acct_new", orderStatus: "cancelled", status: "failed" },
    { model: "destination", account: "acct_new", orderStatus: "cancelled", status: "cancelled" },
    { model: "direct", account: "acct_new", orderStatus: "cancelled", status: "failed" },
    { model: "direct", account: "acct_new", orderStatus: "cancelled", status: "cancelled" },
  ])("flags the payment and writes an audit entry: %o", async (scenario) => {
    payment.status = scenario.status ?? "pending";
    payment.charge_model = scenario.model;
    currentAccount = scenario.account;
    order.status = scenario.orderStatus;

    await confirm(scenario.model === "direct" ? "acct_old" : null);

    expect(payment.status).toBe("flagged_for_review");
    expect(payment.stripe_account_id).toBe("acct_old");
    expect(rpcMock).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: "tenant-1", targetId: "order-1" }),
    );
  });
});

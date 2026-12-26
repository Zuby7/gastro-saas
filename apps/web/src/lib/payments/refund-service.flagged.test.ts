import { describe, expect, it, vi } from "vitest";
import { getFlaggedPaymentSummaries } from "./refund-service";

/** Issue #257: flagged payments and their refunds reach the order detail page. */

vi.mock("@/lib/audit/record-menu-admin-audit-event", () => ({
  recordMenuAdminAuditEvent: vi.fn(),
}));

type Row = Record<string, unknown>;

function fakeSupabase(tables: Record<string, Row[]>, paymentsError: unknown = null) {
  return {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters.push([column, value]);
          return query;
        },
        order: () => query,
        returns: async () => ({
          data: tables[table]!.filter((row) =>
            filters.every(([column, value]) => row[column] === value),
          ),
          error: table === "payments" ? paymentsError : null,
        }),
      };
      return query;
    },
  } as never;
}

const payment = (overrides: Row) => ({
  tenant_id: "tenant-1",
  order_id: "order-1",
  amount_cents: 2000,
  currency: "EUR",
  provider: "stripe",
  status: "flagged_for_review",
  ...overrides,
});

const tables = {
  payments: [
    payment({ id: "flagged" }),
    payment({ id: "paid", status: "paid" }),
    payment({ id: "foreign", tenant_id: "tenant-2" }),
  ],
  refunds: [
    { id: "r1", tenant_id: "tenant-1", payment_id: "flagged", amount_cents: 500 },
    { id: "r2", tenant_id: "tenant-1", payment_id: "paid", amount_cents: 100 },
  ],
};

const params = { tenantId: "tenant-1", orderId: "order-1" };

describe("getFlaggedPaymentSummaries", () => {
  it("returns only this tenant's flagged payments with their own refunds", async () => {
    const result = await getFlaggedPaymentSummaries(fakeSupabase(tables), params);

    expect(result).toMatchObject([
      { paymentId: "flagged", amountCents: 2000, refunds: [{ id: "r1", amountCents: 500 }] },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.refunds).toHaveLength(1);
  });

  it("does not silently hide them when the read fails", async () => {
    await expect(
      getFlaggedPaymentSummaries(fakeSupabase(tables, { message: "reset" }), params),
    ).rejects.toThrow(/nicht geladen/);
  });
});

// Integration tests for issue #246 (migration 20261228100000): overlapping
// status transitions of one order serialize on the orders row. Each test uses
// two connections with genuinely overlapping transactions, plus `admin` as
// observer. Same DB-probe/skip pattern as the other database suites.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedTwoTenantFixture, type TwoTenantFixture } from "@gastro-saas/testing";

const DB_URL =
  process.env.SUPABASE_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

const isCiEnvironment = Boolean(process.env.CI) || Boolean(process.env.SUPABASE_DB_URL);

async function probeDatabase(): Promise<boolean> {
  const probe = new Client({ connectionString: DB_URL });
  try {
    await probe.connect();
    await probe.end();
    return true;
  } catch {
    return false;
  }
}

const dbAvailable = await probeDatabase();

if (!dbAvailable) {
  if (isCiEnvironment) {
    throw new Error(`[order-transition-lock.integration.test] no reachable Postgres at ${DB_URL}.`);
  }
  console.warn(
    `[order-transition-lock.integration.test] Skipping: no reachable Postgres at ${DB_URL}.`,
  );
}

const CANCEL = `insert into order_status_events (tenant_id, order_id, from_status, to_status)
  values ($1, $2, 'awaiting_payment', 'cancelled')`;
const CONFIRM = `select mark_order_received_and_paid($1, $2, $3, 'pi_test_lock') as applied`;
const PROVIDER_REFUND = `select * from record_provider_refund($1, $2, 100, 'EUR', 'succeeded', null)`;

describe.skipIf(!dbAvailable)("order status transitions serialize (issue #246)", () => {
  const admin = new Client({ connectionString: DB_URL });
  const first = new Client({ connectionString: DB_URL });
  const second = new Client({ connectionString: DB_URL });
  let secondPid: number;
  let fixture: TwoTenantFixture;
  let tenantId: string;
  let orderId: string;
  let paymentId: string;

  beforeAll(async () => {
    await Promise.all([admin.connect(), first.connect(), second.connect()]);
    await first.query("set lock_timeout = '10s'");
    await second.query("set lock_timeout = '10s'");
    const pid = await second.query<{ pid: number }>("select pg_backend_pid() as pid");
    secondPid = pid.rows[0]!.pid;
  });

  beforeEach(async () => {
    fixture = await seedTwoTenantFixture(admin);
    tenantId = fixture.tenantA.tenantId;
    orderId = randomUUID();
    paymentId = randomUUID();
    const tokenHash = randomUUID().replace(/-/g, "").padEnd(64, "0");
    const accountId = `acct_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    await admin.query(
      `insert into orders (id, tenant_id, guest_access_token_hash, fulfillment_type, customer_name, currency, total_cents)
       values ($1, $2, $3, 'pickup', 'Max Mustermann', 'EUR', 2599)`,
      [orderId, tenantId, tokenHash],
    );
    await admin.query(
      `insert into order_status_events (tenant_id, order_id, from_status, to_status)
       values ($1, $2, null, 'awaiting_payment')`,
      [tenantId, orderId],
    );
    await admin.query(
      `insert into payment_accounts (tenant_id, stripe_account_id, status, charges_enabled, payouts_enabled)
       values ($1, $2, 'enabled', true, true)`,
      [tenantId, accountId],
    );
    await admin.query(
      `insert into payments (id, tenant_id, order_id, stripe_checkout_session_id, stripe_account_id, amount_cents, currency, status)
       values ($1, $2, $3, $4, $5, 2599, 'EUR', 'pending')`,
      [paymentId, tenantId, orderId, `cs_test_${randomUUID().replace(/-/g, "")}`, accountId],
    );
  });

  afterEach(async () => {
    await first.query("rollback");
    await second.query("rollback");
    for (const table of [
      "refunds",
      "payments",
      "order_status_events",
      "orders",
      "payment_accounts",
    ]) {
      await admin.query(`delete from ${table} where tenant_id = $1`, [tenantId]);
    }
    await fixture.cleanup();
  });

  afterAll(async () => {
    await Promise.all([admin.end(), first.end(), second.end()]);
  });

  /** Resolves once `second` is really blocked on a lock held by `first`. */
  async function waitUntilSecondIsBlocked(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const activity = await admin.query<{ wait_event_type: string | null }>(
        "select wait_event_type from pg_stat_activity where pid = $1",
        [secondPid],
      );
      if (activity.rows[0]?.wait_event_type === "Lock") return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the second transaction never waited for a lock");
  }

  /** Starts a query on `second` without leaving a rejection unhandled. */
  function startOnSecond(sql: string, values: unknown[]) {
    return second.query(sql, values).then(
      (result) => ({ rows: result.rows as Array<Record<string, unknown>>, code: null }),
      (error: { code?: string }) => ({ rows: [], code: error.code ?? "unknown" }),
    );
  }

  async function state() {
    const result = await admin.query<{
      order_status: string;
      payment_status: string;
      transitions: number;
    }>(
      `select o.status as order_status, p.status as payment_status,
              (select count(*)::int from order_status_events e
                where e.order_id = o.id and e.from_status is not null) as transitions
         from orders o join payments p on p.order_id = o.id
        where o.id = $1`,
      [orderId],
    );
    return result.rows[0];
  }

  it("lets a cancellation that came first win: the payment confirmation returns false", async () => {
    await first.query("begin");
    await first.query(CANCEL, [tenantId, orderId]);

    await second.query("begin");
    const confirmation = startOnSecond(CONFIRM, [tenantId, orderId, paymentId]);
    await waitUntilSecondIsBlocked();
    await first.query("commit");

    expect(await confirmation).toEqual({ rows: [{ applied: false }], code: null });
    await second.query("commit");
    expect(await state()).toEqual({
      order_status: "cancelled",
      payment_status: "pending",
      transitions: 1,
    });
  });

  it("lets a payment confirmation that came first win: the cancellation is rejected", async () => {
    await first.query("begin");
    await first.query(CONFIRM, [tenantId, orderId, paymentId]);

    await second.query("begin");
    const cancellation = startOnSecond(CANCEL, [tenantId, orderId]);
    await waitUntilSecondIsBlocked();
    await first.query("commit");

    // 23514 = check_violation: from_status no longer matches.
    expect((await cancellation).code).toBe("23514");
    await second.query("rollback");
    expect(await state()).toEqual({
      order_status: "received",
      payment_status: "paid",
      transitions: 1,
    });
  });

  it("does not deadlock against a refund path that already holds the payment row", async () => {
    await first.query("begin");
    await first.query("select 1 from payments where id = $1 for update", [paymentId]);

    // Takes the order lock, then waits for the payment row.
    await second.query("begin");
    const confirmation = startOnSecond(CONFIRM, [tenantId, orderId, paymentId]);
    await waitUntilSecondIsBlocked();

    // Inserts a refund referencing the locked order (FOR KEY SHARE).
    await first.query(PROVIDER_REFUND, [paymentId, `re_test_${randomUUID().slice(0, 8)}`]);
    await first.query("commit");

    expect(await confirmation).toEqual({ rows: [{ applied: true }], code: null });
    await second.query("commit");
    expect(await state()).toMatchObject({ order_status: "received", payment_status: "paid" });
  });

  it("does not subtract the refund of a flagged payment from revenue", async () => {
    await admin.query("update payments set status = 'flagged_for_review' where id = $1", [
      paymentId,
    ]);
    await admin.query(PROVIDER_REFUND, [paymentId, `re_test_${randomUUID().slice(0, 8)}`]);

    const result = await admin.query<{ stats: { refundsCents: number; netRevenueCents: number } }>(
      `select compute_period_order_stats($1, now() - interval '1 day', now() + interval '1 day') as stats`,
      [tenantId],
    );
    expect(result.rows[0]?.stats).toMatchObject({ refundsCents: 0, netRevenueCents: 0 });
  });
});

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  expectCrossTenantDenied,
  queryAsUser,
  seedTwoTenantFixture,
  type TwoTenantFixture,
} from "@gastro-saas/testing";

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
    throw new Error(`[refunds.integration.test] no reachable Postgres at ${DB_URL}.`);
  }
  console.warn(`[refunds.integration.test] Skipping: no reachable Postgres at ${DB_URL}.`);
}

interface Seeded {
  orderId: string;
  paymentId: string;
}

/**
 * Seeds an order + charge-ready payment_accounts + a `paid` payments row for
 * `tenantId`, bypassing the checkout/webhook flow (out of this ticket's own
 * scope -- ticket #21/#24/#25 already cover that path end to end). This
 * ticket's own concern is the `refunds` table and its guard triggers, which
 * only need a valid `payments` row to point at.
 */
async function seedPaidPayment(
  admin: Client,
  tenantId: string,
  amountCents = 2000,
  model = "destination",
): Promise<Seeded> {
  const orderId = randomUUID();
  const token = randomUUID();
  const tokenHash = Buffer.from(token).toString("hex").padEnd(64, "0").slice(0, 64);

  await admin.query(
    `insert into orders (id, tenant_id, guest_access_token_hash, fulfillment_type, customer_name, currency, total_cents)
     values ($1, $2, $3, 'pickup', 'Max Mustermann', 'EUR', $4)`,
    [orderId, tenantId, tokenHash, amountCents],
  );

  const stripeAccountId = `acct_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await admin.query(
    `insert into payment_accounts (tenant_id, stripe_account_id, status, charges_enabled, payouts_enabled, charge_model)
     values ($1, $2, 'enabled', true, true, $3)
     on conflict (tenant_id) do update set stripe_account_id = excluded.stripe_account_id, charges_enabled = true`,
    [tenantId, stripeAccountId, model],
  );

  const paymentId = randomUUID();
  await admin.query(
    `insert into payments (id, tenant_id, order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_account_id, amount_cents, currency, status, charge_model)
     values ($1, $2, $3, $4, $5, $6, $7, 'EUR', 'paid', $8)`,
    [
      paymentId,
      tenantId,
      orderId,
      `cs_test_${randomUUID().replace(/-/g, "")}`,
      `pi_test_${randomUUID().replace(/-/g, "")}`,
      stripeAccountId,
      amountCents,
      model,
    ],
  );

  return { orderId, paymentId };
}

describe.skipIf(!dbAvailable)("refunds (ticket #26, risk:payment)", () => {
  const admin = new Client({ connectionString: DB_URL });
  let fixture: TwoTenantFixture;

  beforeAll(async () => {
    await admin.connect();
  });

  afterEach(async () => {
    if (fixture) {
      // Deletion order matters: refunds -> payments -> orders, since all
      // three are `on delete restrict` by design (never silently lose a
      // financial record) -- deleting orders first (as an earlier draft of
      // this cleanup did) trips the payments_order_id_fkey/refunds_*_fkey
      // constraints.
      await admin.query(`delete from refunds where tenant_id in ($1, $2)`, [
        fixture.tenantA.tenantId,
        fixture.tenantB.tenantId,
      ]);
      await admin.query(`delete from payments where tenant_id in ($1, $2)`, [
        fixture.tenantA.tenantId,
        fixture.tenantB.tenantId,
      ]);
      await admin.query(`delete from orders where tenant_id in ($1, $2)`, [
        fixture.tenantA.tenantId,
        fixture.tenantB.tenantId,
      ]);
      await admin.query(`delete from payment_accounts where tenant_id in ($1, $2)`, [
        fixture.tenantA.tenantId,
        fixture.tenantB.tenantId,
      ]);
    }
    await fixture?.cleanup();
  });

  afterAll(async () => {
    await admin.end();
  });

  async function seedFixtureWithManager(): Promise<{
    fixture: TwoTenantFixture;
    managerId: string;
    staffId: string;
  }> {
    const managerId = randomUUID();
    const staffId = randomUUID();
    const seeded = await seedTwoTenantFixture(admin, {
      tenantA: { additionalMembers: [{ userId: managerId, role: "manager" }] },
      tenantB: { additionalMembers: [{ userId: staffId, role: "staff" }] },
    });
    return { fixture: seeded, managerId, staffId };
  }

  it("isolates immutable direct and destination snapshots across restaurants", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const a = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000, "direct");
    const b = await seedPaidPayment(admin, fixture.tenantB.tenantId);
    const rows = await queryAsUser(
      admin,
      seed.managerId,
      "select id, charge_model from payments where id in ($1,$2)",
      [a.paymentId, b.paymentId],
    );
    expect(rows.rows).toEqual([{ id: a.paymentId, charge_model: "direct" }]);
    await expect(
      queryAsUser(admin, seed.managerId, "update payments set charge_model='direct' where id=$1", [
        b.paymentId,
      ]),
    ).rejects.toThrow();
    await expect(
      admin.query("update payments set charge_model='destination' where id=$1", [a.paymentId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query("update payment_accounts set charge_model='direct' where tenant_id=$1", [
        fixture.tenantB.tenantId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query(
        `insert into payments (tenant_id,order_id,stripe_checkout_session_id,stripe_account_id,amount_cents,currency,charge_model)
      select tenant_id,order_id,$2,stripe_account_id,amount_cents,currency,'destination' from payments where id=$1`,
        [a.paymentId, `cs_test_${randomUUID()}`],
      ),
    ).rejects.toThrow(/charge model/);
  });

  it("issues a full refund and transitions it pending -> succeeded", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const insertResult = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, 2000, 'EUR', 'Volle Rückerstattung', $4) returning id, status`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    expect(insertResult.rows[0]!.status).toBe("pending");
    const refundId = insertResult.rows[0]!.id as string;

    // Finalization (pending -> succeeded|failed|unconfirmed) is service_role-only
    // via finalize_refund() (issue #93) -- a direct authenticated UPDATE is no
    // longer permitted, matching apps/web/src/lib/payments/refund-service.ts's
    // real code path.
    await admin.query(`select finalize_refund($1, 'succeeded', $2)`, [
      refundId,
      `re_test_${randomUUID().replace(/-/g, "")}`,
    ]);

    const refundRow = await admin.query(
      `select status, stripe_refund_id from refunds where id = $1`,
      [refundId],
    );
    expect(refundRow.rows[0].status).toBe("succeeded");
    expect(refundRow.rows[0].stripe_refund_id).toMatch(/^re_test_/);
  });

  it("supports multiple partial refunds against the same payment, summing exactly to the paid amount", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const first = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, status)
       values ($1, $2, $3, 700, 'EUR', 'erste Teilerstattung', $4, 'pending') returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    expect(first.rows).toHaveLength(1);
    await admin.query(`select finalize_refund($1, 'succeeded', $2)`, [
      first.rows[0]!.id,
      `re_test_${randomUUID().replace(/-/g, "")}`,
    ]);

    const second = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, status)
       values ($1, $2, $3, 1300, 'EUR', 'Rest erstatten', $4, 'pending') returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    expect(second.rows).toHaveLength(1);
    await admin.query(`select finalize_refund($1, 'succeeded', $2)`, [
      second.rows[0]!.id,
      `re_test_${randomUUID().replace(/-/g, "")}`,
    ]);

    const total = await admin.query(
      `select coalesce(sum(amount_cents), 0)::int as total from refunds where payment_id = $1 and status = 'succeeded'`,
      [paymentId],
    );
    expect(total.rows[0].total).toBe(2000);

    // A third refund of even 1 cent now exceeds the paid amount.
    await expect(
      queryAsUser(
        admin,
        seed.managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
         values ($1, $2, $3, 1, 'EUR', 'zu viel', $4)`,
        [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
      ),
    ).rejects.toThrow(/exceed the paid amount/i);
  });

  it("rejects a single refund request that alone exceeds the paid amount", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    await expect(
      queryAsUser(
        admin,
        seed.managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
         values ($1, $2, $3, 2001, 'EUR', 'zu viel', $4)`,
        [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
      ),
    ).rejects.toThrow(/exceed the paid amount/i);
  });

  it("rejects a refund against a payment that is not status='paid'", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);
    await admin.query(`update payments set status = 'flagged_for_review' where id = $1`, [
      paymentId,
    ]);

    await expect(
      queryAsUser(
        admin,
        seed.managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
         values ($1, $2, $3, 100, 'EUR', 'grund', $4)`,
        [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
      ),
    ).rejects.toThrow(/status 'paid'/i);
  });

  it("a failed refund attempt does not count against the remaining refundable amount, and a following full-amount refund succeeds", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const failedAttempt = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, 2000, 'EUR', 'erster Versuch', $4) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    // Finalization is service_role-only via finalize_refund() (issue #93).
    await admin.query(`select finalize_refund($1, 'failed', null)`, [failedAttempt.rows[0]!.id]);

    // The full amount is still refundable -- the failed attempt released its reservation.
    const retry = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, 2000, 'EUR', 'erneuter Versuch', $4) returning id, status`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    expect(retry.rows[0]!.status).toBe("pending");
  });

  // Regression test for the epic-7 batch review cycle-2 HIGH finding: an
  // 'unconfirmed' refund (ambiguous Stripe failure -- see refund-service.ts's
  // module header) must block ANY further refund attempt against the same
  // payment, not just ones that would exceed the amount headroom. Previously
  // only the running-total amount check existed, so a second, smaller
  // attempt could still reach Stripe with its own fresh idempotency key
  // while the first attempt's real outcome at Stripe was still unknown.
  it("rejects any further refund insert while an unconfirmed refund exists for the same payment, even with amount headroom", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const ambiguousAttempt = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, 200, 'EUR', 'Netzwerkfehler, Ausgang unklar', $4) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );
    // Finalization is service_role-only via finalize_refund() (issue #93).
    await admin.query(`select finalize_refund($1, 'unconfirmed', null)`, [
      ambiguousAttempt.rows[0]!.id,
    ]);

    // Only 200 of 2000 cents is reserved -- plenty of amount headroom for a
    // 100-cent second attempt, so only the existence check (not the amount
    // check) can be what blocks it.
    await expect(
      queryAsUser(
        admin,
        seed.managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
         values ($1, $2, $3, 100, 'EUR', 'zweiter Versuch', $4)`,
        [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
      ),
    ).rejects.toThrow(/unconfirmed refund pending manual reconciliation/i);
  });

  // Regression test for issue #93: finalization (pending -> succeeded|failed|
  // unconfirmed) must be service_role-only via finalize_refund() -- even a
  // Manager holding payments.refund must not be able to finalize a refund
  // row directly via a plain UPDATE, since that would let a payments.refund
  // holder flip a still-pending row (whose own finalize call may have been
  // lost) to e.g. 'failed' without going through the trusted server code
  // path that actually confirms the Stripe outcome.
  // Issue #97, risk:payment: two rapid double-clicked submissions of the
  // same partial refund previously each individually passed the
  // never-exceed-paid-amount check (as long as both fit under the
  // remaining headroom) and created two independent refunds. The
  // unique index on (payment_id, request_token) closes this: a second
  // INSERT for the same payment carrying the identical client-generated
  // token is rejected outright, so only one refund row is ever created.
  it("rejects a second refund insert carrying the same request_token for the same payment (double-click double-submit)", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);
    const requestToken = randomUUID();

    const first = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, request_token)
       values ($1, $2, $3, 500, 'EUR', 'Doppelklick', $4, $5) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId, requestToken],
    );
    expect(first.rows).toHaveLength(1);

    // Same payment, same request token (simulating a double-clicked
    // resubmission of the identical in-flight request) -- rejected, even
    // though the amount alone would easily fit under the remaining
    // headroom (500 + 500 = 1000 <= 2000).
    await expect(
      queryAsUser(
        admin,
        seed.managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, request_token)
         values ($1, $2, $3, 500, 'EUR', 'Doppelklick', $4, $5)`,
        [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId, requestToken],
      ),
    ).rejects.toThrow(/duplicate key value|unique constraint/i);

    const count = await admin.query(
      `select count(*)::int as count from refunds where payment_id = $1`,
      [paymentId],
    );
    expect(count.rows[0].count).toBe(1);
  });

  it("allows a second, genuinely distinct refund attempt against the same payment with a DIFFERENT request_token", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const first = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, request_token)
       values ($1, $2, $3, 500, 'EUR', 'erste Teilerstattung', $4, $5) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId, randomUUID()],
    );
    expect(first.rows).toHaveLength(1);

    const second = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, request_token)
       values ($1, $2, $3, 500, 'EUR', 'zweite Teilerstattung', $4, $5) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId, randomUUID()],
    );
    expect(second.rows).toHaveLength(1);

    const count = await admin.query(
      `select count(*)::int as count from refunds where payment_id = $1`,
      [paymentId],
    );
    expect(count.rows[0].count).toBe(2);
  });

  it("denies a payments.refund holder from finalizing a refund row directly (must go through finalize_refund())", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    const inserted = await queryAsUser(
      admin,
      seed.managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, 500, 'EUR', 'grund', $4) returning id`,
      [fixture.tenantA.tenantId, paymentId, orderId, seed.managerId],
    );

    await expect(
      queryAsUser(admin, seed.managerId, `update refunds set status = 'succeeded' where id = $1`, [
        inserted.rows[0]!.id,
      ]),
    ).rejects.toThrow(/permission denied/i);

    const row = await admin.query(`select status from refunds where id = $1`, [
      inserted.rows[0]!.id,
    ]);
    expect(row.rows[0]!.status).toBe("pending");
  });

  it("denies a refund insert from a member without payments.refund (permission-denied case)", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantB.tenantId, 2000);

    await expectCrossTenantDenied({
      client: admin,
      actorUserId: seed.staffId,
      sql: `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
            values ($1, $2, $3, 500, 'EUR', 'grund', $4) returning id`,
      params: [fixture.tenantB.tenantId, paymentId, orderId, seed.staffId],
    });

    const refundCount = await admin.query(
      `select count(*)::int as count from refunds where payment_id = $1`,
      [paymentId],
    );
    expect(refundCount.rows[0].count).toBe(0);
  });

  it("never leaks or lets one tenant's payment be refunded via another tenant's membership (cross-tenant isolation)", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantA.tenantId, 2000);

    // tenantB's manager (has payments.refund in their own tenant) cannot
    // refund tenantA's payment by claiming tenantA's tenant_id -- RLS denies
    // it because has_tenant_permission is evaluated for the *acting* user's
    // own membership, which has no role in tenantA at all.
    await expectCrossTenantDenied({
      client: admin,
      actorUserId: fixture.tenantB.ownerId,
      sql: `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
            values ($1, $2, $3, 500, 'EUR', 'grund', $4) returning id`,
      params: [fixture.tenantA.tenantId, paymentId, orderId, fixture.tenantB.ownerId],
    });

    const refundCount = await admin.query(
      `select count(*)::int as count from refunds where payment_id = $1`,
      [paymentId],
    );
    expect(refundCount.rows[0].count).toBe(0);

    // Even the tenantA owner cannot smuggle a cross-tenant reference by
    // passing tenantB's own tenant_id alongside tenantA's payment/order id --
    // the ensure_refund_matches_payment_and_within_limit() trigger's own
    // tenant-match check rejects it independently of RLS.
    await expect(
      queryAsUser(
        admin,
        fixture.tenantA.ownerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
         values ($1, $2, $3, 500, 'EUR', 'grund', $4)`,
        [fixture.tenantB.tenantId, paymentId, orderId, fixture.tenantA.ownerId],
      ),
    ).rejects.toThrow(/permission denied|row-level security|must match its payment/i);
  });

  it("restricts refund/payment history reads to members holding payments.read", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { paymentId } = await seedPaidPayment(admin, fixture.tenantB.tenantId, 2000);

    // staff (no payments.read) sees nothing.
    const asStaff = await queryAsUser(
      admin,
      seed.staffId,
      `select id from payments where id = $1`,
      [paymentId],
    );
    expect(asStaff.rows).toHaveLength(0);

    // tenantB's owner (payments.read via the Owner role, which holds every
    // permission) sees the payment.
    const asOwner = await queryAsUser(
      admin,
      fixture.tenantB.ownerId,
      `select id from payments where id = $1`,
      [paymentId],
    );
    expect(asOwner.rows).toHaveLength(1);
  });

  it("never leaks payments/orders reads across tenants via payments_select_payments_read/orders_select_payments_read, even for a holder of payments.read in their OWN tenant (Opus epic-7 batch review finding 2)", async () => {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const { orderId, paymentId } = await seedPaidPayment(admin, fixture.tenantB.tenantId, 2000);

    // seed.managerId holds payments.read/payments.refund, but only in
    // tenantA -- has_tenant_permission(tenant_id, 'payments.read') must
    // evaluate false for tenantB's rows regardless of that unrelated grant.
    const paymentsAsTenantAManager = await queryAsUser(
      admin,
      seed.managerId,
      `select id from payments where id = $1`,
      [paymentId],
    );
    expect(paymentsAsTenantAManager.rows).toHaveLength(0);

    const ordersAsTenantAManager = await queryAsUser(
      admin,
      seed.managerId,
      `select id from orders where id = $1`,
      [orderId],
    );
    expect(ordersAsTenantAManager.rows).toHaveLength(0);

    // Sanity check: tenantB's own owner (payments.read via the Owner role)
    // can see both rows -- proves the empty results above are cross-tenant
    // denial, not a broken policy that hides everything from everyone.
    const paymentsAsTenantBOwner = await queryAsUser(
      admin,
      fixture.tenantB.ownerId,
      `select id from payments where id = $1`,
      [paymentId],
    );
    expect(paymentsAsTenantBOwner.rows).toHaveLength(1);

    const ordersAsTenantBOwner = await queryAsUser(
      admin,
      fixture.tenantB.ownerId,
      `select id from orders where id = $1`,
      [orderId],
    );
    expect(ordersAsTenantBOwner.rows).toHaveLength(1);
  });

  // Refund lifecycle (migration 20261227090000).
  async function reserve(managerId: string, tenantId: string, seeded: Seeded, amount: number) {
    const inserted = await queryAsUser(
      admin,
      managerId,
      `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id)
       values ($1, $2, $3, $4, 'EUR', 'grund', $5) returning id`,
      [tenantId, seeded.paymentId, seeded.orderId, amount, managerId],
    );
    return inserted.rows[0]!.id as string;
  }

  /** Runs a statement as `service_role`, so the update guard applies as in production. */
  async function asService(sql: string, params: unknown[] = []) {
    await admin.query("begin");
    try {
      await admin.query("set local role service_role");
      const result = await admin.query(sql, params);
      await admin.query("commit");
      return result;
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  }

  async function applyStatus(refundId: string, status: string, providerId: string) {
    const result = await asService("select apply_refund_status($1, $2, $3) as changed", [
      refundId,
      status,
      providerId,
    ]);
    return result.rows[0]!.changed as boolean;
  }

  async function recordProvider(
    paymentId: string,
    providerId: string,
    amount: number,
    status: string,
    appRefundId: string | null = null,
  ) {
    const result = await asService(
      "select * from record_provider_refund($1, $2, $3, 'EUR', $4, $5)",
      [paymentId, providerId, amount, status, appRefundId],
    );
    return result.rows[0] as { refund_id: string; changed: boolean; created: boolean };
  }

  async function refundRows(paymentId: string) {
    const rows = await admin.query(
      `select id, tenant_id, status, source, actor_user_id, stripe_refund_id, amount_cents
         from refunds where payment_id = $1 order by created_at, id`,
      [paymentId],
    );
    return rows.rows;
  }

  const providerRefundId = () => `re_test_${randomUUID().replace(/-/g, "")}`;

  async function seedLifecycle() {
    const seed = await seedFixtureWithManager();
    fixture = seed.fixture;
    const tenantId = fixture.tenantA.tenantId;
    const seeded = await seedPaidPayment(admin, tenantId, 2000);
    return { ...seed, tenantId, seeded };
  }

  it("executes the reconciliation runbook SQL against unconfirmed rows", async () => {
    const { managerId, tenantId, seeded } = await seedLifecycle();
    const runbook = readFileSync(
      new URL("../../../docs/operations/refund-reconciliation.md", import.meta.url),
      "utf8",
    );
    const statements = [...runbook.matchAll(/```sql\r?\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
    expect(statements).toHaveLength(2);

    const first = await reserve(managerId, tenantId, seeded, 500);
    await admin.query(`select finalize_refund($1, 'unconfirmed', null)`, [first]);
    await admin.query(
      statements[0]!
        .replace("<refund-id>", first)
        .replace("<provider-refund-id>", providerRefundId()),
    );
    const second = await reserve(managerId, tenantId, seeded, 500);
    await admin.query(`select finalize_refund($1, 'unconfirmed', null)`, [second]);
    await admin.query(statements[1]!.replace("<refund-id>", second));

    const statuses = await admin.query(`select id, status from refunds where payment_id = $1`, [
      seeded.paymentId,
    ]);
    expect(statuses.rows).toEqual(
      expect.arrayContaining([
        { id: first, status: "succeeded" },
        { id: second, status: "failed" },
      ]),
    );
  });

  it("keeps an open refund reserved, settles it once and releases it if it later fails", async () => {
    const { managerId, tenantId, seeded } = await seedLifecycle();
    const refundId = await reserve(managerId, tenantId, seeded, 2000);
    const providerId = providerRefundId();

    expect(await applyStatus(refundId, "pending", providerId)).toBe(true);
    expect(await applyStatus(refundId, "pending", providerId)).toBe(false);
    await expect(reserve(managerId, tenantId, seeded, 1)).rejects.toThrow(/exceed/);

    expect(await applyStatus(refundId, "succeeded", providerId)).toBe(true);
    expect(await applyStatus(refundId, "pending", providerId)).toBe(false);
    expect(await applyStatus(refundId, "failed", providerId)).toBe(true);
    // failed is final: a late success event changes nothing.
    expect(await applyStatus(refundId, "succeeded", providerId)).toBe(false);

    await expect(reserve(managerId, tenantId, seeded, 2000)).resolves.toBeDefined();
  });

  it("never counts an app refund twice, even before the app stored the provider id", async () => {
    const { managerId, tenantId, seeded } = await seedLifecycle();
    const refundId = await reserve(managerId, tenantId, seeded, 500);
    const providerId = providerRefundId();

    const first = await recordProvider(seeded.paymentId, providerId, 500, "succeeded", refundId);
    expect(first).toEqual({ refund_id: refundId, changed: true, created: false });
    // The app's own write arrives afterwards, then the event is redelivered.
    expect(await applyStatus(refundId, "succeeded", providerId)).toBe(false);
    const again = await recordProvider(seeded.paymentId, providerId, 500, "succeeded");
    expect(again.changed).toBe(false);

    expect(await refundRows(seeded.paymentId)).toHaveLength(1);
  });

  it("records a dashboard refund for the payment's tenant, also while another refund is unconfirmed", async () => {
    const { managerId, tenantId, seeded } = await seedLifecycle();
    const open = await reserve(managerId, tenantId, seeded, 200);
    await admin.query(`select finalize_refund($1, 'unconfirmed', null)`, [open]);
    const providerId = providerRefundId();

    const recorded = await recordProvider(seeded.paymentId, providerId, 1900, "succeeded");
    expect(recorded.created).toBe(true);
    expect((await recordProvider(seeded.paymentId, providerId, 1900, "succeeded")).changed).toBe(
      false,
    );

    const provider = (await refundRows(seeded.paymentId)).find((row) => row.source === "provider");
    expect(provider).toMatchObject({
      tenant_id: tenantId,
      status: "succeeded",
      actor_user_id: null,
      stripe_refund_id: providerId,
      amount_cents: 1900,
    });
  });

  it("keeps provider refunds and disconnects strictly within one tenant", async () => {
    const { managerId, seeded } = await seedLifecycle();
    const other = await seedPaidPayment(admin, fixture.tenantB.tenantId, 2000);
    const providerId = providerRefundId();
    await recordProvider(other.paymentId, providerId, 500, "succeeded");

    // The same provider id can never be attached to tenant A's payment.
    await expect(recordProvider(seeded.paymentId, providerId, 500, "failed")).rejects.toThrow(
      /another payment/,
    );
    // Tenant A's manager neither sees nor writes tenant B's provider row.
    const visible = await queryAsUser(
      admin,
      managerId,
      "select id from refunds where payment_id = $1",
      [other.paymentId],
    );
    expect(visible.rows).toHaveLength(0);

    const accounts = await admin.query(
      "select tenant_id, stripe_account_id from payment_accounts where tenant_id in ($1, $2)",
      [fixture.tenantA.tenantId, fixture.tenantB.tenantId],
    );
    const accountOf = (tenantId: string) =>
      accounts.rows.find((row) => row.tenant_id === tenantId)!.stripe_account_id as string;

    const disconnected = await asService("select * from disconnect_connect_account($1, now())", [
      accountOf(fixture.tenantA.tenantId),
    ]);
    expect(disconnected.rows).toHaveLength(1);
    // A later status snapshot must not re-enable a disconnected account.
    await asService(
      "select apply_connect_account_snapshot($1, now() + interval '1 minute', 'enabled', true, true, null)",
      [accountOf(fixture.tenantA.tenantId)],
    );

    const state = await admin.query(
      "select tenant_id, charges_enabled, status from payment_accounts where tenant_id in ($1, $2)",
      [fixture.tenantA.tenantId, fixture.tenantB.tenantId],
    );
    expect(state.rows).toEqual(
      expect.arrayContaining([
        { tenant_id: fixture.tenantA.tenantId, charges_enabled: false, status: "restricted" },
        { tenant_id: fixture.tenantB.tenantId, charges_enabled: true, status: "enabled" },
      ]),
    );
  });

  it("denies the lifecycle functions and provider-sourced inserts to members", async () => {
    const { managerId, tenantId, seeded } = await seedLifecycle();
    for (const sql of [
      "select apply_refund_status(gen_random_uuid(), 'failed', 're_x')",
      "select * from record_provider_refund(gen_random_uuid(), 're_x', 1, 'EUR', 'succeeded', null)",
      "select * from disconnect_connect_account('acct_x', now())",
    ]) {
      await expect(queryAsUser(admin, managerId, sql)).rejects.toThrow(/permission denied/i);
    }
    await expect(
      queryAsUser(
        admin,
        managerId,
        `insert into refunds (tenant_id, payment_id, order_id, amount_cents, currency, reason, actor_user_id, source)
         values ($1, $2, $3, 5000, 'EUR', 'grund', $4, 'provider')`,
        [tenantId, seeded.paymentId, seeded.orderId, managerId],
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

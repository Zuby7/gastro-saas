// Integration tests for `reset_disconnected_connect_account()` and the
// `payment_accounts` grants (issue #252, #254, #258). Same DB-probe/skip pattern as the other database integration suites.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { queryAsUser, seedTwoTenantFixture, type TwoTenantFixture } from "@gastro-saas/testing";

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
    throw new Error(`[stripe-reconnect.integration.test] no reachable Postgres at ${DB_URL}.`);
  }
  console.warn(`[stripe-reconnect.integration.test] Skipping: no reachable Postgres at ${DB_URL}.`);
}

describe.skipIf(!dbAvailable)("reset_disconnected_connect_account()", () => {
  const admin = new Client({ connectionString: DB_URL });
  let fixture: TwoTenantFixture;

  beforeAll(async () => {
    await admin.connect();
  });

  afterEach(async () => {
    if (!fixture) return;
    const tenants = [fixture.tenantA.tenantId, fixture.tenantB.tenantId];
    for (const table of ["payments", "orders"]) {
      await admin.query(`delete from ${table} where tenant_id = any($1::uuid[])`, [tenants]);
    }
    await fixture.cleanup();
  });

  afterAll(async () => {
    await admin.end();
  });

  const suffix = () => fixture.tenantA.tenantId.replace(/-/g, "").slice(0, 12);

  async function seedAccounts(
    chargeModel: "destination" | "direct" = "direct",
    options?: Parameters<typeof seedTwoTenantFixture>[1],
  ) {
    fixture = await seedTwoTenantFixture(admin, options);
    const ids = { a: `acct_a_${suffix()}`, b: `acct_b_${suffix()}` };
    for (const [tenant, account] of [
      [fixture.tenantA, ids.a],
      [fixture.tenantB, ids.b],
    ] as const) {
      await admin.query(
        `insert into payment_accounts
           (tenant_id, stripe_account_id, charge_model, status, charges_enabled, payouts_enabled)
         values ($1, $2, $3, 'enabled', true, true)`,
        [tenant.tenantId, account, chargeModel],
      );
    }
    return ids;
  }

  async function reset(tenantId: string): Promise<boolean> {
    const result = await admin.query<{ reset: boolean }>(
      `select reset_disconnected_connect_account($1) as reset`,
      [tenantId],
    );
    return result.rows[0]!.reset;
  }

  async function readRow(tenantId: string) {
    const result = await admin.query(`select * from payment_accounts where tenant_id = $1`, [
      tenantId,
    ]);
    return result.rows[0];
  }

  it("leaves a connected account untouched", async () => {
    const ids = await seedAccounts();
    expect(await reset(fixture.tenantA.tenantId)).toBe(false);
    expect(await readRow(fixture.tenantA.tenantId)).toMatchObject({
      stripe_account_id: ids.a,
      connection_generation: 0,
      charges_enabled: true,
    });
  });

  it("resets only the disconnected tenant, once, and ignores late events for the old account", async () => {
    const ids = await seedAccounts();
    await admin.query(`select disconnect_connect_account($1, now())`, [ids.a]);

    expect(await reset(fixture.tenantA.tenantId)).toBe(true);
    expect(await reset(fixture.tenantA.tenantId)).toBe(false);

    await admin.query(
      `select apply_connect_account_snapshot($1, now(), 'enabled', true, true, null)`,
      [ids.a],
    );
    await admin.query(`select disconnect_connect_account($1, now())`, [ids.a]);

    expect(await readRow(fixture.tenantA.tenantId)).toMatchObject({
      stripe_account_id: null,
      disconnected_at: null,
      last_event_at: null,
      onboarding_completed_at: null,
      status: "pending",
      charges_enabled: false,
      payouts_enabled: false,
      connection_generation: 1,
    });
    expect(await readRow(fixture.tenantB.tenantId)).toMatchObject({
      stripe_account_id: ids.b,
      connection_generation: 0,
      charges_enabled: true,
    });
  });

  async function seedDestinationPayment(tenantId: string, accountId: string, paymentId: string) {
    const orderId = randomUUID();
    await admin.query(
      `insert into orders (id, tenant_id, guest_access_token_hash, fulfillment_type,
                           customer_name, currency, total_cents)
       values ($1, $2, $3, 'pickup', 'Max Mustermann', 'EUR', 1250)`,
      [orderId, tenantId, randomUUID().replace(/-/g, "").repeat(2)],
    );
    await admin.query(
      `insert into payments (id, tenant_id, order_id, stripe_checkout_session_id,
                             stripe_account_id, charge_model, amount_cents, currency)
       values ($1, $2, $3, $4, $5, 'destination', 1250, 'EUR')`,
      [paymentId, tenantId, orderId, `cs_test_${suffix()}`, accountId],
    );
  }

  it("switches a destination account to direct on reset, keeping old payments and other tenants", async () => {
    const ids = await seedAccounts("destination");
    const paymentId = randomUUID();
    await seedDestinationPayment(fixture.tenantA.tenantId, ids.a, paymentId);
    await admin.query(`select disconnect_connect_account($1, now())`, [ids.a]);

    expect(await reset(fixture.tenantA.tenantId)).toBe(true);

    expect((await readRow(fixture.tenantA.tenantId)).charge_model).toBe("direct");
    expect((await readRow(fixture.tenantB.tenantId)).charge_model).toBe("destination");
    const payment = await admin.query(
      `select charge_model, stripe_account_id from payments where id = $1`,
      [paymentId],
    );
    expect(payment.rows[0]).toEqual({ charge_model: "destination", stripe_account_id: ids.a });
    await expect(
      admin.query(`update payments set charge_model = 'direct' where id = $1`, [paymentId]),
    ).rejects.toThrow(/immutable/i);

    // A late confirmation may mark the old payment; the restaurant sees it,
    // another tenant does not.
    await admin.query(`update payments set status = 'flagged_for_review' where id = $1`, [
      paymentId,
    ]);
    const sql = `select status from payments where id = $1`;
    const own = await queryAsUser(admin, fixture.tenantA.ownerId, sql, [paymentId]);
    expect(own.rows).toEqual([{ status: "flagged_for_review" }]);
    const foreign = await queryAsUser(admin, fixture.tenantB.ownerId, sql, [paymentId]);
    expect(foreign.rows).toEqual([]);
  });

  it("never lets a connected account or any other update change the charge model", async () => {
    const ids = await seedAccounts("destination");
    const change = `update payment_accounts set charge_model = 'direct' where tenant_id = $1`;
    const tenant = [fixture.tenantA.tenantId];

    await expect(admin.query(change, tenant)).rejects.toThrow(/immutable/i);
    await expect(
      admin.query(
        `update payment_accounts set charge_model = 'direct', stripe_account_id = null
          where tenant_id = $1`,
        tenant,
      ),
    ).rejects.toThrow(/immutable/i);

    await admin.query(`select disconnect_connect_account($1, now())`, [ids.a]);
    // Disconnected, but the old account reference stays.
    await expect(admin.query(change, tenant)).rejects.toThrow(/immutable/i);
    expect((await readRow(fixture.tenantA.tenantId)).charge_model).toBe("destination");
  });

  it("hides account_request from members while the payments page columns stay readable", async () => {
    const managerId = randomUUID();
    await seedAccounts("direct", {
      tenantA: {
        additionalMembers: [
          { userId: managerId, email: `manager-${managerId}@example.test`, role: "manager" },
        ],
      },
    });
    const tenant = [fixture.tenantA.tenantId];
    await admin.query(
      `update payment_accounts set account_request = '{"email":"owner@example.test"}'
        where tenant_id = $1`,
      tenant,
    );
    // The columns selected by /account/payments.
    const page = `select stripe_account_id, charge_model, status, requirements_summary,
                         disconnected_at, last_event_at
                    from payment_accounts where tenant_id = $1`;

    for (const userId of [managerId, fixture.tenantA.ownerId, fixture.tenantB.ownerId]) {
      for (const column of ["account_request", "*"]) {
        await expect(
          queryAsUser(
            admin,
            userId,
            `select ${column} from payment_accounts where tenant_id = $1`,
            tenant,
          ),
        ).rejects.toThrow(/permission denied/i);
      }
    }
    expect((await queryAsUser(admin, managerId, page, tenant)).rows).toHaveLength(1);
    expect((await queryAsUser(admin, fixture.tenantB.ownerId, page, tenant)).rows).toEqual([]);
  });

  it("cannot be called by any signed-in member, for their own or another tenant", async () => {
    const ids = await seedAccounts();
    await admin.query(`select disconnect_connect_account($1, now())`, [ids.a]);

    for (const userId of [fixture.tenantA.ownerId, fixture.tenantB.ownerId]) {
      await expect(
        queryAsUser(admin, userId, `select reset_disconnected_connect_account($1)`, [
          fixture.tenantA.tenantId,
        ]),
      ).rejects.toThrow(/permission denied/i);
    }
    expect((await readRow(fixture.tenantA.tenantId)).stripe_account_id).toBe(ids.a);
  });
});

// Integration tests for `reset_disconnected_connect_account()` (issue #252,
// #254). Same DB-probe/skip pattern as the other database integration suites.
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
    await fixture?.cleanup();
  });

  afterAll(async () => {
    await admin.end();
  });

  const suffix = () => fixture.tenantA.tenantId.replace(/-/g, "").slice(0, 12);

  async function seedAccounts() {
    fixture = await seedTwoTenantFixture(admin);
    const ids = { a: `acct_a_${suffix()}`, b: `acct_b_${suffix()}` };
    for (const [tenant, account] of [
      [fixture.tenantA, ids.a],
      [fixture.tenantB, ids.b],
    ] as const) {
      await admin.query(
        `insert into payment_accounts
           (tenant_id, stripe_account_id, charge_model, status, charges_enabled, payouts_enabled)
         values ($1, $2, 'direct', 'enabled', true, true)`,
        [tenant.tenantId, account],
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

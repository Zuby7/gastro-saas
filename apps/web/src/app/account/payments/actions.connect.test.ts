import { beforeEach, describe, expect, it, vi } from "vitest";

const getUserMock = vi.fn();
const rpcMock = vi.fn();
const adminRpcMock = vi.fn();
const createAccountMock = vi.fn();
const createLinkMock = vi.fn();
const auditMock = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

/** One in-memory payment_accounts row, shared by session and admin client. */
let row: Record<string, unknown> | null;
let profile: Record<string, unknown>;
let failNextAccountWrite: boolean;

function select(table: string) {
  const data = () => {
    if (table === "tenant_memberships") return { tenant_id: "tenant-1", role: "owner" };
    if (table === "tenants") return { name: "Da Mario", slug: "da-mario" };
    if (table === "restaurant_profiles") return profile;
    return row && { ...row };
  };
  const chain = {
    eq: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: data(), error: null }),
  };
  return chain;
}

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: getUserMock },
    rpc: rpcMock,
    from: (table: string) => ({ select: () => select(table) }),
  }),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    rpc: adminRpcMock,
    from: (table: string) => ({
      select: () => select(table),
      upsert: async (payload: Record<string, unknown>) => {
        row ??= {
          stripe_account_id: null,
          account_request: null,
          connection_generation: 0,
          ...payload,
        };
        return { error: null };
      },
      update: (payload: Record<string, unknown>) => {
        const filters: Array<() => boolean> = [];
        const chain = {
          eq: (column: string, value: unknown) => {
            if (column !== "tenant_id") filters.push(() => row![column] === value);
            return chain;
          },
          is: (column: string) => {
            filters.push(() => row![column] === null);
            return chain;
          },
          select: () => chain,
          then: (resolve: (value: { data: unknown; error: unknown }) => void) => {
            if (payload.stripe_account_id && failNextAccountWrite) {
              failNextAccountWrite = false;
              return resolve({ data: null, error: { message: "db down" } });
            }
            const matched = filters.every((matches) => matches());
            if (matched) Object.assign(row!, payload);
            resolve({ data: matched ? [{ ...row }] : [], error: null });
          },
        };
        return chain;
      },
    }),
  }),
}));

vi.mock("@/lib/audit/record-menu-admin-audit-event", () => ({
  recordMenuAdminAuditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/stripe/client", () => ({ createStripeClient: () => ({}) }));
vi.mock("@/lib/stripe/connect", () => ({
  createConnectedAccount: (...args: unknown[]) => createAccountMock(...args),
  createOnboardingAccountLink: (...args: unknown[]) => createLinkMock(...args),
}));

async function connect() {
  const { startStripeOnboardingAction } = await import("./actions");
  return startStripeOnboardingAction({}, new FormData());
}

const invalidRequest = Object.assign(new Error("bad url"), { type: "StripeInvalidRequestError" });
const redirected = "NEXT_REDIRECT:https://connect.stripe.com/x";
const keys = () => createAccountMock.mock.calls.map((call) => call[2].idempotencyKey);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  row = null;
  profile = { display_name: "Trattoria Da Mario", contact_email: "info@example.com", phone: null };
  failNextAccountWrite = false;
  getUserMock.mockResolvedValue({ data: { user: { id: "user-1", email: "o@example.com" } } });
  rpcMock.mockResolvedValue({ data: null, error: null });
  createAccountMock.mockResolvedValue({ id: "acct_new" });
  createLinkMock.mockResolvedValue({ url: "https://connect.stripe.com/x" });
});

describe("startStripeOnboardingAction -- prefill and reconnect (issue #254)", () => {
  it("prefills from the restaurant's data and drops the snapshot once recorded", async () => {
    await expect(connect()).rejects.toThrow(redirected);
    expect(createAccountMock.mock.calls[0]![1].prefill.business_profile).toMatchObject({
      name: "Trattoria Da Mario",
      url: "https://app.example.com/r/da-mario",
    });
    expect(row).toMatchObject({ stripe_account_id: "acct_new", account_request: null });
  });

  it("retries once without prefill under another key when Stripe rejects a value", async () => {
    createAccountMock.mockRejectedValueOnce(invalidRequest);
    await expect(connect()).rejects.toThrow(redirected);
    expect(keys()).toEqual([
      "stripe-direct-account:tenant-1",
      "stripe-direct-account:tenant-1:plain",
    ]);
    expect(createAccountMock.mock.calls[1]![1]).not.toHaveProperty("prefill");
  });

  it("does not retry other errors and shows a plain message", async () => {
    createAccountMock.mockRejectedValue(
      Object.assign(new Error("x"), { type: "StripeConnectionError" }),
    );
    expect((await connect()).error).toContain("versuchen Sie es erneut");
    expect(createAccountMock).toHaveBeenCalledTimes(1);
  });

  it("repeats the identical request after a failed write, despite a profile edit", async () => {
    failNextAccountWrite = true;
    expect((await connect()).error).toBeTruthy();
    profile = { ...profile, display_name: "Neuer Name" };
    getUserMock.mockResolvedValue({ data: { user: { id: "user-1", email: "new@example.com" } } });
    await expect(connect()).rejects.toThrow(redirected);

    const [first, second] = createAccountMock.mock.calls;
    expect(second![1]).toEqual(first![1]);
    expect(second![2]).toEqual(first![2]);
  });

  it("reconnects with a new account under the next generation's key", async () => {
    row = {
      stripe_account_id: "acct_old",
      disconnected_at: "2026-12-27T10:00:00Z",
      connection_generation: 0,
      account_request: null,
      charge_model: "direct",
    };
    adminRpcMock.mockImplementation(async () => {
      Object.assign(row!, {
        stripe_account_id: null,
        disconnected_at: null,
        connection_generation: 1,
      });
      return { data: true, error: null };
    });

    await expect(connect()).rejects.toThrow(redirected);

    expect(adminRpcMock).toHaveBeenCalledWith("reset_disconnected_connect_account", {
      p_tenant_id: "tenant-1",
    });
    expect(keys()).toEqual(["stripe-direct-account:tenant-1:g1"]);
    expect(createLinkMock.mock.calls[0]![1].accountId).toBe("acct_new");
    expect(auditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "payment_account.reconnect_started" }),
    );
  });

  it("keeps the id another attempt stored while Stripe was creating the account", async () => {
    createAccountMock.mockImplementation(async () => {
      row!.stripe_account_id = "acct_first";
      return { id: "acct_second" };
    });

    await expect(connect()).rejects.toThrow(redirected);

    expect(row!.stripe_account_id).toBe("acct_first");
    expect(createLinkMock.mock.calls[0]![1].accountId).toBe("acct_first");
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("does not record an account after a reset changed the generation", async () => {
    createAccountMock.mockImplementation(async () => {
      row!.connection_generation = 1;
      return { id: "acct_stale" };
    });

    expect((await connect()).error).toContain("versuchen Sie es erneut");

    expect(row!.stripe_account_id).toBeNull();
    expect(createLinkMock).not.toHaveBeenCalled();
  });

  it("creates a direct account after resetting a destination account", async () => {
    row = {
      stripe_account_id: "acct_old",
      disconnected_at: "2026-12-27T10:00:00Z",
      connection_generation: 0,
      account_request: null,
      charge_model: "destination",
    };
    adminRpcMock.mockImplementation(async () => {
      Object.assign(row!, {
        stripe_account_id: null,
        disconnected_at: null,
        connection_generation: 1,
        charge_model: "direct",
      });
      return { data: true, error: null };
    });

    await expect(connect()).rejects.toThrow(redirected);

    expect(createAccountMock.mock.calls[0]![1].chargeModel).toBe("direct");
    expect(keys()).toEqual(["stripe-direct-account:tenant-1:g1"]);
  });

  it("never resets or creates without payments.connect", async () => {
    row = { stripe_account_id: "acct_old", disconnected_at: "2026-12-27T10:00:00Z" };
    rpcMock.mockResolvedValue({ data: null, error: { message: "denied" } });
    expect((await connect()).error).toContain("Berechtigung");
    expect(adminRpcMock).not.toHaveBeenCalled();
    expect(createAccountMock).not.toHaveBeenCalled();
  });
});

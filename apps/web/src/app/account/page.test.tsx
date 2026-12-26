import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const getUserMock = vi.fn();
const fromMock = vi.fn();
const rpcMock = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: getUserMock },
    from: fromMock,
    rpc: rpcMock,
  }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

function membershipQueryChain(result: { data: unknown }) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    order: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
    returns: vi.fn(async () => result),
  };
  return chain;
}

describe("AccountPage", () => {
  it("prefills the create-tenant fallback form with tenant name/slug carried in user_metadata (ticket #60)", async () => {
    getUserMock.mockResolvedValueOnce({
      data: {
        user: {
          id: "user-1",
          email: "owner@example.com",
          user_metadata: { tenant_name: "Pizzeria Napoli", tenant_slug: "pizzeria-napoli" },
        },
      },
    });
    fromMock.mockReturnValueOnce(membershipQueryChain({ data: null }));

    const { default: AccountPage } = await import("./page");
    const element = await AccountPage();
    render(element);

    expect(screen.getByLabelText("Restaurantname")).toHaveValue("Pizzeria Napoli");
    // Matched by partial label text (not the full string) so this test
    // doesn't depend on the exact wording of the slug/web-address field's
    // label, which is copy that legitimately changes independently (see
    // PR #108) -- both the old and new label mention "Speisekarte".
    expect(screen.getByLabelText(/Speisekarte/)).toHaveValue("pizzeria-napoli");
  });

  it("renders the fallback form without prefill when there is no tenant metadata", async () => {
    getUserMock.mockResolvedValueOnce({
      data: {
        user: { id: "user-2", email: "new@example.com", user_metadata: {} },
      },
    });
    fromMock.mockReturnValueOnce(membershipQueryChain({ data: null }));

    const { default: AccountPage } = await import("./page");
    const element = await AccountPage();
    render(element);

    expect(screen.getByLabelText("Restaurantname")).toHaveValue("");
  });

  it.each([
    { mollie: [{ status: "connected", paypal_enabled: true }], paypal: true },
    { mollie: [{ status: "connected", paypal_enabled: false }], paypal: false },
    { mollie: [{ status: "needs_reauth", paypal_enabled: true }], paypal: false },
  ])(
    "does not claim guests cannot pay online while PayPal is active: %o",
    async ({ mollie, paypal }) => {
      vi.stubEnv("MOLLIE_CLIENT_ID", "app_test_id");
      vi.stubEnv("MOLLIE_CLIENT_SECRET", "test_client_secret");
      vi.stubEnv("MOLLIE_TOKEN_KEY", "test_token_key");
      getUserMock.mockResolvedValueOnce({
        data: { user: { id: "user-1", email: "o@example.com", user_metadata: {} } },
      });
      rpcMock.mockImplementation(async (name: string) => ({
        data: name === "get_mollie_connection_status" ? mollie : true,
        error: null,
      }));
      fromMock.mockImplementation((table: string) => {
        if (table === "tenant_memberships") {
          return membershipQueryChain({
            data: { tenant_id: "t1", role: "owner", tenants: { name: "Da Mario", slug: "m" } },
          });
        }
        return membershipQueryChain({ data: table === "roles" ? [] : null });
      });

      const { default: AccountPage } = await import("./page");
      const { unmount } = render(await AccountPage());

      expect(Boolean(screen.queryByText(/noch nicht online bezahlen/))).toBe(!paypal);
      expect(Boolean(screen.queryByText(/mit PayPal bezahlen/))).toBe(paypal);
      unmount();
      vi.unstubAllEnvs();
      rpcMock.mockReset();
    },
  );

  it.each([
    { canConnect: true, account: null, shown: true },
    { canConnect: true, account: { charges_enabled: false }, shown: true },
    { canConnect: true, account: { charges_enabled: true }, shown: false },
    { canConnect: false, account: null, shown: false },
  ])(
    "shows the payment setup hint only to owners without active payments: %o",
    async ({ canConnect, account, shown }) => {
      getUserMock.mockResolvedValueOnce({
        data: { user: { id: "user-1", email: "o@example.com", user_metadata: {} } },
      });
      rpcMock.mockResolvedValueOnce({ data: canConnect, error: null });
      fromMock.mockImplementation((table: string) => {
        if (table === "tenant_memberships") {
          return membershipQueryChain({
            data: { tenant_id: "t1", role: "owner", tenants: { name: "Da Mario", slug: "m" } },
          });
        }
        return membershipQueryChain({ data: table === "roles" ? [] : account });
      });

      const { default: AccountPage } = await import("./page");
      render(await AccountPage());

      const link = screen.queryByRole("link", { name: "Zahlungen einrichten" });
      expect(Boolean(link)).toBe(shown);
    },
  );
});

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getUserMock = vi.fn();
const rpcMock = vi.fn();
const fromMock = vi.fn();
const redirectMock = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

vi.mock("next/navigation", () => ({
  redirect: (url: string) => redirectMock(url),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: getUserMock },
    from: fromMock,
    rpc: rpcMock,
  }),
}));

vi.mock("./onboarding-button", () => ({
  OnboardingButton: ({ label }: { label: string }) => <button>{label}</button>,
}));

vi.mock("./mollie-card", () => ({
  MollieCard: (props: {
    connected: boolean;
    needsReauth: boolean;
    paypalEnabled: boolean;
    canConnect: boolean;
    flashMessage: string | null;
  }) => (
    <div
      data-testid="mollie-card"
      data-connected={String(props.connected)}
      data-needs-reauth={String(props.needsReauth)}
      data-paypal={String(props.paypalEnabled)}
      data-can-connect={String(props.canConnect)}
    >
      {props.flashMessage}
    </div>
  ),
}));

interface AccountRow {
  stripe_account_id?: string | null;
  charge_model?: "destination" | "direct";
  last_event_at?: string | null;
  status: "pending" | "restricted" | "enabled";
  charges_enabled: boolean;
  payouts_enabled: boolean;
  requirements_summary: string | null;
  disconnected_at?: string | null;
}

function setup(options: {
  membership?: { tenant_id: string; role: string } | null;
  account?: AccountRow | null;
  denied?: string[];
  unexpectedError?: string;
  mollie?: Array<{ status: string; paypal_enabled: boolean }>;
}) {
  const membership =
    options.membership === undefined
      ? { tenant_id: "tenant-1", role: "owner" }
      : options.membership;
  fromMock.mockImplementation((table: string) => ({
    select: () => ({
      eq: (column: string, value: string) => ({
        limit: () => ({ maybeSingle: async () => ({ data: membership }) }),
        maybeSingle: async () => {
          // tenant scoping must come from the membership, never anything else
          expect(table).toBe("payment_accounts");
          expect([column, value]).toEqual(["tenant_id", "tenant-1"]);
          return {
            data: options.account && {
              stripe_account_id: "acct_1",
              charge_model: "direct",
              last_event_at: "2026-12-27T09:00:00Z",
              ...options.account,
            },
          };
        },
      }),
    }),
  }));
  rpcMock.mockImplementation(async (fn: string, args: { p_permission_key: string }) => {
    if (fn === "get_mollie_connection_status") {
      return { data: options.mollie ?? [], error: null };
    }
    if (options.unexpectedError === args.p_permission_key) {
      throw new Error("db down");
    }
    return options.denied?.includes(args.p_permission_key)
      ? { data: null, error: { message: "denied" } }
      : { data: null, error: null };
  });
}

async function render(mollieFlash?: string, stripe?: string): Promise<string> {
  const { default: PaymentsPage } = await import("./page");
  return renderToStaticMarkup(
    await PaymentsPage(
      mollieFlash || stripe
        ? { searchParams: Promise.resolve({ mollie: mollieFlash, stripe }) }
        : {},
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MOLLIE_CLIENT_ID", "app_test_id");
  vi.stubEnv("MOLLIE_CLIENT_SECRET", "test_client_secret");
  vi.stubEnv("MOLLIE_TOKEN_KEY", "test_token_key");
  getUserMock.mockResolvedValue({ data: { user: { id: "user-1" } } });
});

describe("PaymentsPage", () => {
  it("redirects to /login when unauthenticated", async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    setup({});
    await expect(render()).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("redirects to /account when the user has no membership", async () => {
    setup({ membership: null });
    await expect(render()).rejects.toThrow("NEXT_REDIRECT:/account");
  });

  it("shows only an access-denied message without payments.read", async () => {
    setup({ denied: ["payments.read"] });
    const html = await render();
    expect(html).toContain("nicht die erforderliche Berechtigung");
    expect(html).not.toContain("Online-Zahlungen mit Stripe");
  });

  it("rethrows non-permission errors from the payments.read gate", async () => {
    setup({ unexpectedError: "payments.read" });
    await expect(render()).rejects.toThrow("db down");
  });

  const open = {
    status: "restricted" as const,
    charges_enabled: false,
    payouts_enabled: false,
    requirements_summary: "disabled_reason=requirements.past_due, 2 currently_due",
  };

  it("offers activation with an honest explanation before setup", async () => {
    setup({ account: null });
    const html = await render();
    expect(html).toContain("Noch nicht eingerichtet");
    expect(html).toContain("<button>Online-Zahlungen aktivieren</button>");
    expect(html).toContain("IBAN");
    expect(html).toContain("berechnet Stripe direkt Ihrem Restaurant");
    expect(html).not.toContain("Onboarding");
  });

  it("shows missing details in plain words, never raw Stripe requirements", async () => {
    setup({ account: open });
    const html = await render();
    expect(html).toContain("Angaben fehlen");
    expect(html).toContain("<button>Weiter bei Stripe</button>");
    expect(html).not.toContain("currently_due");
    expect(html).not.toContain("Eingeschränkt");
  });

  it("shows that Stripe is checking when nothing is due", async () => {
    setup({
      account: {
        ...open,
        requirements_summary: "disabled_reason=requirements.pending_verification",
      },
    });
    const html = await render();
    expect(html).toContain("Wird von Stripe geprüft");
    expect(html).toContain('href="/account/payments/return"');
    expect(html).not.toContain("<button>");
  });

  it("links to the Stripe dashboard instead of a setup button when active", async () => {
    setup({ account: { ...open, status: "enabled", requirements_summary: null } });
    const html = await render();
    expect(html).toContain("Aktiv");
    expect(html).toContain('href="https://dashboard.stripe.com/"');
    expect(html).not.toContain("<button>");
  });

  it("words the return message from the stored state, not from the URL", async () => {
    setup({ account: open });
    expect(await render(undefined, "return")).toContain("Es fehlen noch Angaben");
    const unknown = await render(undefined, "<script>active</script>");
    expect(unknown).not.toContain("Es fehlen noch Angaben");
    expect(unknown).not.toContain("script");
  });

  it("offers to reconnect a disconnected account", async () => {
    setup({ account: { ...open, disconnected_at: "2026-12-27T10:00:00Z" } });
    const html = await render();
    expect(html).toContain("Verbindung getrennt");
    expect(html).toContain("<button>Stripe wieder verbinden</button>");
  });

  it("words refunds of earlier payments by the old account's charge model", async () => {
    const disconnected = { ...open, disconnected_at: "2026-12-27T10:00:00Z" };
    setup({ account: { ...disconnected, charge_model: "destination" } });
    const legacy = await render();
    expect(legacy).toContain("weiterhin hier in der jeweiligen Bestellung");
    expect(legacy).not.toContain("bisherigen Stripe-Dashboard");
    // The account created by the reconnect is a direct one.
    expect(legacy).toContain("berechnet Stripe direkt Ihrem Restaurant");

    setup({ account: disconnected });
    expect(await render()).toContain("bisherigen Stripe-Dashboard");
  });

  it("sends a rejected account to Stripe support instead of back to the form", async () => {
    setup({ account: { ...open, requirements_summary: "disabled_reason=rejected.fraud" } });
    const html = await render();
    expect(html).toContain("abgelehnt oder pausiert");
    expect(html).toContain('href="https://support.stripe.com/"');
    expect(html).not.toContain("Weiter bei Stripe");
    expect(html).toContain('href="/account/payments/return"');
    expect(html).not.toContain("<button>");
  });

  it.each([
    ["platform_paused", "Dieses Konto ist pausiert."],
    ["rejected.platform_terms_of_service", "Dieses Konto wurde abgelehnt."],
  ])("refers %s to the operator, not to Stripe support", async (reason, text) => {
    setup({ account: { ...open, requirements_summary: `disabled_reason=${reason}` } });
    const html = await render();
    expect(html).toContain(text);
    expect(html).toContain("an den Betreiber dieser Anwendung");
    expect(html).toContain('href="/account/payments/return"');
    expect(html).not.toContain("support.stripe.com");
    expect(html).not.toContain("<button>");
  });

  it("hides the button for a member without payments.connect (read-only)", async () => {
    setup({ denied: ["payments.connect"], account: null });
    const html = await render();
    expect(html).toContain("Nur der Inhaber");
    expect(html).not.toContain("<button>");
  });

  it("rethrows non-permission errors from the payments.connect gate", async () => {
    setup({ unexpectedError: "payments.connect" });
    await expect(render()).rejects.toThrow("db down");
  });

  describe("Mollie / PayPal card (issue #195)", () => {
    it("is hidden when Mollie is not configured and nothing is connected", async () => {
      vi.stubEnv("MOLLIE_CLIENT_ID", "");
      setup({ mollie: [] });
      expect(await render()).not.toContain('data-testid="mollie-card"');
    });

    it("passes 'not connected' to the card when there is no Mollie row", async () => {
      setup({ mollie: [] });
      const html = await render();
      expect(html).toContain('data-connected="false"');
      expect(html).toContain('data-can-connect="true"');
    });

    it("passes the connected status, PayPal flag and re-auth flag", async () => {
      setup({ mollie: [{ status: "connected", paypal_enabled: true }] });
      const html = await render();
      expect(html).toContain('data-connected="true"');
      expect(html).toContain('data-paypal="true"');
      expect(html).toContain('data-needs-reauth="false"');

      setup({ mollie: [{ status: "needs_reauth", paypal_enabled: false }] });
      expect(await render()).toContain('data-needs-reauth="true"');
    });

    it("passes canConnect=false for members without payments.connect", async () => {
      setup({ denied: ["payments.connect"] });
      expect(await render()).toContain('data-can-connect="false"');
    });

    it("maps only known flash codes to text and never reflects unknown input", async () => {
      setup({});
      expect(await render("connected_no_paypal")).toContain(
        "PayPal ist in Ihrem Mollie-Konto noch nicht aktiviert",
      );
      const unknown = await render("<script>alert(1)</script>");
      expect(unknown).not.toContain("script");
    });
  });
});

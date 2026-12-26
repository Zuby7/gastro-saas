import { beforeEach, describe, expect, it, vi } from "vitest";

const rpcMock = vi.fn();
const maybeSingleMock = vi.fn();
const eqMock = vi.fn();
const selectMock = vi.fn();
const fromMock = vi.fn();
const readCartTokenMock = vi.fn();
const writeCartTokenCookieMock = vi.fn();
const getClientIpMock = vi.fn();

vi.mock("@/lib/auth/client-ip", () => ({
  getClientIp: () => getClientIpMock(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({ from: fromMock, rpc: rpcMock }),
}));

vi.mock("./cookie", () => ({
  readCartToken: (...args: unknown[]) => readCartTokenMock(...args),
  writeCartTokenCookie: (...args: unknown[]) => writeCartTokenCookieMock(...args),
}));

import {
  addCartItem,
  getCartView,
  getOrCreateCartId,
  removeCartItem,
  resolveGuestCartContext,
  resolveTenantIdBySlug,
  updateCartItemQuantity,
} from "./service";
import { sha256Hex } from "@/lib/security/opaque-token";

const cartView = { id: "cart-1", items: [] };

beforeEach(() => {
  vi.clearAllMocks();
  eqMock.mockReturnValue({ eq: eqMock, maybeSingle: maybeSingleMock });
  // No resolvable IP skips the creation limit; its own tests below set one.
  getClientIpMock.mockResolvedValue("unknown");
  selectMock.mockReturnValue({ eq: eqMock });
  fromMock.mockReturnValue({ select: selectMock });
});

describe("resolveTenantIdBySlug", () => {
  it("looks the tenant up by slug and returns its id", async () => {
    maybeSingleMock.mockResolvedValue({ data: { id: "tenant-1" } });
    await expect(resolveTenantIdBySlug("demo")).resolves.toBe("tenant-1");
    expect(fromMock).toHaveBeenCalledWith("tenants");
    expect(eqMock).toHaveBeenCalledWith("slug", "demo");
  });

  it("returns null for an unknown slug", async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    await expect(resolveTenantIdBySlug("nope")).resolves.toBeNull();
  });
});

describe("resolveGuestCartContext", () => {
  it("throws for an unknown restaurant slug before touching the cookie or cart", async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    await expect(resolveGuestCartContext("nope")).rejects.toThrow("Restaurant nicht gefunden.");
    expect(readCartTokenMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("reuses an existing cookie token and passes only its hash to the RPC", async () => {
    maybeSingleMock.mockResolvedValue({ data: { id: "tenant-1" } });
    readCartTokenMock.mockResolvedValue("raw-token");
    rpcMock.mockResolvedValue({ data: "cart-1", error: null });

    await expect(resolveGuestCartContext("demo")).resolves.toEqual({
      tenantId: "tenant-1",
      cartId: "cart-1",
    });

    expect(writeCartTokenCookieMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith("get_or_create_cart", {
      p_tenant_id: "tenant-1",
      p_cart_token_hash: sha256Hex("raw-token"),
    });
  });

  it("mints and writes a fresh token when no cookie exists", async () => {
    maybeSingleMock.mockResolvedValue({ data: { id: "tenant-1" } });
    readCartTokenMock.mockResolvedValue(null);
    rpcMock.mockResolvedValue({ data: "cart-2", error: null });

    const result = await resolveGuestCartContext("demo");

    expect(result.cartId).toBe("cart-2");
    expect(writeCartTokenCookieMock).toHaveBeenCalledTimes(1);
    const [slug, token] = writeCartTokenCookieMock.mock.calls[0]!;
    expect(slug).toBe("demo");
    expect(typeof token).toBe("string");
    expect(rpcMock).toHaveBeenCalledWith(
      "get_or_create_cart",
      expect.objectContaining({ p_cart_token_hash: sha256Hex(token as string) }),
    );
  });
});

describe("getOrCreateCartId", () => {
  it("returns the cart id", async () => {
    rpcMock.mockResolvedValue({ data: "cart-1", error: null });
    await expect(getOrCreateCartId("tenant-1", "hash")).resolves.toBe("cart-1");
  });

  it.each([
    ["an rpc error", { data: null, error: { message: "boom" } }],
    ["no data", { data: null, error: null }],
  ])("throws a generic German error on %s", async (_label, response) => {
    rpcMock.mockResolvedValue(response);
    await expect(getOrCreateCartId("tenant-1", "hash")).rejects.toThrow(
      "Der Warenkorb konnte nicht geladen werden.",
    );
  });
});

describe("getCartView", () => {
  it("passes both cart and tenant ids to the RPC and returns the view", async () => {
    rpcMock.mockResolvedValue({ data: cartView, error: null });
    await expect(getCartView("cart-1", "tenant-1")).resolves.toEqual(cartView);
    expect(rpcMock).toHaveBeenCalledWith("get_cart_view", {
      p_cart_id: "cart-1",
      p_tenant_id: "tenant-1",
    });
  });

  it("throws without leaking the raw RPC error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "secret db detail" } });
    await expect(getCartView("cart-1", "tenant-1")).rejects.toThrow(
      "Der Warenkorb konnte nicht geladen werden.",
    );
  });
});

describe("addCartItem", () => {
  const input = {
    cartId: "cart-1",
    tenantId: "tenant-1",
    dishId: "dish-1",
    dishVariantId: null,
    quantity: 2,
    optionIds: ["opt-1"],
  };

  it("maps the input onto the RPC parameters and returns the view", async () => {
    rpcMock.mockResolvedValue({ data: cartView, error: null });
    await expect(addCartItem(input)).resolves.toEqual(cartView);
    expect(rpcMock).toHaveBeenCalledWith("add_cart_item", {
      p_cart_id: "cart-1",
      p_tenant_id: "tenant-1",
      p_dish_id: "dish-1",
      p_dish_variant_id: null,
      p_quantity: 2,
      p_option_ids: ["opt-1"],
    });
  });

  it("maps a 'no longer available' error to a dedicated message (case-insensitive)", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "Dish is No Longer Available" } });
    await expect(addCartItem(input)).rejects.toThrow(
      "Dieses Gericht ist leider nicht mehr verfügbar.",
    );
  });

  it("maps any other error to the generic message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "constraint violation x" } });
    await expect(addCartItem(input)).rejects.toThrow(
      "Der Artikel konnte nicht zum Warenkorb hinzugefügt werden.",
    );
  });
});

describe("updateCartItemQuantity", () => {
  it("passes cart, tenant, item and quantity to the RPC", async () => {
    rpcMock.mockResolvedValue({ data: cartView, error: null });
    await expect(updateCartItemQuantity("cart-1", "tenant-1", "item-1", 3)).resolves.toEqual(
      cartView,
    );
    expect(rpcMock).toHaveBeenCalledWith("update_cart_item_quantity", {
      p_cart_id: "cart-1",
      p_tenant_id: "tenant-1",
      p_cart_item_id: "item-1",
      p_quantity: 3,
    });
  });

  it("throws on error or empty result", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "x" } });
    await expect(updateCartItemQuantity("c", "t", "i", 1)).rejects.toThrow(
      "Die Menge konnte nicht aktualisiert werden.",
    );
    rpcMock.mockResolvedValue({ data: null, error: null });
    await expect(updateCartItemQuantity("c", "t", "i", 1)).rejects.toThrow(
      "Die Menge konnte nicht aktualisiert werden.",
    );
  });
});

describe("removeCartItem", () => {
  it("passes cart, tenant and item to the RPC", async () => {
    rpcMock.mockResolvedValue({ data: cartView, error: null });
    await expect(removeCartItem("cart-1", "tenant-1", "item-1")).resolves.toEqual(cartView);
    expect(rpcMock).toHaveBeenCalledWith("remove_cart_item", {
      p_cart_id: "cart-1",
      p_tenant_id: "tenant-1",
      p_cart_item_id: "item-1",
    });
  });

  it("throws on error or empty result", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "x" } });
    await expect(removeCartItem("c", "t", "i")).rejects.toThrow(
      "Der Artikel konnte nicht entfernt werden.",
    );
    rpcMock.mockResolvedValue({ data: null, error: null });
    await expect(removeCartItem("c", "t", "i")).rejects.toThrow(
      "Der Artikel konnte nicht entfernt werden.",
    );
  });
});

describe("resolveGuestCartContext -- new cart rate limit (issue #210)", () => {
  /** Stubs both RPCs; `attempts` is the in-window count the limiter reports. */
  function stubRpcs(attempts: number, limiterError: { message: string } | null = null) {
    rpcMock.mockImplementation((fn: string) => {
      if (fn === "reserve_auth_rate_limit_attempt") {
        return {
          single: async () =>
            limiterError
              ? { data: null, error: limiterError }
              : {
                  data: { attempt_id: "a-1", ip_count: attempts, ip_email_count: attempts },
                  error: null,
                },
        };
      }
      return Promise.resolve({ data: "cart-1", error: null });
    });
  }

  const rpcNames = () => rpcMock.mock.calls.map((call) => call[0] as string);

  /** First lookup resolves the tenant, the second one the existing cart. */
  function stubLookups(cart: { id: string } | null, error: { message: string } | null = null) {
    maybeSingleMock
      .mockResolvedValueOnce({ data: { id: "tenant-1" } })
      .mockResolvedValueOnce({ data: cart, error });
  }

  beforeEach(() => {
    maybeSingleMock.mockReset();
    maybeSingleMock.mockResolvedValue({ data: { id: "tenant-1" } });
    readCartTokenMock.mockResolvedValue(null);
    getClientIpMock.mockResolvedValue("203.0.113.7");
  });

  it("allows the 60th new cart of the hour, keyed by client IP", async () => {
    stubRpcs(60);

    await expect(resolveGuestCartContext("demo")).resolves.toMatchObject({ cartId: "cart-1" });

    expect(rpcMock).toHaveBeenCalledWith("reserve_auth_rate_limit_attempt", {
      p_scope: "cart",
      p_ip: "203.0.113.7",
      p_email: "new-cart",
      p_window_seconds: 3600,
    });
  });

  it("refuses the 61st new cart without creating it or setting a cookie", async () => {
    stubRpcs(61);

    await expect(resolveGuestCartContext("demo")).rejects.toThrow("Zu viele neue Warenkörbe");

    expect(rpcNames()).not.toContain("get_or_create_cart");
    expect(writeCartTokenCookieMock).not.toHaveBeenCalled();
  });

  it("never limits an existing cart", async () => {
    stubRpcs(1000);
    readCartTokenMock.mockResolvedValue("raw-token");
    stubLookups({ id: "cart-1" });

    await expect(resolveGuestCartContext("demo")).resolves.toMatchObject({ cartId: "cart-1" });

    expect(rpcNames()).toEqual(["get_or_create_cart"]);
  });

  it("limits a cookie token that has no cart yet (forged or expired cookie)", async () => {
    stubRpcs(61);
    readCartTokenMock.mockResolvedValue("made-up-token");
    stubLookups(null);

    await expect(resolveGuestCartContext("demo")).rejects.toThrow("Zu viele neue Warenkörbe");
  });

  it("does not limit when the existing cart lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubRpcs(1000);
    readCartTokenMock.mockResolvedValue("raw-token");
    stubLookups(null, { message: "timeout" });

    await expect(resolveGuestCartContext("demo")).resolves.toMatchObject({ cartId: "cart-1" });
  });

  it("does not limit visitors whose IP cannot be resolved", async () => {
    stubRpcs(1000);
    getClientIpMock.mockResolvedValue("unknown");

    await expect(resolveGuestCartContext("demo")).resolves.toMatchObject({ cartId: "cart-1" });

    expect(rpcNames()).toEqual(["get_or_create_cart"]);
  });

  it("fails open and logs while the database still rejects the 'cart' scope", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    stubRpcs(0, {
      message:
        'new row for relation "auth_rate_limit_attempts" violates check constraint "auth_rate_limit_attempts_scope_check"',
    });

    await expect(resolveGuestCartContext("demo")).resolves.toMatchObject({ cartId: "cart-1" });

    expect(consoleError).toHaveBeenCalledWith(
      "[auth-rate-limit] reserve attempt failed",
      expect.anything(),
    );
  });
});

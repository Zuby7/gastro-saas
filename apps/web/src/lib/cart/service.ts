import { getClientIp } from "@/lib/auth/client-ip";
import { reserveAndCheckRateLimit } from "@/lib/auth/rate-limit";
import { createSupabaseRateLimitStore } from "@/lib/auth/supabase-rate-limit-store";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { readCartToken, writeCartTokenCookie } from "./cookie";
import { createOpaqueToken, sha256Hex } from "@/lib/security/opaque-token";
import type { CartView } from "./types";

/**
 * Resolves a public route's tenant slug into a `tenant_id`, server-side,
 * before any cart read/write -- per
 * `docs/security/tenant-isolation.md` Layer 0, tenant context for a guest
 * path always comes from the route slug, never a client-supplied id. Uses
 * the service-role client (bypasses RLS) since there is no guest session to
 * scope a normal `authenticated` read to; the query itself is narrow
 * (single row, by unique slug), matching the "dedicated narrow query
 * function" discipline already used by `getPublicMenu`.
 */
export async function resolveTenantIdBySlug(tenantSlug: string): Promise<string | null> {
  const supabase = createSupabaseAdminClient();
  const { data } = await supabase
    .from("tenants")
    .select("id")
    .eq("slug", tenantSlug)
    .maybeSingle<{ id: string }>();

  return data?.id ?? null;
}

// Issue #210: generous, because all guests on a restaurant's Wi-Fi share one IP.
const NEW_CARTS_MAX_PER_IP = 60;
const NEW_CARTS_WINDOW_SECONDS = 60 * 60;

/**
 * Whether a cart row already exists for this token. Asked in the database
 * rather than inferred from the cookie, which a client can set to any value.
 * A failed lookup counts as "exists": an existing cart must never be limited.
 */
async function cartExists(tenantId: string, cartTokenHash: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("carts")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("cart_token_hash", cartTokenHash)
    .maybeSingle<{ id: string }>();

  if (error) {
    console.error("[cart] existing cart lookup failed", error);
    return true;
  }

  return data !== null;
}

/**
 * Per-IP limit on creating new guest carts. Every creation counts
 * (`markSucceeded()` is never called). The store fails open, so carts keep
 * working while the 'cart' scope migration is not applied yet.
 */
async function assertNewCartAllowed(): Promise<void> {
  const ip = await getClientIp();
  // Without a resolvable IP every visitor would share a single bucket.
  if (ip === "unknown") {
    return;
  }

  const store = createSupabaseRateLimitStore(createSupabaseAdminClient());
  const { limited } = await reserveAndCheckRateLimit(store, {
    scope: "cart",
    ip,
    // The table requires a non-empty value; this scope is keyed by IP only.
    email: "new-cart",
    maxAttempts: NEW_CARTS_MAX_PER_IP,
    maxIpAttempts: NEW_CARTS_MAX_PER_IP,
    windowSeconds: NEW_CARTS_WINDOW_SECONDS,
  });

  if (limited) {
    throw new Error("Zu viele neue Warenkörbe. Bitte versuchen Sie es später erneut.");
  }
}

interface GuestCartContext {
  tenantId: string;
  cartId: string;
}

/**
 * Resolves (or creates) the calling guest's cart for `tenantSlug`,
 * server-side: reads the httpOnly cart cookie if present, otherwise mints a
 * fresh opaque token and writes it back. `tenant_id` always comes from this
 * slug lookup, never from a client-supplied value -- see
 * `docs/security/tenant-isolation.md` Layer 0. Shared by every guest cart
 * action (`apps/web/src/app/r/[slug]/cart/actions.ts`) and the checkout
 * action (`apps/web/src/app/r/[slug]/checkout/actions.ts`, ticket #21) so
 * both go through the exact same guest-identity resolution -- and, when no
 * cart exists yet, the same per-IP creation limit (issue #210).
 */
export async function resolveGuestCartContext(tenantSlug: string): Promise<GuestCartContext> {
  const tenantId = await resolveTenantIdBySlug(tenantSlug);
  if (!tenantId) {
    throw new Error("Restaurant nicht gefunden.");
  }

  const existingToken = await readCartToken(tenantSlug);
  const token = existingToken ?? createOpaqueToken();
  const tokenHash = sha256Hex(token);

  if (!existingToken || !(await cartExists(tenantId, tokenHash))) {
    await assertNewCartAllowed();
  }
  if (!existingToken) {
    await writeCartTokenCookie(tenantSlug, token);
  }

  const cartId = await getOrCreateCartId(tenantId, tokenHash);
  return { tenantId, cartId };
}

export async function getOrCreateCartId(tenantId: string, cartTokenHash: string): Promise<string> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.rpc("get_or_create_cart", {
    p_tenant_id: tenantId,
    p_cart_token_hash: cartTokenHash,
  });

  if (error || !data) {
    throw new Error("Der Warenkorb konnte nicht geladen werden.");
  }

  return data as string;
}

export async function getCartView(cartId: string, tenantId: string): Promise<CartView> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.rpc("get_cart_view", {
    p_cart_id: cartId,
    p_tenant_id: tenantId,
  });

  if (error || !data) {
    throw new Error("Der Warenkorb konnte nicht geladen werden.");
  }

  return data as CartView;
}

interface AddCartItemInput {
  cartId: string;
  tenantId: string;
  dishId: string;
  dishVariantId: string | null;
  quantity: number;
  optionIds: string[];
}

export async function addCartItem(input: AddCartItemInput): Promise<CartView> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.rpc("add_cart_item", {
    p_cart_id: input.cartId,
    p_tenant_id: input.tenantId,
    p_dish_id: input.dishId,
    p_dish_variant_id: input.dishVariantId,
    p_quantity: input.quantity,
    p_option_ids: input.optionIds,
  });

  if (error) {
    throw new Error(
      error.message.toLowerCase().includes("no longer available")
        ? "Dieses Gericht ist leider nicht mehr verfügbar."
        : "Der Artikel konnte nicht zum Warenkorb hinzugefügt werden.",
    );
  }

  return data as CartView;
}

export async function updateCartItemQuantity(
  cartId: string,
  tenantId: string,
  cartItemId: string,
  quantity: number,
): Promise<CartView> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.rpc("update_cart_item_quantity", {
    p_cart_id: cartId,
    p_tenant_id: tenantId,
    p_cart_item_id: cartItemId,
    p_quantity: quantity,
  });

  if (error || !data) {
    throw new Error("Die Menge konnte nicht aktualisiert werden.");
  }

  return data as CartView;
}

export async function removeCartItem(
  cartId: string,
  tenantId: string,
  cartItemId: string,
): Promise<CartView> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.rpc("remove_cart_item", {
    p_cart_id: cartId,
    p_tenant_id: tenantId,
    p_cart_item_id: cartItemId,
  });

  if (error || !data) {
    throw new Error("Der Artikel konnte nicht entfernt werden.");
  }

  return data as CartView;
}

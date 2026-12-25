import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loadCartViewForDisplayMock = vi.fn();

vi.mock("@/lib/cart/display", () => ({
  loadCartViewForDisplay: (...args: unknown[]) => loadCartViewForDisplayMock(...args),
}));

vi.mock("@/lib/public-menu/fetch", () => ({
  getPublicTenantName: async () => "Trattoria Roma",
}));

vi.mock("./cart-line", () => ({
  CartLine: () => <li>Zeile</li>,
}));

vi.mock("../open-order-notice", () => ({
  OpenOrderNotice: ({ slug }: { slug: string }) => <p>open-order-notice {slug}</p>,
}));

async function renderCart(cart: unknown) {
  loadCartViewForDisplayMock.mockResolvedValue(cart);
  const { default: CartPage } = await import("./page");
  render(await CartPage({ params: Promise.resolve({ slug: "demo" }) }));
}

describe("CartPage open order notice", () => {
  it("offers the way back to the last order when the cart is empty", async () => {
    await renderCart(null);

    expect(screen.getByText("open-order-notice demo")).toBeInTheDocument();
    expect(screen.getByText("Ihr Warenkorb ist leer.")).toBeInTheDocument();
  });

  it("does not mount the notice (and so does no order lookup) for a filled cart", async () => {
    await renderCart({
      currency: "EUR",
      totalCents: 200,
      hasUnavailableItems: false,
      checkoutReady: true,
      items: [{ cartItemId: "item-1" }],
    });

    expect(screen.queryByText(/open-order-notice/)).not.toBeInTheDocument();
  });
});

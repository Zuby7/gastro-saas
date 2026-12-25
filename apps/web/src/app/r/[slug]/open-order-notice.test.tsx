import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashOrderAccessToken } from "@/lib/orders/token";
import { OpenOrderNotice } from "./open-order-notice";

const readCookieMock = vi.fn();
const getOrderMock = vi.fn();

vi.mock("@/lib/orders/cookie", () => ({
  readOrderAccessTokenCookie: (...args: unknown[]) => readCookieMock(...args),
}));

vi.mock("@/lib/orders/service", () => ({
  getOrderStatusByToken: (...args: unknown[]) => getOrderMock(...args),
}));

const token = "A".repeat(43);

async function renderNotice() {
  return render(<>{await OpenOrderNotice({ slug: "demo" })}</>);
}

beforeEach(() => {
  readCookieMock.mockReset().mockResolvedValue(token);
  getOrderMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OpenOrderNotice", () => {
  it("points an unpaid order to the order page with the retry button", async () => {
    getOrderMock.mockResolvedValue({ tenantSlug: "demo", status: "awaiting_payment" });
    await renderNotice();

    expect(readCookieMock).toHaveBeenCalledWith("demo");
    expect(getOrderMock).toHaveBeenCalledWith(hashOrderAccessToken(token));
    expect(
      screen.getByRole("heading", { name: "Ihre Bestellung ist noch nicht bezahlt" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zur offenen Bestellung" })).toHaveAttribute(
      "href",
      `/r/demo/orders/${token}?checkout=cancelled`,
    );
  });

  it.each(["received", "accepted", "preparing", "ready", "completed"])(
    "links neutrally to a paid order in status %s",
    async (status) => {
      getOrderMock.mockResolvedValue({ tenantSlug: "demo", status });
      await renderNotice();

      expect(
        screen.getByRole("link", { name: "Status Ihrer letzten Bestellung ansehen" }),
      ).toHaveAttribute("href", `/r/demo/orders/${token}`);
      expect(screen.queryByText(/nicht bezahlt/)).not.toBeInTheDocument();
    },
  );

  it.each([
    ["a cancelled order", { tenantSlug: "demo", status: "cancelled" }],
    ["another tenant's order", { tenantSlug: "other", status: "awaiting_payment" }],
    ["an unknown token", null],
  ])("renders nothing for %s", async (_name, order) => {
    getOrderMock.mockResolvedValue(order);
    const { container } = await renderNotice();

    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ["missing", null],
    ["too short", "abc"],
    ["too long", "A".repeat(44)],
    ["path traversal", `../${"A".repeat(40)}`],
  ])("does no lookup when the cookie is %s", async (_name, value) => {
    readCookieMock.mockResolvedValue(value);
    const { container } = await renderNotice();

    expect(container).toBeEmptyDOMElement();
    expect(getOrderMock).not.toHaveBeenCalled();
  });

  it("renders nothing and logs without the token when the lookup throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    getOrderMock.mockRejectedValue(new Error("network down"));
    const { container } = await renderNotice();

    expect(container).toBeEmptyDOMElement();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat().map(String).join(" ")).not.toContain(token);
  });
});

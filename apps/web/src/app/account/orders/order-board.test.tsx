import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const transitionOrderStatusAction = vi.hoisted(() => vi.fn());
const pollTenantOrders = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ transitionOrderStatusAction, pollTenantOrders }));

import { OrderBoard } from "./order-board";
import type { TenantOrderRow } from "@/lib/orders/dashboard-service";

const ORDER: TenantOrderRow = {
  id: "11111111-1111-4111-8111-111111111111",
  status: "received",
  fulfillmentType: "pickup",
  customerName: "Erika Muster",
  tableIdentifier: null,
  totalCents: 1850,
  currency: "EUR",
  createdAt: "2026-11-01T10:00:00.000Z",
  paymentStatus: "paid",
};

describe("OrderBoard", () => {
  beforeEach(() => {
    transitionOrderStatusAction.mockReset();
    pollTenantOrders.mockReset();
    pollTenantOrders.mockResolvedValue(null);
  });

  it("links every order card to its detail and refund page, also without orders.manage", () => {
    render(<OrderBoard initialOrders={[ORDER]} initialHasMore={false} canManageOrders={false} />);

    const link = screen.getByRole("link", { name: /Details und Erstattung/ });
    expect(link).toHaveAttribute("href", `/account/orders/${ORDER.id}`);
    expect(link).toHaveTextContent("Details und Erstattung");
  });

  it("does not offer payment links or totals to kitchen staff without payments.read", () => {
    render(
      <OrderBoard
        initialOrders={[{ ...ORDER, totalCents: null }]}
        initialHasMore={false}
        canManageOrders
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/€/)).toBeNull();
    expect(screen.getByText("Bezahlt")).toBeVisible();
    expect(screen.getByRole("button", { name: /Annehmen/ })).toBeVisible();
  });

  it("separates history and resets the status filter when switching views", () => {
    render(
      <OrderBoard
        initialOrders={[
          ORDER,
          { ...ORDER, id: "cancel", customerName: "Leo", status: "cancelled" },
        ]}
        timeZone="Europe/Berlin"
        initialHasMore={false}
        canManageOrders
      />,
    );
    expect(screen.getByText("11:00")).toBeVisible();
    expect(screen.getByText(/18,50/)).toBeVisible();
    expect(screen.queryByText("Leo")).toBeNull();
    fireEvent.change(screen.getByLabelText("Bestellstatus"), { target: { value: "preparing" } });
    expect(screen.queryByText("Erika Muster")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Verlauf/ }));
    expect(screen.getByText("Leo")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Bestellung von Leo/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Offen/ }));
    expect(screen.getByText("Erika Muster")).toBeVisible();
  });

  it("shows the server's German error text and disables only the pending order's buttons", async () => {
    let resolveAction: (value: { error: string }) => void = () => {};
    transitionOrderStatusAction.mockReturnValue(
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
    );
    render(<OrderBoard initialOrders={[ORDER]} initialHasMore={false} canManageOrders />);

    const button = screen.getAllByRole("button", { name: /Bestellung von Erika Muster/ })[0]!;
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());

    resolveAction({ error: "Der Bestellstatus konnte nicht geändert werden." });
    expect(await screen.findByRole("alert")).toHaveTextContent("nicht geändert");
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("keeps long table labels and names intact, even with an invalid profile timezone", () => {
    const customerName = "Müller-Schmidt".repeat(5);
    const tableIdentifier = "Wintergarten rechts hinten";
    render(
      <OrderBoard
        initialOrders={[{ ...ORDER, customerName, tableIdentifier, fulfillmentType: "table" }]}
        timeZone="invalid"
        initialHasMore={false}
        canManageOrders
      />,
    );
    expect(screen.getByText(customerName)).toBeVisible();
    expect(screen.getByText("Tisch " + tableIdentifier)).toBeVisible();
    expect(screen.getByText("11:00")).toBeVisible();
  });

  it("falls back to a German message when the action throws", async () => {
    transitionOrderStatusAction.mockRejectedValue(new Error("fetch failed: ECONNRESET"));
    render(<OrderBoard initialOrders={[ORDER]} initialHasMore={false} canManageOrders />);

    fireEvent.click(screen.getAllByRole("button", { name: /Bestellung von Erika Muster/ })[0]!);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Bitte versuchen Sie es erneut");
    expect(alert).not.toHaveTextContent("ECONNRESET");
  });
});

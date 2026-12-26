"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { formatPrice } from "@/lib/public-menu/format";
import {
  ArrowRight,
  Check,
  ChefHat,
  CircleCheck,
  History,
  Inbox,
  ShoppingBag,
  Utensils,
  X,
  RotateCcw,
  ClipboardCheck,
} from "lucide-react";
import {
  isTerminalOrderStatus,
  ORDER_STATUS_TRANSITIONS,
  type OrderStatus,
} from "@gastro-saas/domain";
import {
  ORDER_DASHBOARD_STATUSES,
  groupOrdersByStatus,
  type TenantOrderRow,
} from "@/lib/orders/dashboard-service";
import {
  orderStatusActionLabel,
  paymentStatusLabel,
  staffOrderStatusColumnLabel,
} from "@/lib/orders/status-labels";
import "./order-lanes.css";

const icons = {
  received: Inbox,
  accepted: ClipboardCheck,
  preparing: ChefHat,
  ready: Utensils,
  completed: CircleCheck,
  cancelled: X,
  awaiting_payment: History,
};

function formatters(zone: string) {
  const forZone = (timeZone: string) => ({
    date: new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeZone }),
    clock: new Intl.DateTimeFormat("de-DE", { timeStyle: "short", timeZone }),
  });
  try {
    return forZone(zone);
  } catch {
    return forZone("Europe/Berlin");
  }
}

interface Props {
  orders: TenantOrderRow[];
  timeZone?: string;
  pendingId?: string | null;
  onTransition?: (id: string, status: OrderStatus) => void;
  onResetDemo?: () => void;
}

// Shared presentation only. The public demo never imports polling or staff actions.
export function OrderLanes({
  orders,
  timeZone = "Europe/Berlin",
  pendingId,
  onTransition,
  onResetDemo,
}: Props) {
  const [history, setHistory] = useState(false);
  const [filter, setFilter] = useState("");
  const grouped = groupOrdersByStatus(orders);
  const openCount = orders.filter((order) => !isTerminalOrderStatus(order.status)).length;
  const statuses = ORDER_DASHBOARD_STATUSES.filter(
    (status) => isTerminalOrderStatus(status) === history,
  );
  const { date, clock } = useMemo(() => formatters(timeZone), [timeZone]);
  function switchView(showHistory: boolean) {
    setFilter("");
    setHistory(showHistory);
  }
  return (
    <div className="kitchen">
      <div className="kitchen-toolbar">
        <div role="group" aria-label="Bestellansicht">
          <button type="button" aria-pressed={!history} onClick={() => switchView(false)}>
            Offen <span>{openCount}</span>
          </button>
          <button type="button" aria-pressed={history} onClick={() => switchView(true)}>
            Verlauf <span>{orders.length - openCount}</span>
          </button>
        </div>
        {onResetDemo ? (
          <button
            type="button"
            className="kitchen-reset"
            title="Demo zurücksetzen"
            aria-label="Demo zurücksetzen"
            onClick={() => {
              switchView(false);
              onResetDemo();
            }}
          >
            <RotateCcw size={17} aria-hidden="true" />
            <span>Zurücksetzen</span>
          </button>
        ) : (
          <select
            aria-label="Bestellstatus"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="">Alle Status</option>
            {statuses.map((status) => (
              <option key={status} value={status}>
                {staffOrderStatusColumnLabel(status)} ({grouped[status].length})
              </option>
            ))}
          </select>
        )}
      </div>
      <div
        className="kitchen-grid"
        data-layout={filter ? "single" : history ? "history" : "active"}
      >
        {statuses
          .filter((status) => !filter || status === filter)
          .map((status) => {
            const Icon = icons[status];
            const rows = grouped[status];
            const next = ORDER_STATUS_TRANSITIONS[status].find((target) => target !== "cancelled");
            const title = "lane-" + status;
            return (
              <section key={status} aria-labelledby={title} data-stage={status}>
                <h3 id={title}>
                  <Icon size={20} aria-hidden="true" />
                  {staffOrderStatusColumnLabel(status)} <span>{rows.length}</span>
                </h3>
                {!rows.length ? (
                  <div className="kitchen-empty">Keine Bestellungen</div>
                ) : (
                  <ul>
                    {rows.map((order) => {
                      const when = new Date(order.createdAt);
                      const pickup = order.fulfillmentType === "pickup";
                      const Mode = pickup ? ShoppingBag : Utensils;
                      return (
                        <li key={order.id}>
                          <div className="kitchen-place">
                            <strong>
                              <Mode size={17} aria-hidden="true" />
                              {pickup
                                ? "Abholung"
                                : order.fulfillmentType === "delivery"
                                  ? "Lieferung"
                                  : order.tableIdentifier
                                    ? "Tisch " + order.tableIdentifier
                                    : "Am Tisch"}
                            </strong>
                            <time dateTime={order.createdAt}>{clock.format(when)}</time>
                          </div>
                          <div className="kitchen-name">
                            <span>{order.customerName}</span>
                            <span>{date.format(when)}</span>
                          </div>
                          <div className="kitchen-payment">
                            <span data-paid={order.paymentStatus === "paid"}>
                              {order.paymentStatus === "paid" && (
                                <Check size={15} aria-hidden="true" />
                              )}
                              {paymentStatusLabel(order.paymentStatus)}
                            </span>
                            {order.totalCents !== null && (
                              <b>{formatPrice(order.totalCents, order.currency)}</b>
                            )}
                          </div>
                          {next && onTransition && (
                            <button
                              type="button"
                              disabled={pendingId === order.id}
                              onClick={() => onTransition(order.id, next)}
                              aria-label={`Bestellung von ${order.customerName}: ${orderStatusActionLabel(next)}`}
                            >
                              {orderStatusActionLabel(next)}
                              <ArrowRight size={16} aria-hidden="true" />
                            </button>
                          )}
                          {!onResetDemo && order.totalCents !== null && (
                            <Link
                              href={`/account/orders/${order.id}`}
                              aria-label={`Details und Erstattung zur Bestellung von ${order.customerName}`}
                            >
                              Details und Erstattung
                            </Link>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
      </div>
    </div>
  );
}

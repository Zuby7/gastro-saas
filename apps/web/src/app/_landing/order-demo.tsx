"use client";

import { useState } from "react";
import type { TenantOrderRow } from "@/lib/orders/dashboard-service";
import { staffOrderStatusColumnLabel } from "@/lib/orders/status-labels";
import { OrderLanes } from "../_orders/order-lanes";

function example(
  customerName: string,
  tableIdentifier: string | null,
  status: TenantOrderRow["status"],
  minute: number,
  totalCents: number,
): TenantOrderRow {
  return {
    id: customerName,
    customerName,
    tableIdentifier,
    status,
    totalCents,
    fulfillmentType: tableIdentifier ? "table" : "pickup",
    paymentStatus: "paid",
    currency: "EUR",
    createdAt: `2026-06-20T17:${minute}:00Z`,
  };
}

const examples = [
  example("Mia Hoffmann", "12", "received", 42, 2850),
  example("Jonas Kern", null, "accepted", 39, 1600),
  example("Lukas Meier", "5", "preparing", 32, 4200),
  example("Sophie Wolf", null, "ready", 25, 1800),
  example("Paul Berger", "3", "completed", 10, 2750),
];

export function OrderDemo() {
  const [orders, setOrders] = useState(examples);
  const [message, setMessage] = useState("");
  return (
    <>
      <OrderLanes
        orders={orders}
        onResetDemo={() => {
          setOrders(examples);
          setMessage("Demo zurückgesetzt.");
        }}
        onTransition={(id, status) => {
          setOrders((current) =>
            current.map((order) => (order.id === id ? { ...order, status } : order)),
          );
          setMessage(`${id}: ${staffOrderStatusColumnLabel(status)}`);
        }}
      />
      <div role="status" className="sr-only">
        {message}
      </div>
    </>
  );
}

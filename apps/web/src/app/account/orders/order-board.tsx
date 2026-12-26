"use client";

import { OrderLanes } from "../../_orders/order-lanes";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { type OrderStatus } from "@gastro-saas/domain";
import {
  DEFAULT_ORDER_DASHBOARD_PAGE_SIZE,
  type TenantOrderRow,
} from "@/lib/orders/dashboard-service";
import { describeOrderChanges } from "@/lib/orders/dashboard-diff";
import { staffOrderStatusColumnLabel } from "@/lib/orders/status-labels";
import { pollTenantOrders, transitionOrderStatusAction } from "./actions";

const POLL_INTERVAL_MS = 10_000;

interface OrderBoardProps {
  initialOrders: TenantOrderRow[];
  initialHasMore: boolean;
  timeZone?: string;
  /**
   * Whether the current member holds `orders.manage` (resolved server-side
   * in `page.tsx`). Purely a UX affordance -- hides the status-change
   * buttons for a member who can't use them -- never the actual
   * authorization boundary: `transitionOrderStatusAction` re-checks
   * `orders.manage` server-side on every call regardless of this prop.
   */
  canManageOrders: boolean;
}

/**
 * Client-side board + polling for the staff order dashboard (ticket #27).
 * Groups the loaded rows into active and historical lanes and polls
 * `pollTenantOrders` (a server action that re-derives tenant/permission from
 * the caller's own session on every call, see `./actions.ts`) every
 * {@link POLL_INTERVAL_MS} for live updates -- no websockets/realtime, matching
 * this repo's `order-status-live.tsx` precedent for the guest-facing page.
 *
 * Accessibility (ticket's "Statuswechsel für Screenreader ansagbar"
 * acceptance criterion): an `aria-live="polite"` region below the board
 * announces new orders and status changes detected between polls
 * (`describeOrderChanges`, a pure/unit-tested diff -- see
 * `lib/orders/dashboard-diff.ts`). The region's text is only updated when
 * something actually changed, so a screen reader announces each change once
 * instead of repeating the same text on every poll tick.
 */
export function OrderBoard({
  initialOrders,
  initialHasMore,
  canManageOrders,
  timeZone,
}: OrderBoardProps) {
  const [orders, setOrders] = useState<TenantOrderRow[]>(initialOrders);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [limit, setLimit] = useState(
    Math.max(initialOrders.length, DEFAULT_ORDER_DASHBOARD_PAGE_SIZE),
  );
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const [transitionError, setTransitionError] = useState<string | null>(null);
  const [pendingOrderId, setPendingOrderId] = useState<string | null>(null);
  const [isTransitionPending, startTransition] = useTransition();
  const ordersRef = useRef(orders);
  const limitRef = useRef(limit);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  useEffect(() => {
    limitRef.current = limit;
  }, [limit]);

  const refresh = useCallback(async (nextLimit?: number) => {
    const result = await pollTenantOrders(nextLimit ?? limitRef.current);
    if (!result) {
      return;
    }

    const changeAnnouncement = describeOrderChanges(ordersRef.current, result.orders);
    if (changeAnnouncement) {
      setAnnouncement(changeAnnouncement);
    }

    setOrders(result.orders);
    setHasMore(result.hasMore);
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [refresh]);

  const handleLoadMore = useCallback(() => {
    const nextLimit = limit + DEFAULT_ORDER_DASHBOARD_PAGE_SIZE;
    setLimit(nextLimit);
    void refresh(nextLimit);
  }, [limit, refresh]);

  const handleTransition = useCallback(
    (orderId: string, toStatus: OrderStatus) => {
      setTransitionError(null);
      setPendingOrderId(orderId);
      startTransition(async () => {
        try {
          const result = await transitionOrderStatusAction(orderId, toStatus);
          if (result.error) {
            setTransitionError(result.error);
            return;
          }
          setAnnouncement(
            `Bestellung ${orderId} ist jetzt "${staffOrderStatusColumnLabel(toStatus)}".`,
          );
          await refresh();
        } catch {
          // Never surface raw error text; the server action returns German
          // messages itself, so a throw here is a network/runtime failure.
          setTransitionError(
            "Der Bestellstatus konnte nicht geändert werden. Bitte versuchen Sie es erneut.",
          );
        } finally {
          setPendingOrderId(null);
        }
      });
    },
    [refresh],
  );

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      {transitionError ? (
        <p
          role="alert"
          className="rounded-md border border-danger-500 bg-surface p-3 text-sm text-danger-foreground"
        >
          {transitionError}
        </p>
      ) : null}

      <OrderLanes
        orders={orders}
        timeZone={timeZone}
        pendingId={isTransitionPending ? pendingOrderId : null}
        onTransition={canManageOrders ? handleTransition : undefined}
      />

      {hasMore ? (
        <button
          type="button"
          onClick={handleLoadMore}
          className="w-fit rounded-md border border-neutral-300 bg-surface px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700"
        >
          Ältere Bestellungen laden
        </button>
      ) : null}
    </div>
  );
}

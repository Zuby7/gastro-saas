import Link from "next/link";
import { readOrderAccessTokenCookie } from "@/lib/orders/cookie";
import { isOrderPaidStatus } from "@/lib/orders/receipt";
import { getOrderStatusByToken } from "@/lib/orders/service";
import { hashOrderAccessToken, isOrderAccessTokenShape } from "@/lib/orders/token";
import type { OrderStatusView } from "@/lib/orders/types";

async function findLastOrder(token: string): Promise<OrderStatusView | null> {
  try {
    return await getOrderStatusByToken(hashOrderAccessToken(token));
  } catch (error) {
    // Never log the token. A failed lookup must not break cart or checkout.
    console.error("[orders] open order notice lookup failed", error);
    return null;
  }
}

/**
 * Way back to the guest's last order on an empty cart or checkout page
 * (issue #249): after "Weiter zur Zahlung" the cart is gone, so the browser's
 * back button would otherwise lead to a dead end. Renders nothing unless the
 * order cookie resolves to an open or paid order of this restaurant.
 */
export async function OpenOrderNotice({ slug }: { slug: string }) {
  const token = await readOrderAccessTokenCookie(slug);
  if (!token || !isOrderAccessTokenShape(token)) {
    return null;
  }

  const order = await findLastOrder(token);
  if (!order || order.tenantSlug !== slug) {
    return null;
  }

  const orderHref = `/r/${slug}/orders/${token}`;

  if (order.status === "awaiting_payment") {
    return (
      <section
        aria-labelledby="open-order-heading"
        className="flex flex-col gap-3 rounded-md border border-neutral-300 bg-surface p-4 text-foreground"
      >
        <h2 id="open-order-heading" className="font-semibold">
          Ihre Bestellung ist noch nicht bezahlt
        </h2>
        <p className="text-sm text-foreground-secondary">
          Auf der Bestellseite können Sie die Zahlung erneut starten.
        </p>
        {/* The order page only offers the retry button with a `checkout` parameter. */}
        <Link
          href={`${orderHref}?checkout=cancelled`}
          className="rounded-md bg-brand-600 px-4 py-3 text-center font-medium text-neutral-0 transition-colors hover:bg-brand-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
        >
          Zur offenen Bestellung
        </Link>
      </section>
    );
  }

  if (!isOrderPaidStatus(order.status)) {
    return null;
  }

  return (
    <Link
      href={orderHref}
      className="self-start text-sm font-medium text-accent-foreground underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
    >
      Status Ihrer letzten Bestellung ansehen
    </Link>
  );
}

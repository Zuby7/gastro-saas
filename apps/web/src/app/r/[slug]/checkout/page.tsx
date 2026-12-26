import Link from "next/link";
import { notFound } from "next/navigation";
import { formatPrice } from "@/lib/public-menu/format";
import { loadCartViewForDisplay } from "@/lib/cart/display";
import { getPublicTenantName } from "@/lib/public-menu/fetch";
import { resolveTenantIdBySlug } from "@/lib/cart/service";
import { isMollieConfigured } from "@/lib/mollie/client";
import { isTenantPaypalAvailable } from "@/lib/mollie/tokens";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { OpenOrderNotice } from "../open-order-notice";
import { CheckoutForm } from "./checkout-form";

interface CheckoutPageProps {
  params: Promise<{ slug: string }>;
}

export default async function CheckoutPage({ params }: CheckoutPageProps) {
  const { slug } = await params;
  const [tenantName, cart] = await Promise.all([
    getPublicTenantName(slug),
    loadCartViewForDisplay(slug),
  ]);

  if (!tenantName) {
    notFound();
  }

  const checkoutReady = Boolean(cart?.checkoutReady);

  // Issue #195: offer PayPal only when the server sees a connected Mollie
  // account with PayPal enabled. This only controls what is rendered; the
  // checkout action re-validates the choice server-side.
  let paypalAvailable = false;
  if (isMollieConfigured()) {
    try {
      const tenantId = await resolveTenantIdBySlug(slug);
      paypalAvailable = tenantId
        ? await isTenantPaypalAvailable(createSupabaseAdminClient(), tenantId)
        : false;
    } catch {
      paypalAvailable = false;
    }
  }

  return (
    <main className="min-h-screen bg-surface-secondary">
      {/*
        Same quieter hero-gradient treatment as `../cart/page.tsx` -- see
        that file's comment for rationale.
      */}
      <header className="bg-gradient-to-br from-espresso-900 to-espresso-800 px-5 py-8">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-4">
          <div>
            <h1 className="font-display text-3xl font-semibold tracking-tight text-white">Kasse</h1>
            <p className="mt-1 text-sm text-white/80">{tenantName}</p>
          </div>
          <Link
            href={`/r/${slug}/cart`}
            className="shrink-0 rounded-full border border-white/25 bg-white/12 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold-300"
          >
            Zurück zum Warenkorb
          </Link>
        </div>
      </header>

      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-5 py-8">
        {!cart || cart.items.length === 0 ? (
          <>
            <OpenOrderNotice slug={slug} />
            <p className="rounded-md border border-neutral-300 bg-surface p-4 text-foreground">
              Ihr Warenkorb ist leer.{" "}
              <Link href={`/r/${slug}`} className="font-medium text-accent-foreground underline">
                Zurück zur Speisekarte
              </Link>
            </p>
          </>
        ) : (
          <>
            {/*
              The pre-submit order summary is the checkout page's "order
              confirmation moment" (see packages/ui/src/tokens.ts's design
              plan) -- it gets the same ticket-edge treatment as the cart
              summary and the order-status card, since all three literally
              represent the customer's order.
            */}
            <div className="ticket-edge rounded-t-lg border border-b-0 border-neutral-300 bg-surface px-4 pt-3 shadow-sm">
              {/* Items come from the server-recalculated cart view loaded above;
                  nothing here is client-supplied. */}
              <h2 className="sr-only">Ihre Bestellung</h2>
              <ul className="mb-3 flex flex-col gap-2 border-b border-neutral-200 pb-3">
                {cart.items.map((line) => (
                  <li
                    key={line.cartItemId}
                    className="flex items-start justify-between gap-3 text-sm"
                  >
                    <div className="min-w-0 break-words">
                      <p className="font-medium text-foreground">
                        {line.quantity}× {line.dishName}
                        {line.variantName ? ` (${line.variantName})` : ""}
                      </p>
                      {line.selections.length > 0 ? (
                        <p className="mt-0.5 text-foreground-secondary">
                          {line.selections.map((selection) => selection.name).join(", ")}
                        </p>
                      ) : null}
                    </div>
                    <p className="shrink-0 text-foreground">
                      {formatPrice(line.lineTotalCents, cart.currency)}
                    </p>
                  </li>
                ))}
              </ul>
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">Gesamtsumme</span>
                <span className="font-display text-xl font-semibold text-accent-foreground">
                  {formatPrice(cart.totalCents, cart.currency)}
                </span>
              </div>
            </div>

            <CheckoutForm
              tenantSlug={slug}
              checkoutReady={checkoutReady}
              paypalAvailable={paypalAvailable}
            />
          </>
        )}
      </div>
    </main>
  );
}

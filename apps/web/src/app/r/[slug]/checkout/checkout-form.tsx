"use client";

import { usePreservedFormAction } from "@/lib/forms/use-preserved-form-action";
import Link from "next/link";
import { useState } from "react";
import { CreditCard, Lock, ArrowRight, Wallet } from "lucide-react";
import { checkoutAction, type CheckoutFormState } from "./actions";

interface CheckoutFormProps {
  tenantSlug: string;
  checkoutReady: boolean;
  /**
   * Issue #195: true only when the server found a connected Mollie account
   * with PayPal enabled for this tenant. Display only -- the action
   * re-validates the chosen method server-side.
   */
  paypalAvailable?: boolean;
}

const initialState: CheckoutFormState = {};

export function CheckoutForm({
  tenantSlug,
  checkoutReady,
  paypalAvailable = false,
}: CheckoutFormProps) {
  // `tenantSlug` is bound server-side, not read from a client-editable form
  // field -- see the doc comment on `checkoutAction` in `./actions.ts`.
  const [state, formAction, isPending] = usePreservedFormAction(
    checkoutAction.bind(null, tenantSlug),
    initialState,
  );
  const [fulfillmentType, setFulfillmentType] = useState<"pickup" | "table">("pickup");
  const [paymentMethod, setPaymentMethod] = useState<"stripe" | "paypal">("stripe");

  return (
    <form {...formAction} className="checkout-form flex flex-col gap-6" noValidate>
      <div className="flex flex-col gap-1">
        <label htmlFor="customerName" className="text-sm font-medium text-foreground">
          Name
        </label>
        <input
          id="customerName"
          name="customerName"
          type="text"
          required
          maxLength={200}
          autoComplete="name"
          className="rounded-md border border-neutral-300 px-3 py-2 text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
        />
      </div>

      {fulfillmentType === "pickup" ? (
        <div className="flex flex-col gap-1">
          <label htmlFor="customerPhone" className="text-sm font-medium text-foreground">
            Telefonnummer (optional, für Rückfragen zur Abholung)
          </label>
          <input
            id="customerPhone"
            name="customerPhone"
            type="tel"
            maxLength={40}
            autoComplete="tel"
            className="rounded-md border border-neutral-300 px-3 py-2 text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <label htmlFor="customerNote" className="text-sm font-medium text-foreground">
          Hinweis (optional)
        </label>
        <textarea
          id="customerNote"
          name="customerNote"
          maxLength={500}
          rows={3}
          className="rounded-md border border-neutral-300 px-3 py-2 text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
        />
      </div>

      {/*
        Ticket #152: online-first. Pickup is the default; the table-ordering
        choice comes after the core fields and swaps the optional phone field
        for the required Tischnummer. Server contract (fulfillmentType,
        tableIdentifier, customerPhone) is unchanged.
      */}
      <fieldset className="flex flex-col gap-3">
        <legend className="text-sm font-semibold text-foreground">Sie sitzen im Restaurant?</legend>
        <label className="flex items-center gap-2 text-foreground">
          <input
            type="radio"
            name="fulfillmentType"
            value="pickup"
            checked={fulfillmentType === "pickup"}
            onChange={() => setFulfillmentType("pickup")}
            className="h-4 w-4 accent-brand-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
          />
          Online bestellen &amp; abholen
        </label>
        <label className="flex items-center gap-2 text-foreground">
          <input
            type="radio"
            name="fulfillmentType"
            value="table"
            checked={fulfillmentType === "table"}
            onChange={() => setFulfillmentType("table")}
            className="h-4 w-4 accent-brand-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
          />
          Am Tisch bestellen
        </label>
      </fieldset>

      {fulfillmentType === "table" ? (
        <div className="flex flex-col gap-1">
          <label htmlFor="tableIdentifier" className="text-sm font-medium text-foreground">
            Tischnummer
          </label>
          <input
            id="tableIdentifier"
            name="tableIdentifier"
            type="text"
            required
            maxLength={40}
            className="rounded-md border border-neutral-300 px-3 py-2 text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
          />
        </div>
      ) : null}

      {state.error ? (
        <p
          role="alert"
          aria-live="assertive"
          className="rounded-md border border-danger-500 bg-danger-500/10 p-3 text-sm font-medium text-danger-foreground"
        >
          {state.error}
        </p>
      ) : null}

      {!checkoutReady ? (
        <p
          role="alert"
          className="rounded-md border border-danger-500 bg-danger-500/10 p-3 text-sm font-medium text-danger-foreground"
        >
          Ihr Warenkorb enthält nicht mehr verfügbare Artikel oder ist leer. Bitte prüfen Sie Ihren
          Warenkorb, bevor Sie fortfahren.
        </p>
      ) : null}

      {/*
        Ticket #41: privacy notice shown before order submission, with a
        link to the full Datenschutzerklärung.
      */}
      <p className="text-sm text-foreground-secondary">
        Mit dem Absenden der Bestellung werden Ihre Angaben (Name, Kontaktdaten, Bestellinhalt) zur
        Abwicklung Ihrer Bestellung verarbeitet. Details finden Sie in unserer{" "}
        <Link
          href={`/r/${tenantSlug}/datenschutz`}
          className="font-medium text-link-foreground underline hover:text-brand-700"
        >
          Datenschutzerklärung
        </Link>
        .
      </p>

      {/*
        Ticket #146: explicit, required consent checkbox linking to both the
        tenant's AGB (incl. Widerrufsrecht) and Datenschutzerklärung --
        server-validated by `CheckoutSchema.acceptTerms`, not just the
        `required` HTML attribute.
      */}
      <div className="flex flex-col gap-1">
        <label className="flex min-h-11 items-start gap-3 py-2 text-sm text-foreground">
          <input
            id="acceptTerms"
            name="acceptTerms"
            type="checkbox"
            required
            className="mt-0.5 h-5 w-5 shrink-0 accent-brand-600"
          />
          <span>
            Ich akzeptiere die{" "}
            <Link
              href={`/r/${tenantSlug}/agb`}
              target="_blank"
              className="font-medium text-link-foreground underline hover:text-brand-700"
            >
              AGB
            </Link>{" "}
            und die{" "}
            <Link
              href={`/r/${tenantSlug}/datenschutz`}
              target="_blank"
              className="font-medium text-link-foreground underline hover:text-brand-700"
            >
              Datenschutzerklärung
            </Link>
            .
          </span>
        </label>
      </div>

      {/*
        Ticket: make the upcoming payment step obvious and overviewable
        before the customer clicks through -- previously the button just
        said "Bestellung abschicken" with no indication that the next step
        is a real payment (redirect to Stripe Checkout), or which payment
        methods are actually accepted. Icons are generic lucide-react
        glyphs, not brand logos, to sidestep trademark/brand-guideline
        concerns for Visa/Mastercard/Klarna marks.
      */}
      {paypalAvailable ? (
        <fieldset className="flex flex-col gap-3">
          <legend className="text-sm font-semibold text-foreground">Zahlungsart</legend>
          <label className="flex items-center gap-2 text-foreground">
            <input
              type="radio"
              name="paymentMethod"
              value="stripe"
              checked={paymentMethod === "stripe"}
              onChange={() => setPaymentMethod("stripe")}
              className="h-4 w-4 accent-brand-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
            />
            <CreditCard size={19} aria-hidden="true" /> Karte, Klarna, Apple Pay und weitere
          </label>
          <label className="flex items-center gap-2 text-foreground">
            <input
              type="radio"
              name="paymentMethod"
              value="paypal"
              checked={paymentMethod === "paypal"}
              onChange={() => setPaymentMethod("paypal")}
              className="h-4 w-4 accent-brand-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ember-600"
            />
            <Wallet size={19} aria-hidden="true" /> PayPal
          </label>
        </fieldset>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground-secondary">
        <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
        {paymentMethod === "paypal" ? (
          <span className="whitespace-nowrap">Sichere Zahlung über PayPal (Mollie)</span>
        ) : (
          <>
            <span className="whitespace-nowrap">Sichere Zahlung über Stripe</span>
            <span aria-hidden="true">·</span>
            <span className="flex items-center gap-1.5">
              <CreditCard className="h-4 w-4 shrink-0" aria-hidden="true" />
              Kreditkarte
            </span>
            <span aria-hidden="true">·</span>
            <span>Klarna</span>
            <span aria-hidden="true">·</span>
            <span>weitere Zahlarten</span>
          </>
        )}
      </div>

      <p className="text-sm text-foreground-secondary">Testmodus: Es wird kein Geld abgebucht.</p>
      <button
        type="submit"
        disabled={isPending || !checkoutReady}
        className="rounded-md bg-brand-600 px-4 py-3 font-medium text-neutral-0 transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isPending ? "Weiterleitung zur Zahlung…" : "Weiter zur Zahlung"}
        <ArrowRight size={18} aria-hidden="true" />
      </button>
    </form>
  );
}

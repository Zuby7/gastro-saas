import { CreditCard } from "lucide-react";
import type { ConnectProgress } from "@/lib/payments/connect-progress";
import { OnboardingButton } from "./onboarding-button";

const PROGRESS_LABEL: Record<ConnectProgress, string> = {
  not_started: "Noch nicht eingerichtet",
  disconnected: "Verbindung getrennt",
  details_missing: "Angaben fehlen",
  checking: "Wird von Stripe geprüft",
  blocked: "Von Stripe abgelehnt oder pausiert",
  paused_by_platform: "Pausiert",
  rejected_by_platform: "Abgelehnt",
  active: "Aktiv",
};

const RETURN_MESSAGES: Partial<Record<ConnectProgress, string>> = {
  details_missing: "Es fehlen noch Angaben. Sie können bei Stripe dort weitermachen.",
  checking: "Danke. Stripe prüft Ihre Angaben noch.",
  active: "Geschafft. Ihre Gäste können jetzt online bezahlen (Testmodus).",
};

const PLATFORM_MESSAGES: Partial<Record<ConnectProgress, string>> = {
  paused_by_platform:
    "Dieses Konto ist pausiert. Bitte wenden Sie sich an den Betreiber dieser Anwendung.",
  rejected_by_platform:
    "Dieses Konto wurde abgelehnt. Bitte wenden Sie sich an den Betreiber dieser Anwendung.",
};

const BUTTON_LABEL: Partial<Record<ConnectProgress, string>> = {
  not_started: "Online-Zahlungen aktivieren",
  disconnected: "Stripe wieder verbinden",
  details_missing: "Weiter bei Stripe",
};

interface StripeSetupCardProps {
  progress: ConnectProgress;
  chargeModel: "destination" | "direct";
  canConnect: boolean;
  /** The owner just came back from Stripe's hosted form. */
  returned: boolean;
}

/**
 * Issue #254: one card, one primary action. Visibility of the button is only
 * a convenience; the server action re-checks `payments.connect`.
 */
export function StripeSetupCard({
  progress,
  chargeModel,
  canConnect,
  returned,
}: StripeSetupCardProps) {
  const message = returned ? RETURN_MESSAGES[progress] : undefined;
  const buttonLabel = BUTTON_LABEL[progress];
  // Older accounts have the small Express dashboard with its own login page.
  const dashboardUrl =
    chargeModel === "direct"
      ? "https://dashboard.stripe.com/"
      : "https://connect.stripe.com/express_login";

  // A plain link: prefetching this route would already query Stripe.
  const refreshLink = (
    <a href="/account/payments/return" className="font-medium text-link-foreground underline">
      Stand aktualisieren
    </a>
  );

  return (
    <section
      aria-labelledby="online-payments-heading"
      className="flex flex-col gap-3 rounded-lg border border-neutral-200 bg-surface p-6"
    >
      <h2 id="online-payments-heading" className="text-lg font-medium text-foreground">
        <CreditCard aria-hidden="true" size={22} />
        Online-Zahlungen mit Stripe
      </h2>

      {message ? (
        <p
          role="status"
          className="rounded-md border border-neutral-300 p-3 text-sm text-foreground"
        >
          {message}
        </p>
      ) : null}

      <p className="text-sm text-foreground">
        <span className="font-medium">Stand: </span>
        {PROGRESS_LABEL[progress]}
      </p>

      {progress === "disconnected" ? (
        <p className="text-sm text-foreground">
          Die Verbindung zu Ihrem bisherigen Stripe-Konto wurde getrennt. Beim Wiederverbinden wird
          ein neues Konto für diese Anwendung angelegt.{" "}
          {chargeModel === "direct"
            ? "Zahlungen, die über das getrennte Konto liefen, erstatten Sie direkt in Ihrem bisherigen Stripe-Dashboard."
            : "Frühere Zahlungen erstatten Sie weiterhin hier in der jeweiligen Bestellung."}
        </p>
      ) : null}

      {buttonLabel ? (
        <>
          <p className="text-sm text-foreground">
            Sie werden zu Stripe weitergeleitet. Dort geben Sie Angaben zu Ihrer Person, Ihre IBAN
            und Ihre Zustimmung zu den Bedingungen ein. Halten Sie IBAN und Ausweis bereit. Wenn Sie
            schon ein Stripe-Konto haben, können Sie sich mit diesem Login anmelden.
          </p>
          {/* A reconnect always creates a direct account (ADR-0005). */}
          {chargeModel === "direct" || progress === "disconnected" ? (
            <p className="text-sm text-foreground">
              Die Gebühren für Zahlungen berechnet Stripe direkt Ihrem Restaurant.
            </p>
          ) : null}
        </>
      ) : null}

      {progress === "checking" ? (
        <p className="text-sm text-foreground">Sie müssen gerade nichts tun. {refreshLink}</p>
      ) : null}

      {progress === "blocked" ? (
        <>
          <p className="text-sm text-foreground">
            Stripe hat dieses Konto abgelehnt oder pausiert. Weitere Angaben helfen hier nicht.
            Bitte wenden Sie sich an den Stripe-Support.
          </p>
          <a
            href="https://support.stripe.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="self-start font-medium text-link-foreground underline"
          >
            Stripe-Support öffnen (neuer Tab)
          </a>
        </>
      ) : null}

      {PLATFORM_MESSAGES[progress] ? (
        <p className="text-sm text-foreground">{PLATFORM_MESSAGES[progress]}</p>
      ) : null}

      {progress === "blocked" || PLATFORM_MESSAGES[progress] ? (
        <p className="text-sm text-foreground">{refreshLink}</p>
      ) : null}

      {progress === "active" ? (
        <>
          <p className="text-sm text-foreground">Ihre Gäste können online bezahlen.</p>
          <a
            href={dashboardUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start font-medium text-link-foreground underline"
          >
            Stripe-Dashboard öffnen (neuer Tab)
          </a>
        </>
      ) : null}

      {buttonLabel ? (
        canConnect ? (
          <OnboardingButton label={buttonLabel} />
        ) : (
          <p className="text-sm text-foreground">
            Nur der Inhaber kann Online-Zahlungen einrichten.
          </p>
        )
      ) : null}
    </section>
  );
}

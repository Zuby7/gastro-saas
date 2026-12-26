## Ziel

Restpunkte aus der unabhängigen Prüfung von PR #255. Keiner davon hat den Merge blockiert. Die ersten beiden Punkte bestanden schon vorher.

## Akzeptanzkriterien

- [ ] **Bestellliste:** Eine Zahlung mit Status `flagged_for_review` wird nicht mehr als bezahlt angezeigt, sondern als "Zu prüfen". Ihre Erstattungen sind in Liste und Detailseite sichtbar (`get_tenant_order_payment_statuses`, `getPaymentRefundSummary`).
- [ ] **`mark_order_received_and_paid`:** Wird keine Zahlungszeile geändert, darf die Funktion die Bestellung nicht auf `received` setzen. Integrationstest mit markierter Zahlung und noch wartender Bestellung.
- [ ] **Abweichung bei bereits geschlossener Zahlung:** Eine bezahlte Stripe-Sitzung mit falschem Betrieb oder Konto markiert auch eine Zahlung mit Status `failed` oder `cancelled` und schreibt ein Audit-Ereignis.
- [ ] **Mollie:** Erstattungen markierter PayPal-Zahlungen aus dem Mollie-Dashboard werden erfasst, oder die Grenze steht im Runbook.
- [ ] **Doku:** `docs/operations/runbook-mollie-paypal.md` nennt auch die Audit-Aktion `payment_for_settled_order_flagged`.

## Hinweise

Betrifft Zahlungen und voraussichtlich eine Migration. Bezug: #246, #252, #253.

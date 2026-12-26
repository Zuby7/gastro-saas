## Ziel

Restpunkte aus der unabhängigen Prüfung von PR #256. Keiner hat den Merge blockiert. Punkt 1 muss vor echten Zahlungen gelöst sein.

## Akzeptanzkriterien

- [ ] Beim Zurücksetzen eines getrennten Kontos mit `charge_model = 'destination'` wechselt das neue Konto auf `direct` (ADR-0005). Verbundene Konten können das Modell weiterhin nicht wechseln, alte Zahlungen behalten ihres. Der Kartentext zu alten Erstattungen passt zum jeweiligen Modell. Integrationstest.
- [ ] Hat ein Restaurant PayPal aktiv, aber kein Stripe, behauptet die Kontoseite nicht mehr, dass Gäste nicht online bezahlen können.
- [ ] Das Speichern der Stripe-Konto-ID greift nur, wenn noch keine gespeichert ist und `connection_generation` unverändert ist.
- [ ] `payment_accounts.account_request` ist für Manager nicht mehr lesbar. Die Zahlungsseite lädt weiterhin.
- [ ] Späte Zahlung des alten Kontos nach dem Zurücksetzen: Verhalten im Runbook beschrieben und getestet (markiert, für das Restaurant sichtbar).
- [ ] Abgelehnte oder pausierte Konten: eigener Zustand mit Verweis auf den Stripe-Support statt "Weiter bei Stripe".

## Hinweise

Betrifft Zahlungen (`risk:payment`, `risk:migration`). Bezug: #252, #254, #257. Nur Testmodus.

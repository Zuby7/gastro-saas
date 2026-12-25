## Problem

Heute: Express-Konten plus Destination Charge mit `on_behalf_of` ohne Plattformgebühr (ADR-0002). Folgen im Echtbetrieb:

- Die Plattform zahlt die Stripe-Gebühr jeder Bestellung und reicht den vollen Betrag weiter. Im Testmodus nachgewiesen (2026-12-25): 20,00 EUR Bestellung, 0,88 EUR Gebühr auf dem Plattformkonto, 20,00 EUR an das Restaurant.
- Rückbuchungen und deren Gebühr belasten zuerst die Plattform; bei Express-Konten haftet sie auch für negative Salden.
- Zusätzlich Connect-Gebühren: 2 EUR pro aktivem Konto und Monat sowie 0,25 % + 0,10 EUR pro Auszahlung.

## Lösung (ADR-0005)

Neue Konten mit Controller-Eigenschaften `fees.payer=account`, `losses.payments=stripe`, `requirement_collection=stripe`, `stripe_dashboard.type=full` und **Direct Charges**. Das ist Stripes Empfehlung für SaaS-Plattformen. Anlegen und Onboarding-Link im Testmodus geprüft; ein Direct Charge buchte 0,88 EUR Gebühr beim Restaurant.

## Akzeptanzkriterien

- [ ] Neue Restaurants bekommen das neue Kontomodell; bestehende Konten laufen unverändert als Destination Charge weiter
- [ ] Jede Zahlung merkt sich ihr Modell, damit Webhook, Erstattung und "Erneut bezahlen" das richtige Konto ansprechen
- [ ] Direct-Charge-Ereignisse kommen am Connect-Endpunkt an, mit Signatur-, Idempotenz-, Betrags- und Tenant-Prüfung
- [ ] Erstattung von Direct Charges auf dem Restaurantkonto, ohne `reverse_transfer`
- [ ] Tests laut `.claude/rules/payments.md` für beide Modelle, inklusive fremdes Konto
- [ ] Testmodus-Sperre unverändert
- [ ] Erstattungsstatus von Stripe übernehmen (`pending`, `failed`), `refund.updated` und `refund.failed` verarbeiten, mit Tests
- [ ] `event.account` ist bei Direct Charges Pflicht und muss dem gespeicherten Konto entsprechen
- [ ] Abrufen, Erneut bezahlen und Erstatten nutzen Konto und Modell der gespeicherten Zahlung
- [ ] Neuer Idempotenz-Schlüssel für die Kontoanlage
- [ ] Erstattung direkt im Stripe-Dashboard, Trennen der Verbindung und verzögerte Zahlarten sind laut ADR-0005 behandelt
- [ ] `.claude/rules/payments.md`, Architekturübersicht, Runbook und Onboarding-Anleitung sind angepasst

PayPal wird dadurch nicht möglich (Stripe schließt Plattformen dieser Art aus), siehe #195.

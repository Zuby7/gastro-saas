## Problem

Restaurants verbinden Stripe selbst. Heute fragt Stripe beim Einrichten alles neu ab, die Zahlungsseite spricht in internen Begriffen ("Onboarding", "Eingeschränkt") und die Rückkehrseite behauptet immer, alles sei abgeschlossen. Das Verbinden soll so einfach wie ein Klick sein.

## Akzeptanzkriterien

- [ ] Vorhandene Restaurantdaten (Name, Speisekarten-Adresse, Kontakt-E-Mail, Telefon) werden bei Stripe vorausgefüllt. Fehlende oder ungültige Werte werden weggelassen, nur öffentliche https-Adressen werden gesendet.
- [ ] Ein abgelehnter Vorausfüllwert blockiert das Verbinden nie. Wiederholte Versuche erzeugen kein zweites Konto.
- [ ] Die Zahlungsseite zeigt eine Einrichtungskarte mit einem Hauptknopf, ehrlichem Hinweis zum nächsten Schritt, Gebührenhinweis und Fortschritt in einfachem Deutsch. Ist alles aktiv, führt ein Link zum Stripe-Dashboard.
- [ ] Die Rückkehrseite führt nach dem Abgleich direkt zur Zahlungsseite mit passender Meldung. Unbekannte Parameter werden nicht angezeigt.
- [ ] Die Startseite der Verwaltung weist Inhaber auf noch nicht aktive Online-Zahlungen hin.
- [ ] Die PayPal-Karte hat denselben Stil (Verhalten unverändert).
- [ ] Ein getrenntes Restaurant kann sich wieder verbinden (#252, erster Punkt). Rückerstattungen zum alten Konto verweisen verständlich auf das eigene Stripe-Dashboard.
- [ ] Migration nur für service_role, mit Mandanten-Test. Nur Testmodus.

## Nicht enthalten

Live-Zahlungen, Änderungen an Stripe-Einstellungen, die übrigen Punkte aus #252.

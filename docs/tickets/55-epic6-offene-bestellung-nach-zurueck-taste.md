## Problem

Beim Klick auf "Weiter zur Zahlung" wird der Warenkorb in eine Bestellung umgewandelt. Drückt der Gast auf der Zahlungsseite die Zurück-Taste des Browsers (statt des Zurück-Links von Stripe), landet er auf Kasse oder Warenkorb und sieht nur "Ihr Warenkorb ist leer." Seine unbezahlte Bestellung ist nicht mehr auffindbar. Live am 26.12.2026 im Testmodus beobachtet.

## Akzeptanzkriterien

- [ ] Ist der Warenkorb leer und gibt es eine letzte Bestellung aus dem Cookie `gastro_order_<slug>`, zeigen Warenkorb und Kasse einen Link zu dieser Bestellung.
- [ ] Wartet die Bestellung noch auf Zahlung, sagt der Hinweis das deutlich ("Ihre Bestellung ist noch nicht bezahlt") und führt zur Bestellseite mit "Erneut bezahlen".
- [ ] Bei bezahlten Bestellungen führt ein neutraler Link zum Bestellstatus.
- [ ] Der Cookie-Wert gilt als nicht vertrauenswürdig: Mandant kommt aus dem Slug, Suche nur über Token-Hash und Mandant. Ungültig, abgelaufen, storniert oder fremder Mandant: kein Hinweis.
- [ ] Ein Fehler bei der Suche darf Warenkorb und Kasse nicht stören.
- [ ] Tests für alle Fälle, auch mandantenübergreifend. Cookie-Beschreibung im Verzeichnis passt zur Nutzung.

## Nicht enthalten

Warenkorb wiederherstellen, Liste aller Bestellungen, Änderungen an Zahlung oder Datenbank.

# Ticket Backlog

These files are the local mirror of the real ticket backlog, which lives as GitHub Issues in [Zuby7/gastro-saas](https://github.com/Zuby7/gastro-saas/issues) (Milestones = Epics, Project board = [gastro-saas Roadmap](https://github.com/users/Zuby7/projects/1)).

GitHub Issues are the source of truth for ticket status (use the "Workflow Status" field on the project board: Backlog → Ready → In Progress → In Review → Changes Requested → Blocked → Done). These local `.md` files are the content record used to generate the issues and a fallback if GitHub is unavailable - if a ticket's scope changes, update the GitHub Issue and re-sync this file, not the other way around.

Numbering matches issue creation order, not necessarily execution order - check ticket dependencies before starting one.

## Epic-Übersicht

Stand 2026-11-22. Jedes Epic = Milestone = Parent-Issue (GitHub Sub-Issues). Folgearbeiten und Bugfixes hängen unter dem Epic des Tickets, dem sie folgen.

| Epic                                                  | Milestone | Parent-Issue | Kinder (Issues)                                                  |
| ----------------------------------------------------- | --------- | ------------ | ---------------------------------------------------------------- |
| 1 Repository & Engineering Foundation                 | 1         | #173         | #1 #2 #3                                                         |
| 2 Architektur & Datenfundament                        | 2         | #174         | #4 #5 #6                                                         |
| 3 Auth & Autorisierung                                | 3         | #175         | #7 #8 #9 #10 #60 #61 #62 #71 #114                                |
| 4 Restaurant-Profil & Menü-Verwaltung                 | 4         | #176         | #11 #12 #13 #14 #15 #68 #69 #70 #72                              |
| 5 Öffentliche Speisekarte                             | 5         | #177         | #16 #17 #18 #19 #84 #152 #150 #172 #196 #199 #202                |
| 6 Warenkorb & Bestellung                              | 6         | #178         | #20 #21 #22 #96 #153 #249                                        |
| 7 Zahlungen                                           | 7         | #179         | #23 #24 #25 #26 #40 #88 #90 #91 #92 #93 #94 #95 #97 #257         |
| 8 Bestell-Betrieb                                     | 8         | #180         | #27 #28 #29                                                      |
| 9 Analytics                                           | 9         | #181         | #30 #31 #32 #58 #59 #67 #120                                     |
| 10 Bewertungen & Qualität                             | 10        | #182         | #33 #34 #121                                                     |
| 11 Betrieb & Härtung                                  | 11        | #183         | #35 #37 #89                                                      |
| 12 Integrationsfundament                              | 12        | #184         | #38 #39                                                          |
| 13 Compliance & Datenschutz                           | 13        | #146         | #36 #41 #123 #162 #163 #164 #166                                 |
| 14 Betrieb & Deployment (Cloudflare/Stripe-Testmodus) | 14        | #185         | #157 #193 #195 #200 #209 #212 #213 #218 #220 #221 #222 #238 #254 |
| 15 Qualität, Tests & Barrierefreiheit                 | 15        | #186         | #76 #83 #159 #191 #203 #204 #205 #210 #214 #215 #216 #219 #223   |

Hinweis: Die Tickets #211 bis #225 wurden am 2026-11-22 nachträglich für bereits gemergte PRs angelegt (jeweils mit PR-Verweis im Ticket). Spiegeldateien 45 bis 53 gehören zu #193, #195, #196, #200, #203, #204, #205, #209, #210.

Hinweis: #164 (Code gemergt in PR #169) bleibt offen, bis das pg_cron-SQL manuell in der gehosteten DB ausgeführt wurde (`status:blocked-on-external`). Project-Board-Status (Workflow Status) ist noch nicht gesetzt, siehe Backlog-Bereinigung.

Hinweis (Stand 2026-12-25): Beim Abgleich mit dem Code wurden #58, #59, #67, #83, #120, #121 und #123 als längst umgesetzt erkannt und mit Verweis auf den jeweiligen PR geschlossen (#133, #139, #129, #127, #136, #137, #138). #193 ist abgeschlossen: PayPal kommt über Mollie (#195). Die Sammeltickets #227, #229, #232 und #235 sind gemergt (PRs #231, #230, #233, #236) und haben keine Spiegeldatei. Neu ist #238 (Stripe Direct Charges, ADR-0005, Spiegeldatei 54). #249 (Rückweg zur offenen Bestellung) hat Spiegeldatei 55. #254 (Online-Zahlungen mit einem Klick, Wiederverbinden) hat Spiegeldatei 56. #257 (markierte Zahlungen, Restpunkte aus PR #255) hat Spiegeldatei 57. Die Restpunkte #258 haben Spiegeldatei 58.

## Offene Punkte

| Ticket                                    | Stand                                                   |
| ----------------------------------------- | ------------------------------------------------------- |
| #257 Markierte Zahlungen richtig anzeigen | umgesetzt (Testmodus), Migration `20261229090000` nötig |
| #246 Zahlung und Stornierung gleichzeitig | umgesetzt (Testmodus), Migration `20261228100000` nötig |
| #238 Stripe Direct Charges                | umgesetzt (Testmodus), Migrationen vor dem Deploy nötig |
| #195, #200 PayPal über Mollie             | wartet auf Mollie-Account, OAuth-App und Worker-Secrets |
| #164 pg_cron Purge                        | SQL muss in der gehosteten DB ausgeführt werden         |
| #35, #37, #89 Monitoring, Release, Sentry | vor Produktionsstart, Dienst-Anmeldung nötig            |
| #39 Fehlerbehandlung Integrationen        | nach dem MVP                                            |

Zusätzlich offen, ohne Ticket: Die Migrationen `20261121090000`, `20261122090000`, beide vom `20261226`, `20261227090000`, `20261228090000`, `20261228100000`, `20261229090000` und `20261229100000` müssen auf der gehosteten DB angewendet werden, Reihenfolge unter "Payment release order" in `docs/operations/deployment-strategy.md`.

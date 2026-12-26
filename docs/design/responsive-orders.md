# Responsive ordering and staff workspace

Branch: CoX-Branch. Scope: presentation and local test coverage for #27, #28 and #196. No database migration or live payment activation.

## Why the old board broke

The old staff page divided a capped content area into six tracks based on viewport width, ignoring the sidebar. The homepage used an older screenshot with the cancelled column hidden and also displayed a narrow crop of it. Both representations broke names, prices, dates and commands across lines.

## Current behavior

- `apps/web/src/app/_orders/order-lanes.tsx` renders the four active stages and two terminal stages in separate views. The grid uses the available container width: one lane below 32rem, two from 32rem, four active lanes from 65rem. One selected status uses a flexible grid of tickets. Names can wrap; amounts stay together.
- The staff page polls every ten seconds as before. Counts and filters operate on the loaded page (initially 50 most recent orders across statuses). Loading older orders extends that window; these are not lifetime totals. A venue's profile timezone is used with Europe/Berlin as fallback.
- The server still authorizes each read and transition. A null amount from the server means no payment amount or financial detail link. A read-only viewer has no transition controls. Refunds require a separate permission.
- The [public showcase](/apps/web/src/app/_landing/order-demo.tsx) only changes local example data. It shares the stage view and domain transitions, not the staff polling or mutation handlers. Reset restores the sample. See [landing captures](landing-assets.md).
- Headers and form controls wrap on narrow screens. Wide tables have labelled, keyboard-focusable scrolling regions. The dish ranking keeps the name column visible. The guest cart now has compact quantity and removal controls.

## Repeat the browser checks

Use a **local** seeded Supabase stack and a running dev server at 127.0.0.1:3000. No reset is needed. From the repository root in PowerShell:

```powershell
$env:GASTRO_LOCAL_DEMO = "1"
$env:PLAYWRIGHT_CHANNEL = "msedge"
pnpm --filter @gastro-saas/web exec playwright test responsive.spec.ts
```

Omit PLAYWRIGHT_CHANNEL to use installed Playwright Chromium. Set GASTRO_SCREENSHOTS=1 for local visual inspection. The tests use the documented fixture owner and an isolated guest cart; they never submit a payment, refund or kitchen status change.

Coverage includes the homepage and demo transitions, authentication screens, menu, quantity update through checkout, account navigation, status filters and history, order details, menu editing, imports, payments, analytics, reviews, integrations, privacy, profile and QR. Widths include 320, 390, 768, 1041 and 1440 CSS pixels; the order board also covers intermediate widths and 1920. Inspect the pages visually as well: overflow checks cannot judge all line breaks or spacing.

## Local verification, 2026-12-26

The initial browser run exposed page overflow on the dish ranking, period comparison and sales upload. Both Playwright flows passed in Edge after the fixes, including two portions of Bruschetta totalling 13,00 EUR at checkout and opening an order from staff history. All 1,358 unit tests and 344 database/integration tests passed. Type checking, formatting of changed files and the Next.js build passed; lint reported 17 existing warnings and no errors. After a memory failure with concurrent checks, the web suite ran separately using two Vitest threads and a 15-second timeout.

Independent review, provider sandbox transactions and real-device Safari checks are separate from these local checks.

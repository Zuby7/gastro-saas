# Deployment Strategy

## Environments

| Environment | Trigger                           | Approval                                                                                              |
| ----------- | --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Local       | `pnpm dev`                        | none                                                                                                  |
| Preview     | every PR                          | automatic                                                                                             |
| Staging     | manual promotion from a merged PR | automatic, run `/release-check` first                                                                 |
| Production  | explicit request                  | **always requires explicit human approval** - both the deploy itself and any migration run against it |

## Hosting

Cloudflare Workers via `@opennextjs/cloudflare` (see ADR-0001, `docs/platform/service-register.md`). The dated sections below are a chronological record: the "First deployment attempt" blocker and the "no migrations / no secrets yet" statements are superseded by the later sections (middleware patch, Stripe test-mode go-live). Current operational docs: `docs/operations/runbook-stripe-test-mode.md`, `docs/operations/troubleshooting.md`. Free `*.pages.dev`/`*.workers.dev` subdomain until a real domain is purchased (a deliberate later step, not part of this foundation pass).

### Dependency update to Next.js 16.5.3 (2026-12-25, #241)

This entry replaces the version details in the older sections below.

- `next` 16.5.3, `@opennextjs/cloudflare` 1.21, `wrangler` 4.177. **Building and deploying needs Node 22.19 or newer** (required by `wrangler`); older versions fail in `undici` with `Cannot read properties of undefined (reading 'bind')`.
- `getMiddlewareManifest()` still uses a raw `require()` in 16.5.3, so the patch was carried over unchanged as `patches/next@16.5.3.patch`. Whether the new adapter works without it was not tested. Re-create it on every `next` update.
- `build:cf` preloads `apps/web/scripts/windows-symlink-fix.mjs`. OpenNext 1.21 otherwise creates broken directory symlinks on Windows (`Cannot read directory ...: Access is denied`). It does nothing on Linux and macOS.
- `pnpm-workspace.yaml` sets minimum versions for transitive packages with known advisories. Two high advisories stay open: `unzipper` (used by the streaming reader of `exceljs`, which this app does not call) and `parse5` (`jsdom`, tests only).
- Local check of the Worker build: run `pnpm exec wrangler dev --env-file <file>` in `apps/web`. `preview:cf` alone does not provide `SUPABASE_SERVICE_ROLE_KEY`, and pages that need it answer 500.

### Middleware-manifest 500 bug - fixed (2026-09-06)

The blocker described in the "First deployment attempt" section below (`Dynamic require of "/.next/server/middleware-manifest.json" is not supported`, every request 500ing) is now fixed and the app is live. Root cause and fix, confirmed against upstream:

- **Root cause, confirmed via the upstream tracker**: `next@16.2.12`'s `next-server.js`'s `getMiddlewareManifest()` calls raw `require(this.middlewareManifestPath)`, which workerd doesn't support. `@opennextjs/aws` (the underlying engine for `@opennextjs/cloudflare`) already ships an AST-based build patch (`patchNextServer.js`'s `removeMiddlewareManifestRule`) that rewrites this method's body to `return null;` at build time, and OpenNext's own middleware handling doesn't actually depend on this method at all - the real middleware manifest is inlined as a plain JS object literal directly into the separate `.open-next/middleware/handler.mjs` bundle it builds for the Edge-style middleware runtime. In this app's case the crash still reproduced at runtime despite that existing patch (matching the still-open, still-unresolved upstream reports opennextjs/opennextjs-cloudflare#1380, created 2026-09-03, and #1232 - both confirmed open with **no released fix**, including in the current `latest`, `@opennextjs/cloudflare@1.20.6` published 2026-09-02, which #1380 itself reproduces against).
- **No newer adapter version fixes this**: checked npm/GitHub releases up to `@opennextjs/cloudflare@1.20.6` (latest as of 2026-09-06) - none post-date or reference a fix for #1380/#1232, and #1380 explicitly reproduces on `1.20.6`. `1.20.6` also requires `next >=16.3.3`, which is not what this app is pinned to (`16.2.12`), so upgrading was not an available option even if it had fixed the issue. Stayed on `@opennextjs/cloudflare@1.20.2`.
- **Fix applied - documented upstream patch via `pnpm patch`**: issue #1380's own "Workaround" section documents patching `next`'s `getMiddlewareManifest()` to call `(0, _loadmanifestexternal.loadManifest)(this.middlewareManifestPath)` instead of the raw `require()`, reusing the same `loadManifest()` helper that `getPagesManifest()`/`getAppPathsManifest()` already use (and that `@opennextjs/aws`'s separate `inlineLoadManifest` build patch already covers). Applied exactly that documented change via `pnpm patch next@16.2.12` / `pnpm patch-commit`; tracked as a normal repo artifact at `patches/next@16.2.12.patch`, referenced from `pnpm-workspace.yaml`'s `patchedDependencies`. No invented patch logic - this is the literal upstream-documented fix.
- **Build verification**: `pnpm --filter @gastro-saas/web run build:cf` succeeds; the patched `next` package (`node_modules/.pnpm/next@16.2.12_patch_hash=...`) is what's bundled into `.open-next/server-functions/default`; `getMiddlewareManifest()` in that bundled copy is further overwritten to `return null;` by `@opennextjs/aws`'s own build-time patch (harmless and expected - that method isn't on the path OpenNext's middleware runtime actually uses; see root-cause note above).
- **Auth-middleware verification (not just "no more 500")**: `apps/web/src/middleware.ts` (Supabase session-refresh middleware, `matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"]`) is bundled into `.open-next/middleware/handler.mjs` - confirmed present (Supabase `getUser()`/cookie-handling code found in that bundle) and confirmed **zero** `require(` calls in that bundle. The middleware manifest itself is inlined as a static JS object (`var MiddlewareManifest = {...}`) in that same bundle, matching the app's real matcher config - not read via `require()` at runtime. Live-request checks via a redacted `wrangler tail` session (no secrets or tokens ever printed) during real HTTPS requests to `/`, `/login`, and the protected `/account` route (both with no cookie and with a fake session cookie) show every request logged `Ok` with no thrown exception; `/account` correctly 307-redirects to `/login` for the unauthenticated/invalid-session case, i.e. the middleware's Supabase code path actually executes and the app's auth-gating behaves as designed. Note: `NEXT_PUBLIC_SUPABASE_URL` is still the local-dev-only placeholder (`http://127.0.0.1:54321`, baked into the bundle at build time per the pre-existing "Env vars / secrets" gap below) - the deployed Worker's `getUser()` call can't reach a real local Supabase instance, but the SDK handles that network failure gracefully (returns `no user`, no crash) rather than throwing, so this doesn't block confirming the middleware code path itself runs correctly. Once real Supabase project credentials exist (separate, already-tracked follow-up), a full logged-in-session check should be re-run.
- **Live URL reachability, reconfirmed**: `https://gastro-saas-web.gastro-saas-web.workers.dev` returns a real HTTP 200 for `/` over **both HTTP and HTTPS** (the TLS cert propagation noted below has completed - `curl -v` shows a valid TLS 1.3 handshake, `subject: CN=gastro-saas-web.workers.dev`, and `x-opennext: 1` response header confirming the real deployed Worker answered).
- **Deterministic checks re-run after the patch**: `lint` (added a missing `.open-next/**` ignore to `apps/web/eslint.config.mjs` - the Cloudflare build output was being linted as source, a pre-existing gap from the original Cloudflare setup, not part of this fix's own logic but blocking a clean lint run), `typecheck`, and `test` (51 files / 307 tests) all pass.

### First deployment attempt (2026-09-06) - infra live, app currently broken (BLOCKED)

- **Adapter**: `@opennextjs/cloudflare@1.20.2` + `wrangler@4.129.0`, pinned deliberately below the installed `next@16.2.12`'s actual peer-compatible ceiling (`@opennextjs/cloudflare@1.20.6`, the `latest` at install time, requires `next >=16.3.3`; upgrading Next itself was out of scope for this deployment-prerequisite ticket).
- **Config added**: `apps/web/wrangler.jsonc` (Worker name `gastro-saas-web`, `compatibility_date: 2024-09-23`, `nodejs_compat` flag, static assets binding), `apps/web/open-next.config.ts` (default `defineCloudflareConfig()`), `initOpenNextCloudflareForDev()` added to `apps/web/next.config.ts`, `build:cf`/`preview:cf`/`deploy:cf` scripts added to `apps/web/package.json`. `.open-next/` and `.wrangler/` added to `.gitignore`.
- **Build command**: `pnpm --filter @gastro-saas/web run build:cf` (wraps `opennextjs-cloudflare build`) - succeeds locally after clearing a stale `.next/` cache left over from an earlier `next dev` run (an unrelated pre-existing stale-cache issue, not an adapter problem).
- **Deploy command**: `pnpm --filter @gastro-saas/web run deploy:cf` (wraps `opennextjs-cloudflare deploy`), run with `CLOUDFLARE_API_TOKEN` set as a process environment variable (never a CLI arg), sourced from the repo-root `.env` (gitignored).
- **Cloudflare project**: Worker (not classic Pages - current `@opennextjs/cloudflare` docs deploy Next.js as a Worker with a static-assets binding, which is now the recommended/only actively-maintained path; "Cloudflare Pages/Workers" in the service register covers this). Name `gastro-saas-web`, account subdomain auto-registered as `gastro-saas-web` (no prior workers.dev subdomain existed on this account) → live URL **`https://gastro-saas-web.gastro-saas-web.workers.dev`**.
- **Deploy-time fix needed**: the first deploy attempt failed with Cloudflare API error 10021 ("Can't set compatibility date in the future") against the initially-chosen `compatibility_date` (today's date per this machine's system clock) - Cloudflare's edge evidently runs slightly behind. Fixed by pinning `compatibility_date: "2024-09-23"` (a safely-past, `nodejs_compat`-eligible date) instead of "today".
- **Verification** (2026-09-06): `curl`/PowerShell `Invoke-WebRequest`/Python `urllib` all fail an HTTPS **TLS handshake** (`SSLV3_ALERT_HANDSHAKE_FAILURE`) against the workers.dev URL as of this writing - plain **HTTP** to the same host succeeds and is answered by the real deployed Worker (`x-opennext: 1` response header, confirming the deploy is genuinely live at the edge), so this looks like a still-propagating TLS cert for the brand-new account subdomain rather than a broken deploy; **re-verify HTTPS once more before relying on this URL**, it was not yet confirmed working over HTTPS in this pass.
- **Real, confirmed blocker - every request 500s**: `wrangler tail` shows `Error: Dynamic require of "/.next/server/middleware-manifest.json" is not supported` on every request. This is a **known, open upstream bug** in `@opennextjs/cloudflare` (confirmed via its own GitHub issue tracker: opennextjs/opennextjs-cloudflare#1380, #1232 - `next-server.js`'s `getMiddlewareManifest()` does a raw `require()` that isn't covered by the adapter's manifest-inlining patch, unlike `getPagesManifest()`/`getAppPathsManifest()`). It reproduces for "basically any Next 16.x app" with a non-trivial middleware manifest - this app has one (`apps/web/src/middleware.ts`, the Supabase auth session-refresh middleware). The only workaround documented upstream is an unofficial `pnpm patch` directly on `next`'s own `next-server.js` internals - deliberately **not applied** here without the user's explicit sign-off: it patches a core framework file (fragile across Next upgrades) and the affected code path is the auth session-refresh middleware, which falls under this project's "elevated security scrutiny near auth" rule. **Deployment is therefore BLOCKED at the application-runtime level pending one of**: (a) an upstream adapter fix/release, (b) explicit user approval to carry the unofficial `next-server.js` patch, or (c) an explicit user decision to temporarily ship without the session-refresh middleware (accepting a real auth UX regression) until (a) or (b).
- **Env vars / secrets**: none set as Cloudflare Worker secrets yet - this repo's own `.env` only has a real `CLOUDFLARE_API_TOKEN` value; `NEXT_PUBLIC_SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`/Stripe/Resend keys in `.env.example` are all local-dev placeholders or well-known local Supabase defaults, not real hosted-project credentials, per explicit instruction not to invent secrets. **Manual follow-up needed**: once real Supabase/Stripe/Resend projects exist, set their values via `wrangler secret put <NAME>` (never committed, never a Pages/Workers _plaintext_ var for anything server-side-sensitive).

### Real Supabase project wired in, redeployed, migrations blocked (2026-09-06)

- **Cloudflare Worker secrets confirmed** (`wrangler secret list`, names only - no values ever printed): `SUPABASE_SERVICE_ROLE_KEY` is set as a runtime secret on `gastro-saas-web`. This is the only server-side-sensitive var the app needs (`apps/web/src/lib/supabase/admin.ts`) - `NEXT_PUBLIC_SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_ANON_KEY` are build-time-inlined public values, not runtime secrets, so they don't need `wrangler secret put`.
- **Rebuild + redeploy against the real project**: `PROD_SUPABASE_URL`/`PROD_SUPABASE_PUBLISHABLE_KEY`/`PROD_SUPABASE_SECRET_KEY` (repo-root `.env`) were mapped to the app's actual expected build-time env var names (`NEXT_PUBLIC_SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_ANON_KEY`/`SUPABASE_SERVICE_ROLE_KEY`) via a small Node wrapper script that reads `.env` and injects them only into the child process's environment (never printed, never written into `apps/web/.env.local`, which stays on local-dev placeholders on purpose). `pnpm run build:cf` then `pnpm run deploy:cf` succeeded: `https://gastro-saas-web.gastro-saas-web.workers.dev`, Version ID `5e82b7fd-4e0d-4543-980a-c10a4ddce632`. Two earlier build attempts failed with a transient `fetch failed` / `ECONNRESET` during `next build`'s static-generation phase reaching the real Supabase project (this incidentally confirms the build was genuinely targeting the real hosted project, not the local placeholder) - the third attempt succeeded with no code change, i.e. a transient network blip, not a real defect.
- **Connectivity verified via `wrangler tail`** (redacted, no secrets/tokens printed) during real HTTPS requests to the live URL: `/` and `/login` return 200 (`Ok`), `/account` returns a 307 redirect to `/login` (unauthenticated), `/r/trattoria-da-mario` returns 404 (expected - no tenant data exists yet, migrations not applied). No thrown exceptions in any of these; the middleware's Supabase call path executes against the real project's URL.
- **Migrations against the real project: BLOCKED, needs the DB password (and a Supabase CLI access token)**. `supabase link --project-ref <ref derived from PROD_SUPABASE_URL>` fails immediately with `LegacyPlatformAuthRequiredError` - the Supabase CLI first needs an **account-level personal access token** (`supabase login` or `SUPABASE_ACCESS_TOKEN`) before it will even prompt for the project DB password, and neither that access token nor the DB password exists anywhere in this repo's `.env`/`.env.example` (the DB password is set once at project creation in the Supabase dashboard and was never captured here, per explicit instruction not to invent or guess it). Per explicit instruction, this step was stopped rather than worked around - no login flow attempted, no password guessed. **Seeding is blocked for the same reason** (`supabase/seed.sql` + `upload-dish-media.mjs` need a real `SUPABASE_DB_URL` against the linked project). **End-to-end menu-page verification for `trattoria-da-mario` is therefore also blocked** - the live Worker is reachable and reaches the real (empty) Supabase project, but there is no tenant data yet for that slug to render.
- **Manual follow-up needed from the user**: supply either (a) a Supabase CLI personal access token (`supabase login` in an interactive session, or set `SUPABASE_ACCESS_TOKEN`) plus the project's DB password, so `supabase link` + `supabase db push` + seeding can run (for the initial setup only; see [Migration state of the hosted project](#migration-state-of-the-hosted-project) before using `db push` now), or (b) run the migration/seed directly via the Supabase dashboard's SQL editor as an alternative. Credential rotation for `CLOUDFLARE_API_TOKEN` (flagged in a prior pass, see `docs/decisions/assumptions.md`) is unchanged and still pending - explicitly deferred by the user for this pass.

## Database migrations

- Every schema change ships as a migration file + its RLS policy in the same migration.
- Migrations run automatically against local/preview/staging.
- Migrations against production require explicit approval and a documented rollback note in the PR.

### Local development (Supabase CLI)

- The Supabase CLI is a dev dependency of `packages/database` (npm package `supabase`, installed via `pnpm install` -- no global/admin install needed, matching how `pnpm`/`gh` were installed on the dev machine per `docs/decisions/assumptions.md`), invoked as `pnpm --filter @gastro-saas/database exec supabase <command>` or via the package's `db:*` scripts (`db:start`, `db:stop`, `db:reset`, `db:seed`, `db:lint` -- `db:reset`/`db:seed` wrap the local demo-seed opt-in guard, see `docs/decisions/assumptions.md`'s "Local dev demo seed data" section).
- `supabase start` runs the full local stack (Postgres, Auth, Storage, Studio, etc.) via Docker and applies every migration under `supabase/migrations/` in filename order. `supabase stop` frees the Docker resources afterwards.
- Migration file naming convention: `supabase/migrations/<YYYYMMDDHHMMSS>_<snake_case_name>.sql` (Supabase CLI default ordering).
- `supabase/migrations/20260801040000_tenant_membership_brand_location_model.sql` (ticket #4) is the real tenant/membership/brand/location schema and the pattern to copy for further tenant-scoped tables: explicit `tenant_id` + RLS policy in the same migration. The earlier `20260801030000_example_tenant_isolation_pattern.sql` was a disposable reference-only migration (no real domain table) and has been superseded -- don't copy it for new work, but its comments on what it does _not_ cover (Layer 0 / guest paths) still apply and are covered in `docs/security/tenant-isolation.md`.
- `supabase/seed.sql` seeds the local demo tenant "Trattoria Da Mario" and refuses to run unless the session flag `gastro_saas.allow_demo_seed = 'on'` is set; use `db:reset` / `db:seed`, which set it (see `docs/development/getting-started.md`). Never run it against a hosted project.
- CI validates migrations via `.github/workflows/migration-check.yml`, which runs `supabase start` (applies all migrations against a fresh local Postgres), `supabase db lint`, and the DB/RLS integration tests on every PR and push to `main` (no path filter, because it is a required check).
- Local env vars: `.env.example` at the repo root documents every variable; copy it to `apps/web/.env.local` (where Next.js reads it). The Supabase values already match the well-known local-dev defaults -- no manual key lookup needed for local work. Full table: `docs/development/getting-started.md`.
- Migrations are not applied to the hosted project by merging; see "Stripe test-mode go-live" below (migration drift) and `docs/operations/troubleshooting.md`.

## Background processing

No dedicated queue system in the MVP. Email delivery, webhook handling, retryable integration sync, analytics aggregation, and scheduled availability changes use the simplest reliable mechanism the platform supports (Supabase Edge Functions / scheduled functions, Next.js route handlers). A dedicated queue is introduced only when a measured requirement justifies it (§13.4 of the source brief).

## Observability

- Errors: Sentry (free Developer tier - see service register).
- Uptime: Better Stack (free tier - see service register for why UptimeRobot was rejected).
- Product usage (of the SaaS app itself, not restaurant sales): PostHog.

## Backups (free-tier - resolves a contradiction flagged by the Opus architecture review)

Supabase's free tier includes no managed backups. Since the user requires an entirely free setup, production backups are a scheduled GitHub Actions job (within the free 2,000 min/month budget) running `pg_dump` against the Supabase database and uploading the encrypted dump to a Cloudflare R2 bucket (R2 free tier: 10 GB storage, no egress fee - same Cloudflare account already used for hosting). A restore is tested at least once before the first real pilot tenant goes live, and that test is itself a `/release-check` item, not assumed to work.

## Release checklist (`/release-check`)

Before any staging→production promotion: migrations validated, environment variables verified, observability wired up, the free-tier backup job has a verified recent successful run and a tested restore, smoke tests green. Never deploys to production itself - it only validates readiness; the actual production deploy always needs separate explicit human approval.

## Redeploy after main advances (2026-09-06, explicit user approval)

The Worker had never been redeployed since the initial deploy - the user noticed the live site (`https://gastro-saas-web.gastro-saas-web.workers.dev`) still showed the very first placeholder page ("Foundation placeholder - no features yet.") despite `main` having accumulated the landing-page redesign, the frontend-polish pass, and the full Epic 9 analytics/sales/legal-compliance work merged since. `git push`/PR merges never trigger a Cloudflare redeploy on their own (no CI job wired to `deploy:cf` yet - tracked as a gap, not yet a ticket).

Redeployed with explicit user approval via the same process as the original deploy: a local, gitignored Node wrapper script maps `.env`'s `PROD_SUPABASE_URL`/`PROD_SUPABASE_PUBLISHABLE_KEY` to the app's expected build-time `NEXT_PUBLIC_SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_ANON_KEY`, injects them only into the child process env (never printed, never persisted to `apps/web/.env.local`), then runs `pnpm run build:cf` followed by `pnpm run deploy:cf`. Succeeded on the first attempt - new Version ID `41031959-7653-4102-97a8-06203b36d719`. Verified live: the homepage now renders the actual landing-page copy/sections, not the placeholder.

**Follow-up worth a ticket**: wire a CD step (GitHub Actions, on `push` to `main`, gated behind the same production-approval expectations) so `main` and the live Worker don't silently drift again.

## Migration state of the hosted project

The hosted database has **no `supabase_migrations` schema** (checked read-only on 2026-12-26), so no migration history exists there.

- Determine what is applied from the objects themselves, in the SQL Editor: for example `select to_regclass('public.tenant_mollie_accounts');`, `select proname from pg_proc where pronamespace = 'public'::regnamespace and proname = 'reset_disconnected_connect_account';`, or `information_schema.columns` for a new column. For a changed function body, read it with `pg_get_functiondef()`.
- Write a history row only if the table already exists:

```sql
do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name)
    values ('<version>', '<name>')
    on conflict (version) do nothing;
  end if;
end $$;
```

- **Do not use `supabase db push` against the hosted project** until a history has been established: it would re-run every migration.

## Stripe test-mode go-live on the deployed Worker (2026-09-13-2026-10-08)

First real end-to-end attempt of the Stripe Connect onboarding + Checkout flow against the deployed Worker and the hosted Supabase project. Test mode only; no costs incurred. Findings, in the order they surfaced:

1. **Production DB migration drift.** Every migration from `20260820090000` onward had never been applied to the hosted Supabase project, even though the matching app code was deployed (symptom: `23502` not-null violation on `payment_accounts.stripe_account_id`). Detected by probing representative tables via REST (200 vs 404) because the applied versions cannot be read there (see [Migration state of the hosted project](#migration-state-of-the-hosted-project)). Fixed by concatenating the 15 missing migrations (filename order) into one script and running it in the Supabase SQL Editor. **Follow-up**: add a CI/release-check step that compares the repo's migrations with the objects in the hosted project, so this cannot silently recur.
2. **Stripe SDK on Cloudflare Workers.** The Stripe Node SDK's default HTTP client uses Node's `https` module, unsupported in workerd; every call failed with "An error occurred with our connection to Stripe". Fixed (PR #151) by `httpClient: Stripe.createFetchHttpClient()` in `apps/web/src/lib/stripe/client.ts`. Same bug class as the `next` middleware `require()` patch and the `sharp` → `@cf-wasm/photon` swap.
3. **Secrets.** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` are Worker secrets (`wrangler secret put … ` via stdin, never as CLI args or in chat). Lesson: never transcribe a key from a screenshot - look-alike characters (`w`/`W`, `J`/`j`, `B`/`8`) produced an invalid key. Read it from the DOM text instead, then verify with `GET https://api.stripe.com/v1/balance` (expect `livemode: false`) before storing it.
4. **Accounts v1 support.** New Stripe platforms have `POST /v1/accounts` disabled by default ("Stripe no longer recommends Accounts v1…"). The app's Connect onboarding (ADR-0002, `type: "express"`) uses v1, so the Dashboard feature **Settings → Account features → "Support für Accounts v1"** was enabled for test mode (explicit user approval). **Follow-up worth a ticket**: evaluate migrating onboarding to the Accounts v2 API before any production activation.
5. **Idempotency-key replay.** `createExpressAccount` sends `Idempotency-Key: stripe-express-account:{tenantId}`. Stripe caches the response - including the _error_ - for that key for 24 h, so retries kept replaying the pre-toggle error after the toggle was fixed. Workaround used here: create the Express account directly with a different key and write its id into `payment_accounts.stripe_account_id` (SQL Editor). **Follow-up worth a ticket**: do not reuse a key whose cached outcome was an error (e.g. include an attempt counter, or only send the key when no prior attempt failed).
6. **Seed data trap.** The demo tenant's seeded `payment_accounts` row used a fake `acct_demo_seed_test` with `charges_enabled: true`, which made checkout fail generically instead of honestly. Removed on the hosted DB; do not seed fake Stripe account ids into any environment that has a real Stripe key.

Remaining manual step for the demo tenant: complete hosted Express onboarding in test mode (Stripe's "use test data" path), then verify `charges_enabled` via the `account.updated` Connect webhook before placing a test order with a Stripe test card.

## `NEXT_PUBLIC_APP_URL` must be set on the Worker (2026-10-09, issue #157)

The first end-to-end test payment on the live Worker succeeded at Stripe, but the redirect back pointed to `http://localhost:3000` (`ERR_CONNECTION_REFUSED`): `lib/payments/service.ts`, `app/account/payments/actions.ts` and `app/account/actions.ts` fall back to localhost when `NEXT_PUBLIC_APP_URL` is unset. The public base URL is now a plain (non-secret) `vars` entry in `apps/web/wrangler.jsonc`. When a custom domain replaces the `*.workers.dev` URL, update that value (and the Stripe Dashboard webhook endpoints) in the same change.

## Verification of the deployed Worker (2026-10-09, version `41fdbbc1`)

Live end-to-end test on `https://gastro-saas-web.gastro-saas-web.workers.dev` (Stripe **test mode** only, test card `4242 4242 4242 4242`, no real money): menu → add dish → checkout → Stripe Checkout → return to `/r/trattoria-da-mario/orders/<token>` → status "Bestellung eingegangen" (webhook confirmed the payment) → receipt link present (`/beleg`, ticket #153). The demo tenant's `payment_accounts` row points to a fully enabled Stripe **custom** test account (Express accounts cannot be pre-filled via API; production tenants use the Express onboarding of ADR-0002).

Accessibility: axe-core (WCAG 2 A/AA + best-practice) over `/`, `/login`, `/register`, `/r/<slug>`, `/cart`, `/checkout`, `/agb`, `/datenschutz`, `/impressum` at 390 px width in light and dark scheme: 0 violations after #160 (dark-mode accent contrast).

Open follow-ups: CD pipeline for the Worker, migration-drift check in `/release-check`, evaluate Accounts v2 before production, idempotency-key handling for failed Connect account creation, receipt order reference / `noindex` for token pages, issue #89 (Sentry), #83 (dark-mode tech debt).

## Scheduled purge of hashed visitor IPs (issue #164) - manual step on the hosted project

Migration `supabase/migrations/20260906170000_schedule_analytics_attempt_purge.sql` schedules `purge_stale_menu_view_attempts()` and `purge_stale_dish_engagement_attempts()` (35 days) daily at 03:15/03:25 UTC via Supabase pg_cron (free). It is a no-op where pg_cron is unavailable. The hosted project is not migrated automatically. **Order matters:** (a) `wrangler secret put IP_HASH_SECRET` (long random value, via stdin); (b) deploy this Worker build; (c) run the migration SQL in the Supabase SQL Editor and verify with `select jobname, schedule from cron.job;`. Steps (a) and (b) are met since 2026-12-26 (secret present on the Worker, live build contains #164), so (c) may run together with the pending migrations. Consequence of a missing secret in production: **all** `record_menu_view` / `record_dish_view(s)` / `record_add_to_cart_event` calls are skipped (view and add-to-cart statistics are silently lost; only a `console.warn` is emitted), not just the IP hash.

Runbook:

- Verify scheduled: `select jobname, schedule from cron.job;` (expect `purge-menu-view-attempts`, `purge-dish-engagement-attempts`).
- Verify runs: `select jobname, status, return_message, start_time from cron.job_run_details order by start_time desc limit 10;` - check after the first night and occasionally; a `failed` status means rows are not being purged.
- Rotating `IP_HASH_SECRET` resets rate-limit buckets and can double-count views inside the 1-day dedup window; no data migration needed.
- Until this is verified in production, privacy texts keep saying "vorgesehen" (see `docs/legal/cookie-inventory.md`).

## Apply migration 2026-11 on the hosted project (issue #205)

The hosted Supabase project is not migrated automatically. When to run it relative to the deploy is defined in one place, [Payment release order](#payment-release-order-issues-238-and-195): before the deploy.

1. Run `supabase/migrations/20261121090000_db_hardening_audit_2026_11.sql` once, as a single batch, in the Supabase SQL Editor. The file is additive and idempotent; its header contains the rollback note.
2. Do not use `supabase db push`; record a history row only as described in [Migration state of the hosted project](#migration-state-of-the-hosted-project).

Verification after running (only the two public guest RPCs may be listed, expected `get_public_legal_page` and `get_public_menu`):

```sql
select proname from pg_proc where pronamespace='public'::regnamespace and has_function_privilege('anon', oid, 'execute') order by 1;
```

After the migration the transitional fallback in `apps/web/src/lib/audit/record-menu-admin-audit-event.ts` is never reached (direct INSERT into `audit_logs` is denied for `authenticated`); it can be removed in a later cleanup once the hosted project is migrated. `export_tenant_data()` is now Owner-only (`tenant.data.delete`), matching the export route.

## State on main 2026-11-22

Summary of what `main` contains versus what is known to be applied on the hosted systems. Facts that could not be verified from the repository are marked as such.

**Code on `main` (not automatically deployed; no CD pipeline exists):** cookie consent v2 (#162, #163, #166), purge schedule migration and HMAC-salted IP hashes (#164), receipt (#153), online-first checkout (#152), new landing page (#196), audit hardening: security headers and webhook error handling (#204, PR #207) and database hardening (#205, PR #206). The last Worker deployment recorded in these docs is the 2026-10-09 verification (version `41fdbbc1`). Whether a later deploy happened is **unverified**: check with `wrangler deployments list` before assuming the live Worker contains the #204 changes. Open PRs on that date: #208 (performance cleanup).

**Manual steps still required on the hosted Supabase project (SQL Editor, never automatic):**

1. `20261121090000_db_hardening_audit_2026_11.sql` (#205). For the order relative to the deploy see "Payment release order" below. Run the whole file as one batch and run the anon-privilege verification query.
2. pg_cron schedule from `20260906170000_schedule_analytics_attempt_purge.sql` (#164, issue still open with `status:blocked-on-external`). Treated as **still pending**, not verified: check `select jobname, schedule from cron.job;`. Prerequisite order: `IP_HASH_SECRET` Worker secret, deploy, then the SQL.
3. Any migration between `20260820090000` and the latest that is missing on the hosted project: check the objects each file in `supabase/migrations` creates or changes (see [Migration state of the hosted project](#migration-state-of-the-hosted-project)).
4. `20261122090000_rate_limit_cart_scope.sql` (#210). For the order see "Payment release order" below. Until it is applied the new-cart limit fails open (logged) and carts keep working.

**Still open operationally:** CD pipeline for the Worker, Sentry (#89), migration-drift check in `/release-check`, Accounts v2 evaluation, `CLOUDFLARE_API_TOKEN` rotation, static CSP still contains `unsafe-inline` (nonce follow-up, see [code-health.md](../development/code-health.md)).

## Payment release order (issues #238 and #195)

One manual order for the hosted project. Run each file as a whole batch in the SQL Editor, in exactly this order.

- Skip a file only if its full effect is verified. Files 2, 7, 8 and 9 only replace existing functions, constraints or grants, so an existing object proves nothing: compare the definitions.
- **Never re-run an earlier file after a later one.** That would restore older definitions, even for files described as idempotent.
- Expected result: `true` for the first files, then only `false`. Continue with the first `false`. If a `false` comes before a `true`, stop and clarify first.
- The checks are markers: they prove a file only if it was run completely, as one batch. They return `true` once the file is applied (see also [Migration state of the hosted project](#migration-state-of-the-hosted-project)):

```sql
select
  to_regprocedure('public.record_audit_event(uuid,text,text,text,jsonb)') is not null as file_1,
  exists (select 1 from pg_constraint where conname = 'auth_rate_limit_attempts_scope_check'
          and pg_get_constraintdef(oid) like '%cart%') as file_2,
  exists (select 1 from information_schema.columns where table_schema = 'public'
          and table_name = 'payments' and column_name = 'charge_model') as file_3,
  to_regclass('public.tenant_mollie_accounts') is not null as file_4,
  to_regprocedure('public.apply_refund_status(uuid,text,text)') is not null as file_5,
  to_regprocedure('public.reset_disconnected_connect_account(uuid)') is not null as file_6,
  exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
          and proname = 'validate_order_status_event' and prosrc ilike '%for no key update%') as file_7,
  exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
          and proname = 'get_tenant_order_payment_statuses' and prosrc like '%review_refunded%') as file_8,
  exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
          and proname = 'reset_disconnected_connect_account' and prosrc like '%charge_model%')
    and not has_table_privilege('authenticated', 'public.payment_accounts', 'select') as file_9;
```

1. `20261121090000_db_hardening_audit_2026_11.sql`
2. `20261122090000_rate_limit_cart_scope.sql`
3. `20261226090000_stripe_direct_charges.sql`
4. `20261226100000_mollie_connect_paypal.sql`
5. `20261227090000_refund_lifecycle.sql`
6. `20261228090000_stripe_reconnect.sql` (#254)
7. `20261228100000_order_transition_lock.sql` (#246; works with the previously deployed code and with the new code)
8. `20261229090000_flagged_payment_visibility.sql` (#257; works with the previously deployed code, which shows the raw value `review` as payment label until the deploy)
9. `20261229100000_stripe_connect_followups.sql` (#258; works with the previously deployed code and with the new code)
10. Deploy the application.
11. Subscribe the Stripe endpoints to the events listed in [runbook-stripe-test-mode.md](runbook-stripe-test-mode.md) (test mode).

The previously deployed code runs on the new schema. The new code does **not** run on the old schema, so never deploy before the migrations.

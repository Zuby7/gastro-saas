-- ============================================================================
-- Reconnect a disconnected Stripe account (issue #252, #254, risk:payment)
-- ============================================================================
-- Additive and compatible with the previously deployed application code.
--
-- Stripe removes the platform's access on account.application.deauthorized, so
-- reconnecting means creating a new account. The reset function clears the old
-- reference and bumps `connection_generation`, which is part of the Stripe
-- idempotency key, so the old key can never replay the old account.
-- `account_request` keeps the parameters of an unfinished account creation so
-- that a retry sends the identical request under the same key.
--
-- Payments keep their original stripe_account_id. Late events for the old
-- account match no row and are ignored by apply_connect_account_snapshot() and
-- disconnect_connect_account().
--
-- Rollback for local/throwaway DBs:
--   drop function public.reset_disconnected_connect_account(uuid);
--   alter table public.payment_accounts
--     drop column connection_generation, drop column account_request;
-- ============================================================================

alter table public.payment_accounts
  add column connection_generation integer not null default 0
    check (connection_generation >= 0),
  add column account_request jsonb;

comment on column public.payment_accounts.connection_generation is
  'Number of reconnects after a disconnect. Part of the Stripe account creation idempotency key.';
comment on column public.payment_accounts.account_request is
  'Creation parameters (owner email, prefill) of an account that is not yet recorded. Null once stripe_account_id is set.';

create function public.reset_disconnected_connect_account(p_tenant_id uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with reset as (
    update public.payment_accounts
       set stripe_account_id = null,
           account_request = null,
           disconnected_at = null,
           last_event_at = null,
           status = 'pending',
           charges_enabled = false,
           payouts_enabled = false,
           requirements_summary = null,
           onboarding_started_at = now(),
           onboarding_completed_at = null,
           connection_generation = connection_generation + 1
     where tenant_id = p_tenant_id
       and disconnected_at is not null
    returning 1
  )
  select exists (select 1 from reset);
$$;

revoke all on function public.reset_disconnected_connect_account(uuid) from public, anon, authenticated;
grant execute on function public.reset_disconnected_connect_account(uuid) to service_role;

-- ============================================================================
-- Stripe Connect follow-ups (issue #258, risk:payment)
-- ============================================================================
-- Compatible with the previously deployed application code: it reads only
-- explicitly listed columns of payment_accounts (never account_request with a
-- member's session), and no signature changes.
--
-- 1. Reconnecting a disconnected account switches it to direct charges
--    (ADR-0005). payments.charge_model of earlier payments is unchanged.
-- 2. payment_accounts.account_request (owner login email, prefill) is no
--    longer readable by signed-in members. Columns added to this table later
--    need their own column grant.
--
-- Rollback for local/throwaway DBs: re-apply reset_disconnected_connect_account()
-- from 20261228090000 and guard_stripe_charge_model() from 20261226090000, then
--   grant select on public.payment_accounts to anon, authenticated;
-- ============================================================================

-- A connected account keeps its charge model. The only permitted change is the
-- reset of a disconnected account, which drops the old account reference.
create or replace function public.guard_stripe_charge_model()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.charge_model is distinct from old.charge_model then
      -- Nested: payments rows have no disconnected_at column.
      if tg_table_name = 'payment_accounts' then
        if old.disconnected_at is not null
           and new.disconnected_at is null
           and old.stripe_account_id is not null
           and new.stripe_account_id is null
           and new.charge_model = 'direct'
        then
          return new;
        end if;
      end if;
      raise exception 'Stripe charge model is immutable' using errcode = '23514';
    end if;
  elsif not exists (
    select 1 from public.payment_accounts a
    where a.tenant_id = new.tenant_id
      and a.stripe_account_id = new.stripe_account_id
      and a.charge_model = new.charge_model
  ) then
    raise exception 'Stripe charge model or account does not match tenant' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_stripe_charge_model() from public, anon, authenticated;

create or replace function public.reset_disconnected_connect_account(p_tenant_id uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with reset as (
    update public.payment_accounts
       set stripe_account_id = null,
           charge_model = 'direct',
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

-- Row access is still limited by the payments.read policy.
revoke select on public.payment_accounts from anon, authenticated;
grant select (
  tenant_id,
  stripe_account_id,
  charge_model,
  status,
  charges_enabled,
  payouts_enabled,
  requirements_summary,
  onboarding_started_at,
  onboarding_completed_at,
  disconnected_at,
  last_event_at,
  connection_generation,
  created_by_user_id,
  created_at,
  updated_at
) on public.payment_accounts to authenticated;

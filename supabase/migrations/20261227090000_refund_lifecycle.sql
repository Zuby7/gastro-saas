-- ============================================================================
-- Refund and account lifecycle (issue #238 / #195, ADR-0005, risk:payment)
-- ============================================================================
-- Compatible with the previously deployed application code: new columns have
-- defaults, no signature used by that code changes.
--
-- 1. Refunds that the provider accepted but has not completed stay 'pending'
--    (reservation held) with the provider refund id stored.
-- 2. Refunds issued directly at the provider (Stripe Dashboard) are recorded
--    with source = 'provider' and no actor.
-- 3. Controlled transitions: unconfirmed -> pending|succeeded|failed and
--    succeeded -> failed (Stripe can fail a refund after it succeeded).
-- 4. account.application.deauthorized marks the connected account as not
--    chargeable.
--
-- Rollback for local/throwaway DBs: drop the three new functions and the new
-- columns, then re-apply the previous definitions of finalize_refund,
-- guard_refunds_immutable_fields_change,
-- ensure_refund_matches_payment_and_within_limit,
-- apply_connect_account_snapshot and the refunds insert policy. Not safe once
-- provider-sourced rows exist.
-- ============================================================================

alter table public.refunds
  add column source text not null default 'app' check (source in ('app', 'provider'));
alter table public.refunds alter column actor_user_id drop not null;
alter table public.refunds
  add constraint refunds_actor_check check (source = 'provider' or actor_user_id is not null);

comment on column public.refunds.source is
  'app: issued by a member through this application (actor_user_id set). provider: issued directly at the payment provider and recorded from a verified event (no actor).';

alter table public.payment_accounts add column disconnected_at timestamptz;

comment on column public.payment_accounts.disconnected_at is
  'Set when Stripe reports account.application.deauthorized. A disconnected account never becomes chargeable again through status snapshots.';

-- The authenticated INSERT stays the pending reservation of an app refund.
drop policy if exists refunds_insert_payments_refund on public.refunds;
create policy refunds_insert_payments_refund
  on public.refunds
  for insert
  to authenticated
  with check (
    public.has_tenant_permission(tenant_id, 'payments.refund')
    and status = 'pending'
    and source = 'app'
    and stripe_refund_id is null
    and actor_user_id = auth.uid()
  );

-- ----------------------------------------------------------------------------
-- Insert guard: a provider-sourced row records money that has already moved,
-- so the paid-status, unconfirmed-block and amount checks do not apply to it.
-- ----------------------------------------------------------------------------
create or replace function public.ensure_refund_matches_payment_and_within_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment_tenant_id uuid;
  v_payment_order_id uuid;
  v_payment_amount_cents integer;
  v_payment_currency text;
  v_payment_status text;
  v_already_reserved_cents integer;
begin
  -- Row lock: serializes concurrent refund attempts against the SAME payment.
  select tenant_id, order_id, amount_cents, currency, status
    into v_payment_tenant_id, v_payment_order_id, v_payment_amount_cents, v_payment_currency, v_payment_status
    from public.payments
   where id = new.payment_id
     for update;

  if not found then
    raise exception 'refunds.payment_id must reference an existing payment' using errcode = 'invalid_parameter_value';
  end if;

  if v_payment_tenant_id <> new.tenant_id then
    raise exception 'refunds.tenant_id must match its payment''s tenant' using errcode = 'check_violation';
  end if;

  if v_payment_order_id <> new.order_id then
    raise exception 'refunds.order_id must match its payment''s order' using errcode = 'check_violation';
  end if;

  if new.currency <> v_payment_currency then
    raise exception 'refunds.currency must match its payment''s currency' using errcode = 'check_violation';
  end if;

  if new.source = 'provider' then
    return new;
  end if;

  if v_payment_status <> 'paid' then
    raise exception 'Only a payment with status ''paid'' can be refunded (current status: %)', v_payment_status
      using errcode = 'check_violation';
  end if;

  if exists (
    select 1 from public.refunds
     where payment_id = new.payment_id
       and status = 'unconfirmed'
  ) then
    raise exception
      'Payment % has an unconfirmed refund pending manual reconciliation; no further refund may be attempted until it is resolved',
      new.payment_id
      using errcode = 'check_violation', hint = 'unconfirmed_refund_exists';
  end if;

  select coalesce(sum(amount_cents), 0)
    into v_already_reserved_cents
    from public.refunds
   where payment_id = new.payment_id
     and status in ('pending', 'succeeded', 'unconfirmed');

  if v_already_reserved_cents + new.amount_cents > v_payment_amount_cents then
    raise exception
      'Refund amount % (already refunded/pending: %) would exceed the paid amount % for payment %',
      new.amount_cents, v_already_reserved_cents, v_payment_amount_cents, new.payment_id
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- Update guard: allowed status transitions.
-- ----------------------------------------------------------------------------
create or replace function public.guard_refunds_immutable_fields_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_role text := current_setting('role', true);
  v_is_app_facing_role boolean := v_caller_role in ('authenticated', 'anon', 'service_role');
begin
  if v_is_app_facing_role then
    if new.tenant_id is distinct from old.tenant_id
       or new.payment_id is distinct from old.payment_id
       or new.order_id is distinct from old.order_id
       or new.amount_cents is distinct from old.amount_cents
       or new.currency is distinct from old.currency
       or new.reason is distinct from old.reason
       or new.actor_user_id is distinct from old.actor_user_id
       or new.request_token is distinct from old.request_token
       or new.source is distinct from old.source
       or (old.stripe_refund_id is not null and new.stripe_refund_id is distinct from old.stripe_refund_id)
    then
      raise exception
        'refunds.tenant_id/payment_id/order_id/amount_cents/currency/reason/actor_user_id/request_token/source/stripe_refund_id are immutable once set'
        using errcode = 'insufficient_privilege';
    end if;

    if new.status is distinct from old.status and not (
      (old.status = 'pending' and new.status in ('succeeded', 'failed', 'unconfirmed'))
      or (old.status = 'unconfirmed' and new.status in ('pending', 'succeeded', 'failed'))
      or (old.status = 'succeeded' and new.status = 'failed')
      -- A row released as failed without ever being confirmed by the provider
      -- is revived if the provider later reports that refund.
      or (old.status = 'failed' and new.status in ('pending', 'succeeded')
          and old.stripe_refund_id is null and new.stripe_refund_id is not null)
    ) then
      raise exception 'refunds.status cannot change from % to %', old.status, new.status
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- finalize_refund: additionally allows resolving an 'unconfirmed' row.
-- ----------------------------------------------------------------------------
create or replace function public.finalize_refund(
  p_refund_id uuid,
  p_status text,
  p_stripe_refund_id text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated_id uuid;
begin
  if p_status not in ('succeeded', 'failed', 'unconfirmed') then
    raise exception 'finalize_refund: p_status must be one of succeeded, failed, unconfirmed (got %)', p_status
      using errcode = 'invalid_parameter_value';
  end if;

  update public.refunds
     set status = p_status,
         stripe_refund_id = coalesce(p_stripe_refund_id, stripe_refund_id)
   where id = p_refund_id
     and (status = 'pending' or (status = 'unconfirmed' and p_status in ('succeeded', 'failed')))
  returning id into v_updated_id;

  if v_updated_id is null then
    raise exception 'finalize_refund: refund % not found or not in an open status', p_refund_id
      using errcode = 'no_data_found';
  end if;
end;
$$;

revoke all on function public.finalize_refund(uuid, text, text) from public, anon, authenticated;
grant execute on function public.finalize_refund(uuid, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- apply_refund_status: idempotent, order-independent provider status update.
-- Returns false for a stale or repeated status.
-- ----------------------------------------------------------------------------
create function public.apply_refund_status(
  p_refund_id uuid,
  p_status text,
  p_provider_refund_id text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_provider_refund_id text;
  v_allowed boolean;
begin
  if p_status not in ('pending', 'succeeded', 'failed') or p_provider_refund_id is null then
    raise exception 'apply_refund_status: invalid status or missing provider refund id'
      using errcode = 'invalid_parameter_value';
  end if;

  select status, stripe_refund_id
    into v_status, v_provider_refund_id
    from public.refunds
   where id = p_refund_id
     for update;

  if not found then
    raise exception 'apply_refund_status: refund % not found', p_refund_id
      using errcode = 'no_data_found';
  end if;

  if v_provider_refund_id is not null and v_provider_refund_id <> p_provider_refund_id then
    raise exception 'apply_refund_status: provider refund id does not match refund %', p_refund_id
      using errcode = 'check_violation';
  end if;

  v_allowed := case v_status
    when 'pending' then p_status <> 'pending' or v_provider_refund_id is null
    when 'unconfirmed' then true
    when 'succeeded' then p_status = 'failed'
    else v_provider_refund_id is null and p_status in ('pending', 'succeeded')
  end;

  if not v_allowed then
    return false;
  end if;

  update public.refunds
     set status = p_status,
         stripe_refund_id = p_provider_refund_id
   where id = p_refund_id;

  return true;
end;
$$;

revoke all on function public.apply_refund_status(uuid, text, text) from public, anon, authenticated;
grant execute on function public.apply_refund_status(uuid, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- record_provider_refund: called for verified provider events. Matches the
-- app's own refund by provider refund id or metadata.refund_id (which also
-- covers an event arriving before the app stored the id), otherwise inserts a
-- provider-sourced row. Tenant and order always come from the payment.
-- ----------------------------------------------------------------------------
create function public.record_provider_refund(
  p_payment_id uuid,
  p_provider_refund_id text,
  p_amount_cents integer,
  p_currency text,
  p_status text,
  p_app_refund_id uuid
) returns table (refund_id uuid, changed boolean, created boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant_id uuid;
  v_order_id uuid;
  v_id uuid;
  v_existing_payment_id uuid;
begin
  if p_status not in ('pending', 'succeeded', 'failed') or p_provider_refund_id is null then
    raise exception 'record_provider_refund: invalid status or missing provider refund id'
      using errcode = 'invalid_parameter_value';
  end if;

  -- Same lock as the insert guard: serializes with app reservations and with
  -- concurrent deliveries for this payment.
  select p.tenant_id, p.order_id into v_tenant_id, v_order_id
    from public.payments p
   where p.id = p_payment_id
     for update;

  if not found then
    raise exception 'record_provider_refund: payment % not found', p_payment_id
      using errcode = 'no_data_found';
  end if;

  select r.id, r.payment_id into v_id, v_existing_payment_id
    from public.refunds r
   where r.stripe_refund_id = p_provider_refund_id;

  if v_id is not null and v_existing_payment_id <> p_payment_id then
    raise exception 'record_provider_refund: provider refund id belongs to another payment'
      using errcode = 'check_violation';
  end if;

  if v_id is null and p_app_refund_id is not null then
    select r.id into v_id
      from public.refunds r
     where r.id = p_app_refund_id
       and r.payment_id = p_payment_id
       and r.source = 'app'
       and r.stripe_refund_id is null
       and r.amount_cents = p_amount_cents
       and r.currency = p_currency;
  end if;

  if v_id is null then
    insert into public.refunds (
      tenant_id, payment_id, order_id, amount_cents, currency, reason,
      actor_user_id, stripe_refund_id, status, source
    ) values (
      v_tenant_id, p_payment_id, v_order_id, p_amount_cents, p_currency,
      'Direkt beim Zahlungsanbieter ausgelöst', null, p_provider_refund_id, p_status, 'provider'
    )
    returning id into v_id;
    return query select v_id, true, true;
    return;
  end if;

  return query select v_id, public.apply_refund_status(v_id, p_status, p_provider_refund_id), false;
end;
$$;

revoke all on function public.record_provider_refund(uuid, text, integer, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_provider_refund(uuid, text, integer, text, text, uuid) to service_role;

-- ----------------------------------------------------------------------------
-- Connected account disconnect.
-- ----------------------------------------------------------------------------
create function public.disconnect_connect_account(
  p_stripe_account_id text,
  p_event_at timestamptz
) returns setof uuid
language sql
security definer
set search_path = ''
as $$
  update public.payment_accounts
     set status = 'restricted',
         charges_enabled = false,
         payouts_enabled = false,
         requirements_summary = 'Die Verbindung wurde in Stripe getrennt.',
         disconnected_at = coalesce(disconnected_at, p_event_at),
         last_event_at = greatest(coalesce(last_event_at, p_event_at), p_event_at)
   where stripe_account_id = p_stripe_account_id
  returning tenant_id;
$$;

revoke all on function public.disconnect_connect_account(text, timestamptz) from public, anon, authenticated;
grant execute on function public.disconnect_connect_account(text, timestamptz) to service_role;

create or replace function public.apply_connect_account_snapshot(
  p_stripe_account_id text,
  p_event_at timestamptz,
  p_status text,
  p_charges_enabled boolean,
  p_payouts_enabled boolean,
  p_requirements_summary text
) returns void
language sql
security definer
set search_path = ''
as $$
  update public.payment_accounts
     set status = p_status,
         charges_enabled = p_charges_enabled,
         payouts_enabled = p_payouts_enabled,
         requirements_summary = p_requirements_summary,
         onboarding_completed_at = case
           when p_status = 'enabled' then coalesce(onboarding_completed_at, p_event_at)
           else onboarding_completed_at
         end,
         last_event_at = p_event_at
   where stripe_account_id = p_stripe_account_id
     and disconnected_at is null
     and (last_event_at is null or p_event_at >= last_event_at);
$$;

revoke all on function public.apply_connect_account_snapshot(text, timestamptz, text, boolean, boolean, text) from public, anon, authenticated;
grant execute on function public.apply_connect_account_snapshot(text, timestamptz, text, boolean, boolean, text) to service_role;

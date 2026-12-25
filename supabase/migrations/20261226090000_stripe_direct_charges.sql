-- #238: keep old rows (including unfinished Express provisioning) and old
-- app versions on destination charges. New code opts in at provisioning.
alter table public.payment_accounts
  add column charge_model text not null default 'destination'
    check (charge_model in ('destination', 'direct'));
alter table public.payments
  add column charge_model text not null default 'destination'
    check (charge_model in ('destination', 'direct'));

comment on table public.payment_accounts is
  'One server-provisioned Stripe account per restaurant. A null account id means onboarding is in progress.';
comment on column public.payments.charge_model is
  'Immutable Stripe API scope at checkout: destination (platform) or direct (stripe_account_id).';

-- Existing tenant RLS, grants and ensure_payment_matches_order still apply.
-- Validate at insert only: historical refunds must retain their original scope.
create function public.guard_stripe_charge_model()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.charge_model is distinct from old.charge_model then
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

create trigger payment_accounts_guard_charge_model
  before update on public.payment_accounts
  for each row execute function public.guard_stripe_charge_model();
create trigger payments_guard_charge_model
  before insert or update on public.payments
  for each row execute function public.guard_stripe_charge_model();

-- Rollback: only before direct provisioning. Drop both triggers, the function
-- and the two columns. Once in use, keep the snapshots and roll forward.

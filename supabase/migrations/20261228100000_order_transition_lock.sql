-- ============================================================================
-- Serialize order status transitions (issue #246, risk:payment)
-- ============================================================================
-- validate_order_status_event() read orders.status without a row lock, so two
-- overlapping transactions (webhook, timeout sweep, staff) could both pass
-- validation and the later commit silently won: an order could end up
-- 'cancelled' although its payment had just been booked as 'paid'.
--
-- 1. The trigger now locks the order row before it reads anything. A second
--    transition of the same order waits, then sees the committed status and is
--    rejected with check_violation.
--
-- LOCK ORDER (every path must follow it): orders row -> payments row ->
-- refunds rows. A transaction holding a payments row must never request an
-- order lock that conflicts with FOR KEY SHARE holders or waits on a status
-- transition.
--
-- The trigger uses FOR NO KEY UPDATE, deliberately not the stronger
-- FOR UPDATE: transitions still exclude each other (and FOR UPDATE), but the
-- foreign key checks of inserts into refunds/payments (FOR KEY SHARE on the
-- order) are not blocked. That matters because record_provider_refund() and
-- ensure_refund_matches_payment_and_within_limit() lock the payments row first
-- and then insert a refund referencing the order. With FOR UPDATE this would
-- deadlock against mark_order_received_and_paid() (order, then payment).
--
-- Paths checked:
--   mark_order_received_and_paid  order (this trigger) -> payment (update)
--   transition_order_status       order (own FOR UPDATE), no payment lock
--   sweep_stale_awaiting_payment  orders (FOR UPDATE SKIP LOCKED), no payment
--                                 lock, never waits for an order
--   webhook cancellation insert   order (this trigger), payment is updated in
--                                 a separate transaction
--   refund paths                  payment -> FK KEY SHARE on the order only
--
-- 2. Flagged payments now carry their payment intent id (#252), so a refund
--    issued in the Stripe Dashboard is recorded for them. Such a payment never
--    counted as revenue, so its refund must not reduce revenue either: both
--    analytics functions subtract refunds of 'paid' payments only.
--
-- Signatures and grants are unchanged; the code deployed before this migration
-- keeps working.
--
-- Rollback: re-apply validate_order_status_event() from 20260804090000,
-- compute_period_order_stats() from 20260818110000 and
-- get_analytics_dashboard_summary() from 20260906140000.
-- ============================================================================

create or replace function public.validate_order_status_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current_status text;
  v_has_prior_event boolean;
begin
  -- Must stay the first statement: everything read below has to be read after
  -- a concurrent transition of this order has committed.
  select status into v_current_status
    from public.orders
   where id = new.order_id
     for no key update;

  select exists(
    select 1 from public.order_status_events where order_id = new.order_id
  ) into v_has_prior_event;

  -- orders.status carries a NOT NULL default ('awaiting_payment'), so the
  -- first event of an order is recognised by "no prior event exists" and must
  -- have from_status = null.
  if not v_has_prior_event then
    if new.from_status is not null then
      raise exception 'order_status_events.from_status (%) must be null for an order''s first event',
        new.from_status
        using errcode = 'check_violation';
    end if;
  else
    if new.from_status is distinct from v_current_status then
      raise exception 'order_status_events.from_status (%) does not match the order''s actual current status (%)',
        coalesce(new.from_status, '(null)'), coalesce(v_current_status, '(null)')
        using errcode = 'check_violation';
    end if;
  end if;

  if not public.is_valid_order_status_transition(new.from_status, new.to_status) then
    raise exception 'Invalid order status transition: % -> %', coalesce(new.from_status, '(new order)'), new.to_status
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create or replace function public.compute_period_order_stats(
  p_tenant_id uuid,
  p_start timestamptz,
  p_end timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_gross_revenue_cents bigint;
  v_paid_orders_count integer;
  v_refunds_cents bigint;
begin
  select coalesce(sum(amount_cents), 0), count(*)
    into v_gross_revenue_cents, v_paid_orders_count
    from public.payments
   where tenant_id = p_tenant_id
     and status = 'paid'
     and created_at >= p_start
     and created_at < p_end;

  select coalesce(sum(r.amount_cents), 0)
    into v_refunds_cents
    from public.refunds r
    join public.payments p on p.id = r.payment_id
   where r.tenant_id = p_tenant_id
     and r.status = 'succeeded'
     and p.status = 'paid'
     and p.created_at >= p_start
     and p.created_at < p_end;

  return jsonb_build_object(
    'grossRevenueCents', v_gross_revenue_cents,
    'refundsCents', v_refunds_cents,
    'netRevenueCents', v_gross_revenue_cents - v_refunds_cents,
    'paidOrdersCount', v_paid_orders_count
  );
end;
$$;

create or replace function public.get_analytics_dashboard_summary(
  p_tenant_id uuid,
  p_as_of timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_timezone text;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_local_date date;
  v_gross_revenue_cents bigint;
  v_paid_orders_count integer;
  v_refunds_cents bigint;
  v_open_orders_count integer;
  v_payment_failures_count integer;
  v_currency text;
  v_manual_sales_units integer;
  v_manual_sales_estimated_revenue_cents bigint;
begin
  -- Authorization: this function IS the enforcement point (see migration
  -- header) -- raises insufficient_privilege for any caller lacking
  -- analytics.read in p_tenant_id, and for an unauthenticated caller.
  perform public.require_tenant_permission(p_tenant_id, 'analytics.read');

  select rp.timezone into v_timezone
    from public.restaurant_profiles rp
   where rp.tenant_id = p_tenant_id;

  v_timezone := coalesce(v_timezone, 'Europe/Berlin');

  -- Calendar-day arithmetic must happen on the LOCAL (timezone-naive) wall
  -- clock timestamp before converting back to timestamptz. Adding
  -- `interval '1 day'` directly to a timestamptz instead resolves in the
  -- *session* TimeZone (UTC on Supabase) and is therefore always exactly
  -- 24h -- wrong on DST-transition days, which are 23h (spring-forward) or
  -- 25h (fall-back) in local wall-clock time.
  v_day_start := date_trunc('day', p_as_of at time zone v_timezone) at time zone v_timezone;
  v_day_end := (date_trunc('day', p_as_of at time zone v_timezone) + interval '1 day') at time zone v_timezone;
  v_local_date := date_trunc('day', p_as_of at time zone v_timezone)::date;

  select coalesce(sum(amount_cents), 0), count(*)
    into v_gross_revenue_cents, v_paid_orders_count
    from public.payments
   where tenant_id = p_tenant_id
     and status = 'paid'
     and created_at >= v_day_start
     and created_at < v_day_end;

  select coalesce(sum(r.amount_cents), 0)
    into v_refunds_cents
    from public.refunds r
    join public.payments p on p.id = r.payment_id
   where r.tenant_id = p_tenant_id
     and r.status = 'succeeded'
     and p.status = 'paid'
     and p.created_at >= v_day_start
     and p.created_at < v_day_end;

  select count(*)
    into v_open_orders_count
    from public.orders
   where tenant_id = p_tenant_id
     and status in ('received', 'accepted', 'preparing', 'ready');

  select count(*)
    into v_payment_failures_count
    from public.payments
   where tenant_id = p_tenant_id
     and status in ('failed', 'flagged_for_review')
     and created_at >= v_day_start
     and created_at < v_day_end;

  select currency into v_currency
    from public.payments
   where tenant_id = p_tenant_id
   order by created_at desc
   limit 1;

  v_currency := coalesce(v_currency, 'EUR');

  -- Manual sales entries (ticket #58): "today" for a manual entry means its
  -- own `sale_date` (a plain, timezone-naive calendar date the staff member
  -- entered) equals the tenant's local calendar date for p_as_of -- entirely
  -- separate from the payments-derived figures above, never summed into
  -- them. Revenue here is an ESTIMATE (current dish price_cents * quantity,
  -- a dish with no fixed price contributes 0 -- honestly, not fabricated),
  -- since a manual entry never went through real checkout pricing.
  select coalesce(sum(mse.quantity), 0),
         coalesce(sum(mse.quantity * coalesce(d.price_cents, 0)), 0)
    into v_manual_sales_units, v_manual_sales_estimated_revenue_cents
    from public.manual_sales_entries mse
    join public.dishes d on d.id = mse.dish_id and d.tenant_id = mse.tenant_id
   where mse.tenant_id = p_tenant_id
     and mse.sale_date = v_local_date;

  return jsonb_build_object(
    'timezone', v_timezone,
    'dayStart', v_day_start,
    'dayEnd', v_day_end,
    'currency', v_currency,
    'grossRevenueTodayCents', v_gross_revenue_cents,
    'refundsTodayCents', v_refunds_cents,
    'netRevenueTodayCents', v_gross_revenue_cents - v_refunds_cents,
    'paidOrdersTodayCount', v_paid_orders_count,
    'avgOrderValueCents',
      case when v_paid_orders_count > 0
        then round(v_gross_revenue_cents::numeric / v_paid_orders_count)
        else null
      end,
    'openOrdersCount', v_open_orders_count,
    'paymentFailuresTodayCount', v_payment_failures_count,
    'manualSalesTodayUnits', v_manual_sales_units,
    'manualSalesTodayEstimatedRevenueCents', v_manual_sales_estimated_revenue_cents
  );
end;
$$;

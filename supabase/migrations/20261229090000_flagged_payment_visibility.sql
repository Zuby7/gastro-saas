-- ============================================================================
-- Flagged payments are visible, and never confirm an order (issue #257,
-- risk:payment)
-- ============================================================================
-- 1. get_tenant_order_payment_statuses() reported a 'flagged_for_review'
--    payment as 'paid'. It now returns 'review', 'review_partially_refunded'
--    or 'review_refunded'. A flagged payment that still holds money wins over
--    any other payment of the order (a double payment must not hide behind
--    the good one), a 'paid' payment wins over a fully refunded flagged one,
--    otherwise the newest payment decides as before.
--
-- 2. mark_order_received_and_paid() set the order to 'received' even when its
--    payment update matched no row (for example a flagged payment). It now
--    returns false and changes nothing unless the payment is 'pending'.
--    Lock order is unchanged: orders row, then payments row. Both locks are
--    NO KEY UPDATE so that foreign key checks of refund inserts stay unblocked
--    (see 20261228100000).
--
-- Signatures and grants are unchanged (create or replace keeps the ACL). Code
-- deployed before this migration keeps working: it shows the raw value
-- 'review' as label, and treats a declined confirmation of a still waiting
-- order as retryable.
--
-- Rollback: re-apply mark_order_received_and_paid() from 20260816110000 and
-- get_tenant_order_payment_statuses() from 20260817090000.
-- ============================================================================

create or replace function public.get_tenant_order_payment_statuses(
  p_tenant_id uuid,
  p_order_ids uuid[]
)
returns table (order_id uuid, payment_status text)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  perform public.require_tenant_permission(p_tenant_id, 'orders.read');

  return query
    select o.id as order_id,
      case
        when chosen.status is null then 'unpaid'
        when chosen.status = 'pending' then 'processing'
        when chosen.status = 'failed' then 'failed'
        when chosen.status = 'cancelled' then 'unpaid'
        when chosen.status = 'flagged_for_review' then
          case
            when chosen.refunded_cents >= chosen.amount_cents then 'review_refunded'
            when chosen.refunded_cents > 0 then 'review_partially_refunded'
            else 'review'
          end
        when chosen.refunded_cents >= chosen.amount_cents then 'refunded'
        when chosen.refunded_cents > 0 then 'partially_refunded'
        else 'paid'
      end as payment_status
      from public.orders o
      left join lateral (
        select p.status, p.amount_cents, refunded.amount_cents as refunded_cents
          from public.payments p
          cross join lateral (
            select coalesce(sum(r.amount_cents), 0)::int as amount_cents
              from public.refunds r
             where r.payment_id = p.id
               and r.tenant_id = p_tenant_id
               and r.status = 'succeeded'
          ) refunded
         where p.order_id = o.id
           and p.tenant_id = p_tenant_id
         order by
           case
             when p.status = 'flagged_for_review' and refunded.amount_cents < p.amount_cents then 0
             when p.status = 'paid' then 1
             when p.status = 'flagged_for_review' then 2
             else 3
           end,
           p.created_at desc,
           p.id desc
         limit 1
      ) chosen on true
     where o.tenant_id = p_tenant_id
       and o.id = any (p_order_ids);
end;
$$;

comment on function public.get_tenant_order_payment_statuses(uuid, uuid[]) is
  'Narrow orders.read-gated payment-status label per order (unpaid/processing/paid/partially_refunded/refunded/failed/review/review_partially_refunded/review_refunded) for the staff order dashboard. Returns no amounts, provider ids or refund reasons.';

create or replace function public.mark_order_received_and_paid(
  p_tenant_id uuid,
  p_order_id uuid,
  p_payment_id uuid,
  p_stripe_payment_intent_id text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Lock order: orders row first, then payments row.
  perform 1
     from public.orders
    where id = p_order_id
      and tenant_id = p_tenant_id
      for no key update;

  -- After waiting for a concurrent writer, the status is evaluated again on
  -- the committed row. Anything but 'pending' declines the confirmation.
  perform 1
     from public.payments
    where id = p_payment_id
      and tenant_id = p_tenant_id
      and order_id = p_order_id
      and status = 'pending'
      for no key update;

  if not found then
    return false;
  end if;

  -- Own exception scope: only a rejected status transition is the graceful
  -- "order already moved on" case. A check_violation of the payments update
  -- below must propagate.
  begin
    insert into public.order_status_events (tenant_id, order_id, from_status, to_status)
    values (p_tenant_id, p_order_id, 'awaiting_payment', 'received');
  exception
    when check_violation then
      return false;
  end;

  update public.payments
     set status = 'paid',
         stripe_payment_intent_id = coalesce(p_stripe_payment_intent_id, stripe_payment_intent_id)
   where id = p_payment_id
     and tenant_id = p_tenant_id
     and order_id = p_order_id
     and status = 'pending';

  return true;
end;
$$;

comment on function public.mark_order_received_and_paid(uuid, uuid, uuid, text) is
  'Atomically transitions an order to received and its pending payment to paid (issues #90, #257). Returns false and changes nothing if the payment is not pending or the order already moved on. Other failures propagate.';

-- ============================================================================
-- Rate-limit scope for creating guest carts (issue #210)
-- ============================================================================
-- Adds 'cart' to the allowed scopes of `auth_rate_limit_attempts`, so the
-- per-IP limit on NEW guest carts does not share a bucket with checkout.
-- The CHECK constraint is the only place that validates the scope:
-- `reserve_auth_rate_limit_attempt()` passes p_scope straight to the insert.
--
-- Additive only. The app may be deployed before this migration is applied: the
-- insert then fails the old constraint and the rate-limit store fails open
-- (logged), so carts keep working.
--
-- Rollback for local/throwaway DBs:
--   delete from auth_rate_limit_attempts where scope = 'cart';
--   alter table auth_rate_limit_attempts drop constraint if exists auth_rate_limit_attempts_scope_check;
--   alter table auth_rate_limit_attempts
--     add constraint auth_rate_limit_attempts_scope_check check (scope in ('login', 'register', 'checkout', 'invite', 'rating'));
-- ============================================================================

alter table auth_rate_limit_attempts drop constraint if exists auth_rate_limit_attempts_scope_check;
alter table auth_rate_limit_attempts
  add constraint auth_rate_limit_attempts_scope_check check (scope in ('login', 'register', 'checkout', 'invite', 'rating', 'cart'));

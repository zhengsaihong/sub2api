CREATE SCHEMA IF NOT EXISTS meter_portal;
REVOKE ALL ON SCHEMA meter_portal FROM PUBLIC;
CREATE TABLE IF NOT EXISTS meter_portal.account_snapshots (
  account_id bigint PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  five_used double precision CHECK (five_used BETWEEN 0 AND 100),
  week_used double precision CHECK (week_used BETWEEN 0 AND 100),
  five_reset timestamptz,
  week_reset timestamptz,
  observed_at timestamptz,
  last_attempt_at timestamptz NOT NULL,
  last_error text
);
ALTER TABLE meter_portal.account_snapshots ADD COLUMN IF NOT EXISTS reset_credits jsonb;
ALTER TABLE meter_portal.account_snapshots ADD COLUMN IF NOT EXISTS reset_credits_observed_at timestamptz;
ALTER TABLE meter_portal.account_snapshots ADD COLUMN IF NOT EXISTS reported_windows jsonb;
REVOKE ALL ON TABLE meter_portal.account_snapshots FROM PUBLIC, meter_portal;
CREATE OR REPLACE FUNCTION meter_portal.lookup_pool(key_digest text) RETURNS json
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
WITH selected AS (
  SELECT k.group_id, k.user_id, g.platform, g.status,
    g.model_routing_enabled, g.fallback_group_id, g.fallback_group_id_on_invalid_request
  FROM public.api_keys k JOIN public.users u ON u.id=k.user_id JOIN public.groups g ON g.id=k.group_id
  WHERE encode(sha256(convert_to(k.key, 'UTF8')), 'hex')=key_digest
    AND key_digest ~ '^[0-9a-f]{64}$'
    AND k.deleted_at IS NULL AND u.deleted_at IS NULL AND g.deleted_at IS NULL
    AND k.status IN ('active','quota_exhausted','expired') AND u.status='active'
), members AS (
  SELECT a.id, a.status, a.schedulable, a.rate_limit_reset_at, a.overload_until,
    a.temp_unschedulable_until, a.expires_at, a.auto_pause_on_expired,
    a.parent_account_id, a.platform, a.type,
    CASE WHEN identity.email IS NULL THEN '账号 '||a.id ELSE
      CASE WHEN length(split_part(identity.email,'@',1))>4
        THEN left(split_part(identity.email,'@',1),2)||'•••'||right(split_part(identity.email,'@',1),2)
        WHEN length(split_part(identity.email,'@',1))>2
        THEN left(split_part(identity.email,'@',1),1)||'•••'||right(split_part(identity.email,'@',1),1)
        WHEN length(split_part(identity.email,'@',1))=2
        THEN left(split_part(identity.email,'@',1),1)||'•••' ELSE '•••' END
      ||'@'||split_part(identity.email,'@',2)||' · '||a.id END AS account_label,
    -- Native reset results can arrive before the collector stores its next row.
    -- A confirmed lower count caps the display; it never creates known credits.
    CASE WHEN native_reset.declared_count=0 OR reset.declared_count=0 THEN 0
      WHEN reset.declared_count>0 AND reset_valid.available_count>0
      THEN least(reset.declared_count,reset_valid.available_count,native_reset.declared_count) END AS reset_count,
    to_json(s.reset_credits_observed_at)#>>'{}' AS reset_count_observed_at,
    CASE WHEN source.use_snapshot THEN to_jsonb(s.five_used) ELSE a.extra->'codex_5h_used_percent' END AS five_used,
    CASE WHEN source.use_snapshot THEN to_jsonb(s.week_used) ELSE a.extra->'codex_7d_used_percent' END AS week_used,
    CASE WHEN source.use_snapshot THEN to_json(s.five_reset)#>>'{}' ELSE a.extra->>'codex_5h_reset_at' END AS five_reset,
    CASE WHEN source.use_snapshot THEN to_json(s.week_reset)#>>'{}' ELSE a.extra->>'codex_7d_reset_at' END AS week_reset,
    CASE WHEN source.use_snapshot THEN NULL ELSE a.extra->'codex_5h_reset_after_seconds' END AS five_reset_after,
    CASE WHEN source.use_snapshot THEN NULL ELSE a.extra->'codex_7d_reset_after_seconds' END AS week_reset_after,
    CASE WHEN source.use_snapshot THEN s.reported_windows ELSE native_windows.reported_windows END AS reported_windows,
    CASE WHEN source.use_snapshot THEN to_json(s.observed_at)#>>'{}' ELSE a.extra->>'codex_usage_updated_at' END AS observed_at,
    CASE WHEN s.last_error IS NOT NULL AND (CASE WHEN source.use_snapshot
      THEN s.observed_at IS NULL OR s.last_attempt_at>s.observed_at
      ELSE native.observed_at IS NULL OR s.last_attempt_at>native.observed_at END)
      THEN s.last_error END AS sync_error,
    to_json(s.last_attempt_at)#>>'{}' AS last_attempt_at
  FROM public.accounts a
  LEFT JOIN meter_portal.account_snapshots s ON s.account_id=a.id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN a.extra->>'email' ~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
      THEN a.extra->>'email'
      WHEN a.name ~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
      THEN a.name END AS email
  ) identity
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_typeof(a.extra->'codex_reset_credit_snapshot'->'available_count')='number'
      AND a.extra->'codex_reset_credit_snapshot'->>'available_count' ~ '^[0-9]{1,4}$'
      THEN (a.extra->'codex_reset_credit_snapshot'->>'available_count')::integer END AS declared_count
  ) native_reset
  CROSS JOIN LATERAL (
    SELECT CASE WHEN s.reset_credits_observed_at IS NOT NULL THEN s.reset_credits
      ELSE a.extra->'codex_reset_credit_snapshot' END AS snapshot
  ) reset_source
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_typeof(reset_source.snapshot->'available_count')='number'
      AND reset_source.snapshot->>'available_count' ~ '^[0-9]{1,4}$'
      THEN (reset_source.snapshot->>'available_count')::integer END AS declared_count
  ) reset
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS available_count FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(reset_source.snapshot->'credits')='array'
        THEN reset_source.snapshot->'credits' ELSE '[]'::jsonb END) credit
    WHERE CASE WHEN credit->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      AND pg_input_is_valid(credit->>'expires_at','timestamp with time zone')
      THEN (credit->>'expires_at')::timestamptz>now() ELSE false END
  ) reset_valid
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(a.extra->>'codex_usage_updated_at', 'timestamp with time zone')
      THEN (a.extra->>'codex_usage_updated_at')::timestamptz END AS observed_at
  ) native
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_typeof(a.extra->'codex_primary_window_minutes')='number'
      THEN (a.extra->>'codex_primary_window_minutes')::numeric END AS primary_minutes,
      CASE WHEN jsonb_typeof(a.extra->'codex_secondary_window_minutes')='number'
      THEN (a.extra->>'codex_secondary_window_minutes')::numeric END AS secondary_minutes
  ) native_window_values
  CROSS JOIN LATERAL (
    SELECT CASE WHEN primary_minutes BETWEEN 0 AND 525600 AND secondary_minutes BETWEEN 0 AND 525600
      AND trunc(primary_minutes)=primary_minutes AND trunc(secondary_minutes)=secondary_minutes
      AND (primary_minutes>0 OR secondary_minutes>0)
      THEN (SELECT jsonb_agg(window_seconds ORDER BY window_seconds) FROM (
        SELECT DISTINCT (minutes*60)::integer AS window_seconds
        FROM (VALUES (primary_minutes),(secondary_minutes)) minute_values(minutes) WHERE minutes>0
      ) durations) END AS reported_windows
  ) native_windows
  CROSS JOIN LATERAL (
    -- Response headers can describe a different quota (for example a day).
    -- Their global timestamp must not replace a complete usage observation
    -- with different periods or normalized values carrying different units.
    SELECT s.observed_at IS NOT NULL AND (native.observed_at IS NULL OR s.observed_at>=native.observed_at
      OR s.reported_windows IS DISTINCT FROM native_windows.reported_windows
      OR (s.reported_windows @> '[18000]'::jsonb
        AND a.extra->'codex_5h_window_minutes' IS DISTINCT FROM '300'::jsonb)
      OR (s.reported_windows @> '[604800]'::jsonb
        AND a.extra->'codex_7d_window_minutes' IS DISTINCT FROM '10080'::jsonb)) AS use_snapshot
  ) source
  WHERE a.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM public.account_groups ag WHERE ag.account_id=a.id
      AND ag.group_id IN (SELECT group_id FROM selected))
), guard AS (
  SELECT (SELECT count(*) FROM selected)=1
    AND EXISTS(SELECT 1 FROM selected WHERE platform='openai' AND status='active'
      AND NOT model_routing_enabled AND fallback_group_id IS NULL AND fallback_group_id_on_invalid_request IS NULL)
    AND NOT EXISTS(SELECT 1 FROM members WHERE platform<>'openai' OR type<>'oauth' OR parent_account_id IS NOT NULL) AS allowed
)
SELECT json_build_object('allowed',allowed,'accounts',CASE WHEN allowed
  THEN (SELECT coalesce(json_agg(row_to_json(m) ORDER BY m.id),'[]'::json) FROM members m)
  ELSE '[]'::json END) FROM guard;
$function$;
REVOKE ALL ON FUNCTION meter_portal.lookup_pool(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA meter_portal TO meter_portal;
GRANT EXECUTE ON FUNCTION meter_portal.lookup_pool(text) TO meter_portal;

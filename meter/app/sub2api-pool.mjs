import { createHash } from 'node:crypto';
import { normalizeAccountSyncError } from './account-pool.mjs';
import { normalizeSub2ApiUsageStats, usageDateRange } from './usage-stats.mjs';
import { spawn } from 'node:child_process';
import { isIP } from 'node:net';

const LIMIT = 1_048_576;
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
const failure = (status) => reply(status, { error: { code: 'POOL_SOURCE_UNAVAILABLE' } });
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function endpoint(value, root = false) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash
    || !['https:', 'http:'].includes(url.protocol)
    || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    || (root && !['/', '/v1', '/v1/'].includes(url.pathname))) {
    throw new TypeError('Sub2API endpoints require HTTPS and must not contain credentials or query parameters.');
  }
  return url;
}

async function limitedJson(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response');
  const chunks = [];
  let size = 0;
  const abort = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) throw new Error('Response too large');
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
  }
}

function billingAuthentication(value) {
  // Go serializes observed_at as RFC3339Nano; retain its full valid 1–9 digit range.
  const observedAt = typeof value?.observed_at === 'string'
    ? value.observed_at.replace(/(\.\d{6})\d{1,3}(?=Z|[+-])/, '$1') : null;
  return record(value) && value.object === 'sub2api.key_billing'
    && value.schema_version === 1 && value.billing_scope === 'token'
    && instant(observedAt) !== null;
}

function optionalUsageRequest(fetchImpl, url, auth, parentSignal, timeoutMs) {
  const controller = new AbortController();
  let resolveAborted;
  const aborted = new Promise((resolve) => { resolveAborted = resolve; });
  const cancel = () => { controller.abort(); resolveAborted(null); };
  parentSignal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  if (parentSignal.aborted) cancel();
  const read = async () => {
    controller.signal.throwIfAborted();
    const response = await fetchImpl(url, { method: 'GET',
      headers: { Authorization: auth, Accept: 'application/json' },
      signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const usage = await limitedJson(response, controller.signal);
    return record(usage) && usage.isValid === true && ['unrestricted', 'quota_limited'].includes(usage.mode)
      ? usage : null;
  };
  const result = Promise.race([read().catch(() => null), aborted]).finally(() => {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', cancel);
    controller.abort();
  });
  return { result, cancel };
}

function querySql(key, transport) {
  // Only the digest enters SQL; the customer's bearer credential stays in memory.
  const digest = createHash('sha256').update(key, 'utf8').digest('hex');
  if (transport === 'postgres') return `BEGIN READ ONLY;
SET LOCAL statement_timeout = '12000ms';
SELECT meter_portal.lookup_pool('${digest}');
ROLLBACK;
`;
  return `BEGIN READ ONLY;
SET LOCAL statement_timeout = '12000ms';
WITH selected AS (
  SELECT k.group_id, k.user_id, g.platform, g.status,
    g.model_routing_enabled, g.fallback_group_id, g.fallback_group_id_on_invalid_request
  FROM api_keys k JOIN users u ON u.id=k.user_id JOIN groups g ON g.id=k.group_id
  WHERE encode(sha256(convert_to(k.key, 'UTF8')), 'hex')='${digest}'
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
  FROM accounts a
  LEFT JOIN meter_portal.account_snapshots s ON s.account_id=a.id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN a.extra->>'email' ~ '^[A-Za-z0-9.!#$%&''*+/=?^_\`{|}~-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$'
      THEN a.extra->>'email'
      WHEN a.name ~ '^[A-Za-z0-9.!#$%&''*+/=?^_\`{|}~-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$'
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
    WHERE CASE WHEN credit->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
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
    SELECT 1 FROM account_groups ag WHERE ag.account_id=a.id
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
ROLLBACK;
`;
}

function databaseQuery(config, key, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Aborted'));
    let binary;
    let args;
    const spawnOptions = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false };
    if (config.transport === 'postgres') {
      binary = config.psqlBinary;
      args = ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '--no-password'];
      spawnOptions.env = { ...process.env, PGHOST: config.pgHost, PGPORT: String(config.pgPort),
        PGDATABASE: config.pgDatabase, PGUSER: config.pgUser, PGPASSFILE: config.pgPassFile,
        PGCONNECT_TIMEOUT: '10' };
      // Keep inherited libpq service settings from overriding this connection.
      for (const name of ['PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR']) delete spawnOptions.env[name];
    } else {
      binary = config.sshBinary;
      const command = `sudo -n docker exec -i ${config.container} sh -c 'exec psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`;
      args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${config.knownHosts}`, '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
        '-o', 'IdentitiesOnly=yes', '-i', config.identityFile,
        `${config.user}@${config.host}`, command];
    }
    const child = config.spawnImpl(binary, args, spawnOptions);
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const stop = () => { try { child.kill(); } catch {} };
    const abort = () => { stop(); finish(new Error('Aborted')); };
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => finish(new Error('Database query unavailable')));
    child.stdin.on('error', () => { stop(); finish(new Error('Database input failed')); });
    child.stderr.on('data', () => {});
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > LIMIT) { stop(); finish(new Error('Response too large')); return; }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (code !== 0) return finish(new Error('Database query failed'));
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8').trim())); }
      catch { finish(new Error('Invalid query response')); }
    });
    child.stdin.end(querySql(key, config.transport));
    if (signal.aborted) abort();
  });
}

function instant(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const calendar = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(calendar.valueOf()) || calendar.toISOString().slice(0, 10) !== match[1]) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function reportedWindows(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2
    || value.some((seconds, index) => !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 31_536_000
      || (index > 0 && seconds <= value[index - 1]))) return null;
  return [...value];
}

function quota(row, prefix, now, windows) {
  if (windows && !windows.includes(prefix === 'five' ? 18_000 : 604_800)) {
    return { remainingPercent: null, resetAt: null };
  }
  const used = row[`${prefix}_used`];
  let resetAt = instant(row[`${prefix}_reset`]);
  const observed = instant(row.observed_at);
  const after = row[`${prefix}_reset_after`];
  if (!resetAt && observed && typeof after === 'number' && Number.isFinite(after) && after >= 0 && after <= 31_536_000) {
    resetAt = new Date(Date.parse(observed) + after * 1000).toISOString();
  }
  const measured = typeof used === 'number' && Number.isFinite(used) && used >= 0;
  // An expired snapshot cannot establish the new window's remaining capacity.
  const expired = resetAt !== null && Date.parse(resetAt) <= now;
  return { remainingPercent: measured && !expired ? Math.max(0, 100 - used) : null, resetAt };
}

function poolFromRows(rows, now) {
  if (!Array.isArray(rows) || rows.length > 10_000) throw new Error('Invalid accounts');
  const ids = new Set();
  const accounts = rows.map((row, index) => {
    if (!record(row) || !Number.isSafeInteger(row.id) || row.id < 1 || ids.has(row.id)) throw new Error('Invalid account');
    ids.add(row.id);
    const windows = reportedWindows(row.reported_windows);
    const fiveHour = quota(row, 'five', now, windows);
    const weekly = quota(row, 'week', now, windows);
    const syncError = normalizeAccountSyncError(row.sync_error);
    const expired = row.auto_pause_on_expired === true && typeof row.expires_at === 'number' && row.expires_at * 1000 <= now;
    const cooling = ['rate_limit_reset_at', 'overload_until', 'temp_unschedulable_until']
      .some((field) => { const value = instant(row[field]); return value && Date.parse(value) > now; })
      || [fiveHour, weekly].some((window) => window.remainingPercent === 0 && window.resetAt && Date.parse(window.resetAt) > now);
    const status = syncError === 'token_revoked' ? 'unavailable' : row.status === 'active'
      ? expired || row.schedulable === false ? 'unavailable' : cooling ? 'cooling' : row.schedulable === true ? 'available' : 'unknown'
      : ['inactive', 'disabled', 'error', 'expired'].includes(row.status) ? 'unavailable' : 'unknown';
    const label = typeof row.account_label === 'string' && row.account_label.length <= 120
      && !/[\u0000-\u001f\u007f]/.test(row.account_label)
      && /^(?:[^@\s]*•••[^@\s]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,} · [1-9][0-9]*|账号 [1-9][0-9]*)$/.test(row.account_label)
      ? row.account_label : `账号 ${String(index + 1).padStart(2, '0')}`;
    return { id: String(row.id), label,
      status, fiveHour, weekly, reportedWindows: windows, updatedAt: instant(row.observed_at),
      syncError, syncAttemptAt: instant(row.last_attempt_at),
      resetCount: Number.isSafeInteger(row.reset_count) && row.reset_count >= 0 ? row.reset_count : null,
      resetCountUpdatedAt: instant(row.reset_count_observed_at) };
  });
  const observed = accounts.map((account) => account.updatedAt);
  return { name: '我的账号包', purchasedCount: accounts.length,
    updatedAt: observed.length && observed.every(Boolean) ? observed.sort()[0] : null, accounts };
}

/**
 * Read-only bridge. Shared config: baseUrl, poolUrl; optional timeoutMs (<=20000),
 * usageTimeoutMs (<=2500), fetchImpl, spawnImpl and now. Default SSH config: host, user, identityFile,
 * knownHosts, container; optional sshBinary. For transport: 'postgres', require
 * pgHost, pgDatabase, pgUser, pgPassFile; pgPort defaults to 5432 and psqlBinary
 * to 'psql'. That role needs only EXECUTE on meter_portal.lookup_pool(text).
 * Database passwords are read by psql from pgPassFile and never enter argv.
 */
export function createSub2ApiPoolFetch(config) {
  const base = endpoint(config.baseUrl, true);
  const poolUrl = endpoint(config.poolUrl).href;
  if (config.transport !== undefined && !['ssh', 'postgres'].includes(config.transport)) throw new TypeError('Invalid transport');
  if (config.transport === 'postgres') {
    if (typeof config.pgHost !== 'string' || (!isIP(config.pgHost) && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(config.pgHost))) throw new TypeError('Invalid pgHost');
    const pgPort = config.pgPort ?? 5432;
    if (!Number.isInteger(pgPort) || pgPort < 1 || pgPort > 65535) throw new TypeError('Invalid pgPort');
    for (const name of ['pgDatabase', 'pgUser']) {
      if (typeof config[name] !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(config[name])) throw new TypeError(`Invalid ${name}`);
    }
    for (const [name, value] of [['pgPassFile', config.pgPassFile], ['psqlBinary', config.psqlBinary ?? 'psql']]) {
      if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`Invalid ${name}`);
    }
  } else {
    for (const [name, pattern] of [['host', /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/],
      ['user', /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/], ['container', /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/]]) {
      if (typeof config[name] !== 'string' || !pattern.test(config[name])) throw new TypeError(`Invalid ${name}`);
    }
    for (const name of ['identityFile', 'knownHosts']) {
      if (typeof config[name] !== 'string' || !config[name] || /[\r\n\0]/.test(config[name])) throw new TypeError(`Invalid ${name}`);
    }
  }
  const timeoutMs = config.timeoutMs ?? 20_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000) throw new TypeError('timeoutMs must be between 1 and 20000.');
  const usageTimeoutMs = config.usageTimeoutMs ?? 2_500;
  if (!Number.isInteger(usageTimeoutMs) || usageTimeoutMs < 1 || usageTimeoutMs > 2_500) throw new TypeError('usageTimeoutMs must be between 1 and 2500.');
  const settings = { ...config, pgPort: config.pgPort ?? 5432, psqlBinary: config.psqlBinary ?? 'psql',
    sshBinary: config.sshBinary ?? 'ssh', spawnImpl: config.spawnImpl ?? spawn };
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  return async function sub2ApiPoolFetch(target, options = {}) {
    if (String(target) !== poolUrl || (options.method ?? 'GET') !== 'GET') return failure(400);
    const auth = new Headers(options.headers).get('Authorization');
    if (!auth || !/^Bearer [\x21-\x7e]{8,512}$/.test(auth)) return failure(401);
    const key = auth.slice(7);
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    let usageRequest;
    try {
      controller.signal.throwIfAborted();
      const now = config.now ? new Date(config.now()) : new Date();
      const response = await fetchImpl(new URL('/v1/sub2api/billing', base.origin), { method: 'GET',
        headers: { Authorization: auth, Accept: 'application/json' },
        signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return failure([401, 403, 429].includes(response.status) ? response.status : 502);
      }
      if (!billingAuthentication(await limitedJson(response, controller.signal))) return failure(502);
      const range = usageDateRange(now);
      const usageUrl = new URL('/v1/usage', base.origin);
      usageUrl.searchParams.set('days', '7');
      usageUrl.searchParams.set('timezone', 'Asia/Shanghai');
      usageUrl.searchParams.set('start_date', range.startDate);
      usageUrl.searchParams.set('end_date', range.endDate);
      // Authentication is required; expensive historical statistics are optional.
      // Their separate deadline cannot consume the account query's entire budget.
      usageRequest = optionalUsageRequest(fetchImpl, usageUrl, auth, controller.signal, usageTimeoutMs);
      const result = await databaseQuery(settings, key, controller.signal);
      if (!record(result) || typeof result.allowed !== 'boolean') return failure(502);
      if (!result.allowed) return failure(403);
      const pool = poolFromRows(result.accounts, now.valueOf());
      pool.usage = normalizeSub2ApiUsageStats(await usageRequest.result, { now, apiKey: key });
      controller.signal.throwIfAborted();
      return reply(200, { scope: 'api_key', pool });
    } catch {
      return failure(controller.signal.aborted ? 504 : 502);
    } finally {
      usageRequest?.cancel();
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    }
  };
}

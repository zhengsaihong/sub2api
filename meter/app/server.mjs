import http from 'node:http';
import { readFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeAccountPool } from './account-pool.mjs';
import { normalizeUsageStats } from './usage-stats.mjs';
import { createQuotaResetHttpHandler, publicResetResult } from './quota-reset-http.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TIMEZONE = 'Asia/Shanghai';
const DAYS = new Set([7, 30, 90]);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_RESPONSE_BYTES = 1_048_576;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/portal-data.mjs', ['portal-data.mjs', 'text/javascript; charset=utf-8']],
  ['/portal-utils.mjs', ['portal-utils.mjs', 'text/javascript; charset=utf-8']],
  ['/account-pool.mjs', ['account-pool.mjs', 'text/javascript; charset=utf-8']],
  ['/usage-stats.mjs', ['usage-stats.mjs', 'text/javascript; charset=utf-8']],
  ['/account-view.mjs', ['account-view.mjs', 'text/javascript; charset=utf-8']],
  ['/pool-workspace.mjs', ['pool-workspace.mjs', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function fail(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

/** The operator configures one trusted origin, never a client-supplied URL. */
function upstreamUrl(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('SUB2API_BASE_URL must be a valid root URL.'); }
  if (url.username || url.password || url.search || url.hash
    || !['/', '/v1', '/v1/'].includes(url.pathname)
    || !['http:', 'https:'].includes(url.protocol)
    || (url.protocol === 'http:' && !LOOPBACK.has(url.hostname))) {
    throw new Error('SUB2API_BASE_URL requires HTTPS (HTTP is allowed only for localhost), no URL credentials, query or fragment, and a root or /v1 path.');
  }
  return new URL('/v1/usage', url.origin);
}

/**
 * Account pools are not available from the native Sub2API key-usage endpoint.
 * This optional, operator-owned adapter MUST authenticate the forwarded key and
 * select only that key's assigned accounts. A response scope marker documents
 * the contract; it is not a replacement for upstream tenant authorization.
 */
function poolSourceUrl(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('ACCOUNT_POOL_URL must be a valid HTTPS endpoint URL.'); }
  if (url.username || url.password || url.search || url.hash
    || !['http:', 'https:'].includes(url.protocol)
    || (url.protocol === 'http:' && !LOOPBACK.has(url.hostname))) {
    throw new Error('ACCOUNT_POOL_URL requires HTTPS (HTTP is allowed only for localhost), without URL credentials, query or fragment.');
  }
  return url;
}

export function normalizePoolResponse(payload, { apiKey = '', now = new Date() } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.scope !== 'api_key') {
    throw new Error('Account pool source must implement the key-scoped contract.');
  }
  const pool = normalizeAccountPool(payload.pool);
  pool.usage = normalizeUsageStats(payload.pool.usage, { apiKey });
  // The upstream must provide only public account identifiers/display labels.
  // Also remove any accidental exact echo of this request credential.
  if (apiKey) {
    // IDs must remain stable, unique and schema-valid. Replacing a credential
    // with a display placeholder would corrupt that contract, so reject it.
    if (pool.accounts.some((account) => account.id.includes(apiKey))) {
      throw new Error('Account identifiers must not contain request credentials.');
    }
    const redact = (value) => typeof value === 'string' ? value.replaceAll(apiKey, '[redacted]') : value;
    pool.name = redact(pool.name);
    for (const account of pool.accounts) {
      account.label = redact(account.label);
    }
  }
  return {
    meta: {
      source: 'live', updatedAt: pool.updatedAt, retrievedAt: now.toISOString(), timezone: TIMEZONE,
      notice: '仅展示此密钥关联的账号包；每个账号满额为 100%，总剩余按账号累加。',
    },
    key: { masked: apiKey ? `••••••••${apiKey.slice(-4)}` : '••••••••', status: 'verified' },
    pool,
  };
}

function publicOrigin(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('PUBLIC_ORIGIN must be a valid HTTP(S) origin.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('PUBLIC_ORIGIN must be a root HTTP(S) origin without credentials.');
  }
  return url.origin;
}

const number = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const cleanName = (value, fallback) => typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160) : fallback;

function sum(rows, field, available) {
  if (!available || rows.some((row) => row[field] === null)) return null;
  const total = rows.reduce((value, row) => value + row[field], 0);
  return number(total);
}

function add(left, right) {
  return left === null || right === null ? null : number(left + right);
}

function dateRange(days, now) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type).value;
  const end = `${get('year')}-${get('month')}-${get('day')}`;
  // Sub2API daily usage includes today: [today - (days - 1), tomorrow).
  // Its model query adds one day to end_date, so send today's date, not tomorrow.
  // Configure the upstream TZ=Asia/Shanghai as model dates use its server timezone.
  const start = new Date(Date.parse(`${end}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}

function quotaInfo(raw) {
  if (raw.quota && typeof raw.quota === 'object') {
    return { quota: { limit: number(raw.quota.limit), used: number(raw.quota.used), remaining: number(raw.quota.remaining) }, label: '密钥总额度', mode: 'quota' };
  }
  const windows = Array.isArray(raw.rate_limits) ? raw.rate_limits : [];
  const candidates = windows.map((window) => ({
    limit: number(window.limit), used: number(window.used), remaining: number(window.remaining),
    label: ({ '5h': '5 小时窗口额度', '1d': '日窗口额度', '7d': '7 日窗口额度' })[window.window] || '密钥窗口额度',
    mode: 'window',
  })).filter((window) => window.limit !== null && window.remaining !== null);
  const subscription = object(raw.subscription);
  for (const [period, label] of [['daily', '订阅日额度'], ['weekly', '订阅周额度'], ['monthly', '订阅月额度']]) {
    const limit = number(subscription[`${period}_limit_usd`]);
    const used = number(subscription[`${period}_usage_usd`]);
    if (limit !== null && limit > 0 && used !== null) candidates.push({ limit, used, remaining: Math.max(0, limit - used), label, mode: 'subscription' });
  }
  if (candidates.length) {
    const selected = candidates.sort((a, b) => a.remaining - b.remaining)[0];
    return { quota: { limit: selected.limit, used: selected.used, remaining: selected.remaining }, label: selected.label, mode: selected.mode };
  }
  const isBalance = Object.hasOwn(raw, 'balance');
  const isSubscription = raw.subscription && typeof raw.subscription === 'object' && !Array.isArray(raw.subscription);
  return {
    quota: { limit: null, used: null, remaining: number(raw.balance) ?? number(raw.remaining) },
    label: isBalance ? '账户钱包余额（可能由多个密钥共享）' : isSubscription ? '订阅可用额度' : '当前可用额度',
    mode: isBalance ? 'balance' : isSubscription ? 'subscription' : 'unknown',
  };
}

/** Normalize only documented, key-scoped fields; never expose account_cost or invent events. */
export function normalizeUsage(payload, { days = 7, apiKey = '', now = new Date() } = {}) {
  const raw = object(payload);
  if (!['quota_limited', 'unrestricted'].includes(raw.mode)) throw new Error('Unsupported upstream payload');
  const { start, end } = dateRange(days, now);
  const hasDaily = Array.isArray(raw.daily_usage);
  const hasModels = Array.isArray(raw.model_stats);
  if ((hasDaily && raw.daily_usage.length > 500) || (hasModels && raw.model_stats.length > 1000)) throw new Error('Oversized upstream collection');
  if (hasDaily && raw.daily_usage.some((row) => !row || !validDate(row.date))) throw new Error('Invalid daily usage');
  if (hasModels && raw.model_stats.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Invalid model usage');
  const dailyRows = (hasDaily ? raw.daily_usage : []).filter((row) => row.date >= start && row.date <= end).map((row) => ({
    date: row.date,
    cost: number(row.actual_cost),
    requests: count(row.requests),
    tokens: count(row.total_tokens),
    inputTokens: count(row.input_tokens),
    outputTokens: count(row.output_tokens),
    cacheTokens: add(count(row.cache_read_tokens), count(row.cache_write_tokens)),
  })).sort((a, b) => a.date.localeCompare(b.date));
  // Duplicate calendar points cannot be safely interpreted as independent usage.
  if (new Set(dailyRows.map((row) => row.date)).size !== dailyRows.length) throw new Error('Duplicate daily usage');
  const modelRows = (hasModels ? raw.model_stats : []).filter((row) => row && typeof row === 'object').map((row) => ({
    name: cleanName(row.model, '未知模型'),
    requests: count(row.requests),
    cost: number(row.actual_cost),
    inputTokens: count(row.input_tokens),
    outputTokens: count(row.output_tokens),
    tokens: count(row.total_tokens),
    cacheTokens: add(count(row.cache_read_tokens), count(row.cache_creation_tokens)),
  })).sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));
  const metric = (field) => sum(dailyRows, field, hasDaily) ?? sum(modelRows, field, hasModels);
  const { quota, label, mode: quotaMode } = quotaInfo(raw);
  const notices = ['上游不提供逐次调用明细、成功率及所选周期平均延迟；对应项目显示为未提供。'];
  if (!hasDaily) notices.push('上游暂未提供每日趋势；概览仅使用可用的周期模型汇总。');
  if (!hasModels) notices.push('上游暂未提供模型分布。');
  return {
    meta: {
      source: 'live', updatedAt: now.toISOString(), notice: notices.join(' '),
      periodLabel: `近 ${days} 天`, startDate: start, endDate: end, timezone: TIMEZONE,
      quotaLabel: label, quotaMode,
    },
    key: {
      name: '当前 API 密钥', masked: apiKey ? `••••••••${apiKey.slice(-4)}` : '••••••••',
      status: ['active', 'expired', 'quota_exhausted', 'disabled', 'inactive'].includes(raw.status) ? raw.status : 'verified',
    },
    summary: {
      cost: metric('cost'), requests: metric('requests'), inputTokens: metric('inputTokens'),
      outputTokens: metric('outputTokens'), cacheTokens: metric('cacheTokens'), totalTokens: metric('tokens'),
      successRate: null, averageLatencyMs: null,
    },
    quota,
    daily: dailyRows.map(({ date, cost, requests, tokens }) => ({ date, cost, requests, tokens })),
    models: modelRows.map(({ cacheTokens, tokens, ...row }) => row),
    recent: [],
  };
}

async function readLimitedJson(response) {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) throw new Error('Unexpected upstream content type');
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) throw new Error('Oversized upstream body');
  if (!response.body) throw new Error('Empty upstream response');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('Oversized upstream body');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function sameOrigin(req, allowedPublicOrigin) {
  let requestOrigin;
  try {
    if (!req.headers.host || /[\\/@\s]/.test(req.headers.host)) return false;
    const hostUrl = new URL(`http://${req.headers.host}`);
    if (allowedPublicOrigin) {
      const configured = new URL(allowedPublicOrigin);
      if (hostUrl.host !== configured.host) return false;
      requestOrigin = allowedPublicOrigin;
    } else {
      if (!LOOPBACK.has(hostUrl.hostname)) return false;
      requestOrigin = `${req.socket.encrypted ? 'https' : 'http'}://${hostUrl.host}`;
    }
    if (req.headers.origin && req.headers.origin !== requestOrigin) return false;
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    return true;
  } catch { return false; }
}

export function createQueryRateLimiter({ rateLimit = 120, ipRateLimit = rateLimit * 10, rateWindowMs = 60_000, now = Date.now } = {}) {
  if (![rateLimit, ipRateLimit, rateWindowMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError('Invalid query rate limit');
  }
  const limits = new Map();
  return (client, apiKey) => {
    const timestamp = now();
    const budgets = [[`ip:${client}`, ipRateLimit]];
    // The same key shares one budget across addresses and query endpoints.
    // Credentials themselves never enter the retained rate-limit map.
    if (apiKey) budgets.push([`key:${createHash('sha256').update(apiKey).digest('hex')}`, rateLimit]);
    const buckets = budgets.map(([key, maximum]) => {
      const previous = limits.get(key);
      const bucket = previous && previous.expires > timestamp ? previous : { count: 0, expires: timestamp + rateWindowMs };
      return { key, bucket, maximum };
    });
    const exhausted = buckets.filter(({ bucket, maximum }) => bucket.count >= maximum);
    if (exhausted.length) return Math.max(1, ...exhausted.map(({ bucket }) => Math.ceil((bucket.expires - timestamp) / 1000)));
    let additions = buckets.filter(({ key }) => !limits.has(key)).length;
    if (limits.size + additions > 20_000) {
      for (const [key, bucket] of limits) if (bucket.expires <= timestamp) limits.delete(key);
      additions = buckets.filter(({ key }) => !limits.has(key)).length;
      if (limits.size + additions > 20_000) return Math.max(1, Math.ceil(rateWindowMs / 1000));
    }
    // Commit all budgets together. Denied traffic must not consume another
    // customer's IP allowance, create new entries or evict an active key.
    for (const { key, bucket } of buckets) { limits.set(key, bucket); bucket.count++; }
    return 0;
  };
}

export function createServer(options = {}) {
  const configuredUpstream = upstreamUrl(options.upstreamBaseUrl ?? process.env.SUB2API_BASE_URL ?? '');
  const configuredPool = poolSourceUrl(options.accountPoolUrl ?? process.env.ACCOUNT_POOL_URL ?? '');
  const allowedPublicOrigin = publicOrigin(options.publicOrigin ?? process.env.PUBLIC_ORIGIN ?? '');
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const poolFetcher = options.accountPoolFetchImpl ?? fetcher;
  const staticDir = path.resolve(options.staticDir ?? ROOT);
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 10_000;
  const takeQueryLimits = createQueryRateLimiter({ rateLimit: options.rateLimit,
    ipRateLimit: options.queryIpRateLimit, rateWindowMs: options.rateWindowMs });
  const trustedProxy = options.trustedProxyAddress ?? process.env.TRUSTED_PROXY_ADDRESS ?? '';
  if (trustedProxy && !isIP(trustedProxy)) throw new TypeError('TRUSTED_PROXY_ADDRESS must be a single IP address.');
  const quotaReset = createQuotaResetHttpHandler({ service: options.quotaResetService, sendJson, fail,
    rateLimit: options.quotaResetRateLimit ?? 120 });

  const handler = async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (allowedPublicOrigin?.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (!sameOrigin(req, allowedPublicOrigin)) return fail(res, 403, 'ORIGIN_REJECTED', '仅允许从本站发起查询。');
    if (!req.url || req.url.length > 2048 || !req.url.startsWith('/') || req.url.startsWith('//')) return fail(res, 400, 'INVALID_REQUEST', '请求地址不正确。');
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/accounts/')) {
      const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const forwarded = req.headers['x-meter-client-ip'];
      if (trustedProxy && peer === trustedProxy && (typeof forwarded !== 'string' || !isIP(forwarded))) {
        req.resume(); return fail(res, 400, 'INVALID_CLIENT_ADDRESS', '请求来源不正确。');
      }
      if (await quotaReset(req, res, url, trustedProxy && peer === trustedProxy ? forwarded : peer || 'unknown')) return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      req.resume();
      res.setHeader('Allow', 'GET, HEAD');
      return fail(res, 405, 'READ_ONLY', '此服务只提供只读查询。');
    }
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0) {
      req.resume();
      return fail(res, 413, 'BODY_NOT_ALLOWED', '查询请求不应包含请求体。');
    }
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return fail(res, 405, 'READ_ONLY', '此接口仅支持 GET。'); }
      if (url.pathname === '/api/config') {
        if (url.search) return fail(res, 400, 'INVALID_QUERY', '此接口不接受查询参数。');
        return sendJson(res, 200, { configured: Boolean(configuredUpstream), accountPoolConfigured: Boolean(configuredPool), quotaResetConfigured: Boolean(options.quotaResetService), provider: 'sub2api', days: [7, 30, 90], timezone: TIMEZONE });
      }
      const isPool = url.pathname === '/api/pool';
      if (!isPool && url.pathname !== '/api/usage') return fail(res, 404, 'NOT_FOUND', '接口不存在。');
      if (isPool && url.search) return fail(res, 400, 'INVALID_QUERY', '账号包查询不接受客户指定账号、分组或数据源参数。');
      if (!isPool && ([...url.searchParams.keys()].some((key) => key !== 'days') || url.searchParams.getAll('days').length > 1)) return fail(res, 400, 'INVALID_QUERY', '仅支持 days 查询参数。');
      const daysText = url.searchParams.get('days') ?? '7';
      const days = Number(daysText);
      if (!['7', '30', '90'].includes(daysText) || !DAYS.has(days)) return fail(res, 400, 'INVALID_DAYS', '查询周期仅支持 7、30 或 90 天。');
      const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const forwardedClient = req.headers['x-meter-client-ip'];
      if (trustedProxy && peer === trustedProxy && (typeof forwardedClient !== 'string' || !isIP(forwardedClient))) {
        return fail(res, 400, 'INVALID_CLIENT_ADDRESS', '查询来源不正确。');
      }
      const client = trustedProxy && peer === trustedProxy ? forwardedClient : peer || 'unknown';
      const authCount = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length;
      const auth = req.headers.authorization;
      const validAuth = authCount === 1 && typeof auth === 'string' && /^Bearer [\x21-\x7e]{8,512}$/.test(auth);
      const retrySeconds = takeQueryLimits(client, validAuth ? auth.slice(7) : null);
      if (retrySeconds) {
        res.setHeader('Retry-After', String(retrySeconds));
        return fail(res, 429, 'RATE_LIMITED', '查询过于频繁，请稍后再试。');
      }
      if (!validAuth) return fail(res, 401, 'API_KEY_REQUIRED', '请输入有效的 API 密钥。');
      const selectedUpstream = isPool ? configuredPool : configuredUpstream;
      if (!selectedUpstream) return fail(res, 503, isPool ? 'ACCOUNT_POOL_NOT_CONFIGURED' : 'NOT_CONFIGURED', isPool ? '服务端尚未配置客户账号包数据源，不能从金额用量推算账号状态或额度。' : '服务端尚未配置用量数据源，请联系管理员。');
      const apiKey = auth.slice(7);
      const requestTime = now();
      const upstream = new URL(selectedUpstream);
      if (!isPool) {
        const range = dateRange(days, requestTime);
        upstream.searchParams.set('days', String(days));
        upstream.searchParams.set('timezone', TIMEZONE);
        upstream.searchParams.set('start_date', range.start);
        upstream.searchParams.set('end_date', range.end);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
      const abort = () => controller.abort();
      req.once('aborted', abort);
      try {
        const response = await (isPool ? poolFetcher : fetcher)(upstream, {
          method: 'GET', headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          signal: controller.signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 401) return fail(res, 401, 'INVALID_API_KEY', '密钥无效、已停用或所属账户不可用。');
          if (response.status === 403) return fail(res, 403, 'KEY_FORBIDDEN', '此密钥当前无查询权限，请检查所属分组或 IP 限制。');
          if (response.status === 429) return fail(res, 429, 'UPSTREAM_RATE_LIMITED', '数据源请求受限，请稍后再试。');
          if (response.status === 504) return fail(res, 504, 'UPSTREAM_TIMEOUT', '数据源响应超时，请稍后重试。');
          if (response.status === 404) return fail(res, 502, 'UPSTREAM_UNSUPPORTED', isPool ? '数据源未提供客户账号包查询接口，请联系管理员。' : '数据源未提供 Sub2API 用量查询接口，请联系管理员。');
          return fail(res, 502, 'UPSTREAM_UNAVAILABLE', '暂时无法读取用量数据，请稍后重试。');
        }
        const payload = await readLimitedJson(response);
        const normalized = isPool ? normalizePoolResponse(payload, { apiKey, now: requestTime }) : normalizeUsage(payload, { days, apiKey, now: requestTime });
        if (isPool && typeof options.quotaResetService?.currentForAccounts === 'function') {
          // Restore only same-key operations for independently authenticated,
          // currently visible accounts. This scans local locks, never resets or
          // refreshes native quota, and does not add one HTTP call per account.
          try {
            const operations = await options.quotaResetService.currentForAccounts({ apiKey,
              accountIds: normalized.pool.accounts.map((account) => account.id).filter((id) => /^[1-9][0-9]{0,14}$/.test(id)), context: 'customer' });
            normalized.meta.resetOperations = operations.map((operation) => publicResetResult(operation).operation);
          } catch { /* A journal read issue must not hide otherwise valid pool data. */ }
        }
        return sendJson(res, 200, normalized);
      } catch {
        const timedOut = controller.signal.aborted;
        controller.abort();
        return fail(res, timedOut ? 504 : 502, timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_INVALID_RESPONSE', timedOut ? '数据源响应超时，请稍后重试。' : '数据源返回异常，请联系管理员或稍后重试。');
      } finally {
        clearTimeout(timer);
        req.removeListener('aborted', abort);
      }
    }
    const entry = STATIC_FILES.get(url.pathname);
    if (!entry) return fail(res, 404, 'NOT_FOUND', '页面不存在。');
    try {
      const filename = path.join(staticDir, entry[0]);
      const stat = await lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_097_152) return fail(res, 404, 'NOT_FOUND', '页面不存在。');
      const body = await readFile(filename);
      res.writeHead(200, { 'Content-Type': entry[1], 'Content-Length': body.length });
      return res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      return fail(res, 404, 'NOT_FOUND', '页面不存在。');
    }
  };
  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'INTERNAL_ERROR', '暂时无法处理请求，请稍后重试。');
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.timeout = 20_000;
  server.maxHeadersCount = 40;
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3210);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  if (!LOOPBACK.has(host) && host !== '::1' && !process.env.PUBLIC_ORIGIN) throw new Error('Set PUBLIC_ORIGIN before exposing this service beyond localhost.');
  let bridgeOptions = {};
  if (process.env.SUB2API_POOL_CONFIG) {
    const configPath = path.resolve(process.env.SUB2API_POOL_CONFIG);
    const configStat = await lstat(configPath);
    if (!configStat.isFile() || configStat.size > 16_384) throw new Error('Invalid Sub2API bridge config file.');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const { createSub2ApiPoolFetch } = await import('./sub2api-pool.mjs');
    bridgeOptions = {
      upstreamBaseUrl: config.baseUrl,
      accountPoolUrl: config.poolUrl,
      accountPoolFetchImpl: createSub2ApiPoolFetch(config),
      timeoutMs: 14_000,
    };
  }
  // Explicit opt-in: existing read-only installations remain read-only.
  if (process.env.SUB2API_RESET_CONFIG) {
    const configPath = path.resolve(process.env.SUB2API_RESET_CONFIG);
    const stat = await lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw new Error('Invalid reset config file.');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    if (config.enabled !== true) throw new Error('Quota reset must be explicitly enabled.');
    const { createSub2ApiResetBridge } = await import('./sub2api-reset.mjs');
    const { createQuotaResetService } = await import('./quota-reset.mjs');
    const bridge = createSub2ApiResetBridge(config);
    bridgeOptions.quotaResetService = createQuotaResetService({ journalDirectory: config.journalDirectory, ...bridge });
  }
  const server = createServer(bridgeOptions);
  server.listen(port, host, () => {
    console.log(`Usage portal listening on http://${host === '::1' ? '[::1]' : host}:${port}`);
    console.log(process.env.SUB2API_BASE_URL || bridgeOptions.upstreamBaseUrl ? 'Sub2API usage source configured. API keys are not logged or persisted.' : 'Live data is not configured. Set SUB2API_BASE_URL to enable customer queries.');
    console.log(bridgeOptions.accountPoolFetchImpl ? 'Sub2API read-only account bridge configured.' : process.env.ACCOUNT_POOL_URL ? 'Customer account-pool source configured.' : 'Account-pool data is not configured.');
  });
}

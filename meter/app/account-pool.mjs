/**
 * Customer-scoped account-pool helpers. Each purchased account contributes
 * 100 percentage points to a window's capacity: five full accounts = 500%.
 * Raw measurements stay intact; effective short-term capacity respects weekly
 * exhaustion and missing measurements stay unknown.
 */

import { normalizeUsageStats, usageDateRange } from './usage-stats.mjs';

const MAX_ACCOUNTS = 10_000;
const STATUSES = new Set(['available', 'cooling', 'unavailable', 'unknown']);
const SYNC_ERRORS = new Set(['authentication', 'forbidden', 'compliance_required', 'rate_limited',
  'upstream_unavailable', 'http_error', 'timeout', 'network', 'invalid_response',
  'missing_window', 'invalid_window', 'internal_error', 'token_revoked']);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const round = (value) => Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function percentage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value : null;
}

/** Require an explicit timezone. Ambiguous server-local dates are not accepted. */
function timestamp(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const calendar = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(calendar.valueOf()) || calendar.toISOString().slice(0, 10) !== match[1]) return null;
  if (match[5] !== 'Z') {
    const offsetHour = Number(match[5].slice(1, 3));
    const offsetMinute = Number(match[5].slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) ? parsed.toISOString() : null;
}

function safeText(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!text) return fallback;
  // Display labels are not a channel for credentials. Drop common accidental
  // token formats; arbitrary fields such as password/access_token are never read.
  if (/\b(?:sk-|Bearer\s+|eyJ[A-Za-z0-9_-]*\.)/i.test(text)) return fallback;
  return text.replace(/(?<![A-Za-z0-9.!#$%&'*+/=?^_`{|}~•-])([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
    (_, local, domain) => `${local.slice(0, 2)}•••@${domain}`).slice(0, 120);
}

function windowInfo(value) {
  const source = isRecord(value) ? value : {};
  return { remainingPercent: percentage(source.remainingPercent), resetAt: timestamp(source.resetAt) };
}

function reportedWindows(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 2
    && value.every((seconds, index) => Number.isSafeInteger(seconds) && seconds > 0
      && seconds <= 31_536_000 && (index === 0 || seconds > value[index - 1]))
    ? [...value] : null;
}

function measuredWindow(account, name) {
  const periods = reportedWindows(account?.reportedWindows);
  const seconds = name === 'fiveHour' ? 18_000 : 604_800;
  return periods && !periods.includes(seconds) ? null : percentage(account?.[name]?.remainingPercent);
}

/** A known exhausted weekly quota blocks use even if the short window is full. */
export function weeklyQuotaExhausted(account) {
  return measuredWindow(account, 'weekly') === 0;
}

/** Keep reported values untouched while presenting capacity that can be used. */
export function effectiveWindowRemaining(account, name) {
  if (!['fiveHour', 'weekly'].includes(name)) throw new TypeError('Unknown quota window.');
  const measured = measuredWindow(account, name);
  return measured !== null && name === 'fiveHour' && weeklyQuotaExhausted(account) ? 0 : measured;
}

/** Short-window recovery cannot restore use before an exhausted weekly window. */
export function effectiveWindowResetAt(account, name) {
  if (!['fiveHour', 'weekly'].includes(name)) throw new TypeError('Unknown quota window.');
  return timestamp(name === 'fiveHour' && weeklyQuotaExhausted(account)
    ? account?.weekly?.resetAt : account?.[name]?.resetAt);
}

export function normalizeAccountSyncError(value) {
  return typeof value === 'string' && SYNC_ERRORS.has(value) ? value : null;
}

/**
 * Accept a customer-scoped pool object, not an admin account-list response.
 * Structural errors throw; absent/invalid measurements normalize to null.
 * Only the explicit public display schema is returned.
 */
export function normalizeAccountPool(payload) {
  if (!isRecord(payload)) throw new TypeError('Account pool must be an object.');
  const purchasedCount = payload.purchasedCount;
  if (!Number.isSafeInteger(purchasedCount) || purchasedCount < 0 || purchasedCount > MAX_ACCOUNTS) {
    throw new TypeError('purchasedCount must be an integer between 0 and 10000.');
  }
  if (!Array.isArray(payload.accounts) || payload.accounts.length > purchasedCount) {
    throw new TypeError('accounts must be an array no larger than purchasedCount.');
  }
  const ids = new Set();
  const accounts = payload.accounts.map((account, index) => {
    if (!isRecord(account)) throw new TypeError('Each account must be an object.');
    const candidate = typeof account.id === 'string' ? account.id
      : Number.isSafeInteger(account.id) && account.id >= 0 ? String(account.id) : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(candidate)
      || /^(?:sk-|eyJ[A-Za-z0-9_-]*\.)/i.test(candidate)) {
      throw new TypeError('Each account requires a non-sensitive stable id.');
    }
    if (ids.has(candidate)) throw new TypeError('Duplicate account ids are not allowed.');
    ids.add(candidate);
    const syncError = normalizeAccountSyncError(account.syncError);
    const periods = reportedWindows(account.reportedWindows);
    const window = (name, seconds) => periods && !periods.includes(seconds)
      ? { remainingPercent: null, resetAt: null } : windowInfo(account[name]);
    const fiveHour = window('fiveHour', 18_000);
    const weekly = window('weekly', 604_800);
    const reportedStatus = syncError === 'token_revoked' ? 'unavailable'
      : STATUSES.has(account.status) ? account.status : 'unknown';
    return {
      id: candidate,
      label: safeText(account.label, `账号 ${String(index + 1).padStart(2, '0')}`),
      status: reportedStatus === 'available' && weekly.remainingPercent === 0 ? 'cooling' : reportedStatus,
      fiveHour,
      weekly,
      updatedAt: timestamp(account.updatedAt),
      syncError,
      syncAttemptAt: timestamp(account.syncAttemptAt),
      resetCount: Number.isSafeInteger(account.resetCount) && account.resetCount >= 0 ? account.resetCount : null,
      resetCountUpdatedAt: timestamp(account.resetCountUpdatedAt),
      reportedWindows: periods,
    };
  });
  return {
    name: safeText(payload.name, '我的账号包'),
    purchasedCount,
    accounts,
    updatedAt: timestamp(payload.updatedAt),
    usage: normalizeUsageStats(payload.usage),
  };
}

function summarizeWindow(accounts, purchasedCount, name) {
  const reported = accounts.map((account) => effectiveWindowRemaining(account, name)).filter((value) => value !== null);
  const knownRemainingPercent = round(reported.reduce((total, value) => total + value, 0));
  const knownCount = reported.length;
  const unknownCount = purchasedCount - knownCount;
  const totalRemainingPercent = unknownCount === 0 ? knownRemainingPercent : null;
  const capacityPercent = purchasedCount * 100;
  return {
    totalRemainingPercent,
    knownRemainingPercent,
    knownCount,
    unknownCount,
    capacityPercent,
    equivalentAccounts: totalRemainingPercent === null ? null : round(totalRemainingPercent / 100),
    // Zero purchased accounts has no meaningful fill ratio, rather than 0/0.
    ratio: totalRemainingPercent === null || capacityPercent === 0 ? null : round(totalRemainingPercent / capacityPercent),
  };
}

export function summarizeAccountPool(pool) {
  const normalized = normalizeAccountPool(pool);
  const reportedCount = normalized.accounts.length;
  const missingCount = normalized.purchasedCount - reportedCount;
  const statusCounts = { available: 0, cooling: 0, unavailable: 0, unknown: missingCount };
  for (const account of normalized.accounts) statusCounts[account.status] += 1;
  return {
    purchasedCount: normalized.purchasedCount,
    reportedCount,
    missingCount,
    statusCounts,
    fiveHour: summarizeWindow(normalized.accounts, normalized.purchasedCount, 'fiveHour'),
    weekly: summarizeWindow(normalized.accounts, normalized.purchasedCount, 'weekly'),
  };
}

/**
 * Local demonstration only. The five-account base repeats for larger packages.
 * An unavailable account can retain a last reported quota; this does not make it
 * usable, and the UI should show its availability independently of its balance.
 */
export function createDemoPool(size = 5, now = new Date()) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ACCOUNTS) throw new TypeError('Demo size must be an integer between 1 and 10000.');
  const observed = now instanceof Date ? new Date(now.valueOf()) : new Date(now);
  if (!Number.isFinite(observed.valueOf())) throw new TypeError('Demo timestamp must be valid.');
  const updatedAt = observed.toISOString();
  const range = usageDateRange(observed);
  const scaleMetrics = (metrics) => Object.fromEntries(Object.entries(metrics).map(([key, value]) =>
    [key, key === 'averageLatencyMs' ? value : value * size]));
  const profiles = [
    { status: 'available', fiveHour: 100, weekly: 100, shortMinutes: 297, longHours: 166 },
    { status: 'available', fiveHour: 80, weekly: 90, shortMinutes: 133, longHours: 111 },
    { status: 'available', fiveHour: 70, weekly: 85, shortMinutes: 82, longHours: 79 },
    { status: 'cooling', fiveHour: 0, weekly: 60, shortMinutes: 43, longHours: 158 },
    { status: 'unavailable', fiveHour: 10, weekly: 30, shortMinutes: 61, longHours: 98 },
  ];
  return normalizeAccountPool({
    name: `${size} 账号专属包`,
    purchasedCount: size,
    updatedAt,
    usage: {
      today: scaleMetrics({ requests: 134, inputTokens: 1234567, outputTokens: 167891,
        cacheWriteTokens: 0, cacheReadTokens: 2345678, totalTokens: 3748136, averageLatencyMs: 1620 }),
      total: scaleMetrics({ requests: 13972, inputTokens: 123456789, outputTokens: 16789123,
        cacheWriteTokens: 0, cacheReadTokens: 234567890, totalTokens: 374813802, averageLatencyMs: 1846 }),
      realtime: { rpm: size * 2, tpm: size * 8412, windowMinutes: 5 },
      models: [
        { name: 'gpt-6-astra', requests: 720, inputTokens: 3250000, outputTokens: 610000,
          cacheWriteTokens: 0, cacheReadTokens: 14500000, totalTokens: 18360000, cost: 21.46 },
        { name: 'gpt-6.1-sol', requests: 388, inputTokens: 1760000, outputTokens: 420000,
          cacheWriteTokens: 0, cacheReadTokens: 5340000, totalTokens: 7520000, cost: 7.93 },
        { name: 'gpt-6-luna', requests: 96, inputTokens: 410000, outputTokens: 120000,
          cacheWriteTokens: 0, cacheReadTokens: 1050000, totalTokens: 1580000, cost: .42 },
      ].map((model) => ({ name: model.name, ...scaleMetrics(Object.fromEntries(Object.entries(model).filter(([key]) => key !== 'name'))) })),
      modelStartDate: range.startDate, modelEndDate: range.endDate, updatedAt,
    },
    accounts: Array.from({ length: size }, (_, index) => {
      const profile = profiles[index % profiles.length];
      return {
        id: `demo-account-${index + 1}`,
        label: `de•••${String(index + 1).padStart(2, '0')}@example.com`,
        status: profile.status,
        resetCount: [2, 1, 0, 3, 0][index % profiles.length],
        resetCountUpdatedAt: updatedAt,
        fiveHour: { remainingPercent: profile.fiveHour, resetAt: new Date(observed.valueOf() + profile.shortMinutes * MINUTE_MS).toISOString() },
        weekly: { remainingPercent: profile.weekly, resetAt: new Date(observed.valueOf() + profile.longHours * HOUR_MS).toISOString() },
        updatedAt,
      };
    }),
  });
}

/** Landing-page sample only; never represents a customer's assigned accounts. */
export function createFullDemoPool(size = 5, now = new Date()) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ACCOUNTS) throw new TypeError('Demo size must be an integer between 1 and 10000.');
  const observed = now instanceof Date ? new Date(now.valueOf()) : new Date(now);
  if (!Number.isFinite(observed.valueOf())) throw new TypeError('Demo timestamp must be valid.');
  const updatedAt = observed.toISOString();
  return normalizeAccountPool({
    name: '演示账号包', purchasedCount: size, updatedAt,
    accounts: Array.from({ length: size }, (_, index) => ({
      id: `demo-account-${index + 1}`,
      label: `示例账号 ${String(index + 1).padStart(2, '0')}`,
      status: 'available', resetCount: 0,
      fiveHour: { remainingPercent: 100 }, weekly: { remainingPercent: 100 }, updatedAt,
    })),
  });
}

/** Presentation-only countdown; reaching zero never changes reported quota. */
export function formatReset(resetAt, now = new Date()) {
  const validReset = timestamp(resetAt);
  const current = now instanceof Date ? now.valueOf() : new Date(now).valueOf();
  if (validReset === null || !Number.isFinite(current)) return '未提供';
  const delta = Date.parse(validReset) - current;
  if (delta <= 0) return '等待同步';
  if (delta < MINUTE_MS) return '不足 1 分钟';
  const minutes = Math.ceil(delta / MINUTE_MS);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const remainder = minutes % 60;
  if (days) return `${days} 天${hours ? ` ${hours} 小时` : ''}`;
  if (hours) return `${hours} 小时${remainder ? ` ${remainder} 分钟` : ''}`;
  return `${minutes} 分钟`;
}

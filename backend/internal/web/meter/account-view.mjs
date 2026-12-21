import { effectiveWindowRemaining, effectiveWindowResetAt } from './account-pool.mjs';

const STATUS_ORDER = new Map([['available', 0], ['cooling', 1], ['unavailable', 2]]);
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function instant(value) {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function sortValue(account, key) {
  switch (key) {
    case 'account': return typeof account.label === 'string' && account.label ? account.label : null;
    case 'resetCount': return finite(account.resetCount);
    case 'five': return effectiveWindowRemaining(account, 'fiveHour');
    case 'week': return effectiveWindowRemaining(account, 'weekly');
    case 'five-reset': return instant(effectiveWindowResetAt(account, 'fiveHour'));
    case 'week-reset': return instant(account.weekly?.resetAt);
    case 'status': return STATUS_ORDER.get(account.status) ?? null;
    default: return null;
  }
}

/** Sort a copy; missing values remain last in both directions and ties stay stable. */
export function sortAccounts(accounts, key = 'default', direction = 'asc') {
  if (key === 'default') return [...accounts];
  const factor = direction === 'desc' ? -1 : 1;
  return accounts.map((account, index) => ({ account, index, value: sortValue(account, key) }))
    .sort((left, right) => {
      if (left.value === null || right.value === null) {
        return left.value === right.value ? left.index - right.index : left.value === null ? 1 : -1;
      }
      const compared = typeof left.value === 'string'
        ? collator.compare(left.value, right.value) : left.value - right.value;
      return compared * factor || left.index - right.index;
    }).map(({ account }) => account);
}

export function quotaTone(value) {
  const remaining = finite(value);
  return remaining === null ? 'unknown' : remaining === 0 ? 'empty' : remaining <= 20 ? 'low' : 'healthy';
}

/** Shared remaining-capacity scale: empty red, 68% amber, full green. */
export function quotaColor(value) {
  const remaining = finite(value);
  if (remaining === null) return '#929b95';
  const bounded = Math.min(100, remaining);
  const hue = bounded <= 68 ? bounded / 68 * 38 : 38 + (bounded - 68) / 32 * 107;
  const lightness = bounded <= 68 ? 52 - bounded / 68 * 7 : 45 - (bounded - 68) / 32 * 9;
  return 'hsl(' + Math.round(hue * 100) / 100 + ' 58% ' + Math.round(lightness * 100) / 100 + '%)';
}

/**
 * Display only measured accounts in this window. Availability and sync errors
 * do not erase a valid last-reported value. Weekly exhaustion makes a measured
 * short window effectively empty; zero is a known value, not a gap.
 * Keep the purchased capacity as denominator even when some data is missing.
 */
export function quotaWindowView(pool, name) {
  if (!['fiveHour', 'weekly'].includes(name)) throw new TypeError('Unknown quota window.');
  const accounts = pool.accounts.filter((account) => effectiveWindowRemaining(account, name) !== null);
  const knownRemainingPercent = Math.round((accounts.reduce((sum, account) =>
    sum + effectiveWindowRemaining(account, name), 0) + Number.EPSILON) * 1_000_000) / 1_000_000;
  return {
    accounts,
    skippedCount: pool.purchasedCount - accounts.length,
    knownRemainingPercent,
    // This is a conservative share of the whole package, never the headline
    // average. Partial measurements must not turn healthy blocks grey.
    remainingRatio: accounts.length && pool.purchasedCount
      ? knownRemainingPercent / pool.purchasedCount : null,
  };
}

/** A fixed palette keeps a model's swatch aligned with its chart segment. */
export const MODEL_COLORS = ['#278466', '#4b78b7', '#b59444', '#b57078', '#7c78a5', '#84958e'];

export function modelBreakdown(models, metric = 'totalTokens', limit = 5) {
  const selectedMetric = ['totalTokens', 'requests', 'cost'].includes(metric) ? metric : 'totalTokens';
  const rows = (Array.isArray(models) ? models : []).map((model, index) => ({
    name: typeof model?.name === 'string' && model.name ? model.name : '未知模型',
    value: finite(model?.[selectedMetric]), index,
  })).filter((row) => row.value !== null && row.value > 0)
    .sort((left, right) => right.value - left.value || left.index - right.index);
  const visible = rows.slice(0, limit);
  const rest = rows.slice(limit);
  if (rest.length) visible.push({ name: '其他', value: rest.reduce((sum, row) => sum + row.value, 0), index: -1 });
  const total = visible.reduce((sum, row) => sum + row.value, 0);
  return { total, rows: visible.map((row, index) => ({ ...row, color: MODEL_COLORS[index % MODEL_COLORS.length],
    share: total ? row.value / total : 0 })) };
}

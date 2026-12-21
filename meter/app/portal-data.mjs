/**
 * Local-only demo data for the customer usage portal.
 * The figures are illustrative, not live model prices or account information.
 * A calendar date always produces the same records, even across query periods.
 */

const TIME_ZONE = 'Asia/Shanghai';
const DAY_MS = 86_400_000;
const MODEL_PROFILES = [
  { name: 'gpt-4.1', share: 0.43, inputRate: 2, outputRate: 8, latency: 1050 },
  { name: 'gpt-4.1-mini', share: 0.31, inputRate: 0.4, outputRate: 1.6, latency: 620 },
  { name: 'claude-sonnet-4', share: 0.18, inputRate: 3, outputRate: 15, latency: 1320 },
  { name: 'gemini-2.5-flash', share: 0.08, inputRate: 0.3, outputRate: 2.5, latency: 480 },
];

const round = (value, digits = 6) => Number(value.toFixed(digits));
const nonNegative = (value, fallback = 0) => {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.min(number, Number.MAX_SAFE_INTEGER) : fallback;
};
const count = (value) => Math.round(nonNegative(value));
const sum = (rows, field) => rows.reduce((total, row) => Math.min(Number.MAX_SAFE_INTEGER, total + nonNegative(row?.[field])), 0);

function shanghaiDate(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function seededRandom(seed) {
  let state = 2166136261;
  for (const character of seed) state = Math.imul(state ^ character.charCodeAt(0), 16777619);
  return () => {
    state += 0x6d2b79f5;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDay(date) {
  const random = seededRandom(date);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const volume = (170 + Math.floor(random() * 130)) * (weekday === 0 || weekday === 6 ? 0.72 : 1);
  const models = MODEL_PROFILES.map((profile) => {
    const requests = Math.max(1, Math.round(volume * profile.share * (0.8 + random() * 0.4)));
    const inputTokens = requests * (820 + Math.floor(random() * 860));
    const outputTokens = requests * (180 + Math.floor(random() * 340));
    const cacheTokens = Math.floor(inputTokens * (0.16 + random() * 0.2));
    const cost = round((inputTokens * profile.inputRate + outputTokens * profile.outputRate) / 1_000_000);
    const errors = Math.floor(requests * (0.005 + random() * 0.016));
    const latencyMs = Math.round(profile.latency * (0.85 + random() * 0.35));
    return { name: profile.name, requests, inputTokens, outputTokens, cacheTokens, cost, errors, latencyMs };
  });
  return {
    date,
    models,
    cost: round(sum(models, 'cost')),
    requests: sum(models, 'requests'),
    tokens: sum(models, 'inputTokens') + sum(models, 'outputTokens'),
  };
}

/**
 * Normalize the summary exposed by an API response without allowing NaN,
 * negative values, or Infinity into chart layouts. Daily/model totals take
 * precedence over stale summary totals when those arrays are present.
 */
export function summarizeUsage(data = {}) {
  const source = data && typeof data === 'object' ? data : {};
  const existing = source.summary && typeof source.summary === 'object' ? source.summary : source;
  const daily = Array.isArray(source.daily) ? source.daily : null;
  const models = Array.isArray(source.models) ? source.models : null;
  const inputTokens = count(models ? sum(models, 'inputTokens') : existing.inputTokens);
  const outputTokens = count(models ? sum(models, 'outputTokens') : existing.outputTokens);
  return {
    cost: round(daily ? sum(daily, 'cost') : models ? sum(models, 'cost') : nonNegative(existing.cost)),
    requests: count(daily ? sum(daily, 'requests') : models ? sum(models, 'requests') : existing.requests),
    inputTokens,
    outputTokens,
    cacheTokens: Math.min(inputTokens, count(existing.cacheTokens)),
    successRate: Math.min(100, nonNegative(existing.successRate)),
    averageLatencyMs: count(existing.averageLatencyMs),
  };
}

export function createDemoData(days = 7) {
  const period = [7, 30, 90].includes(Number(days)) ? Number(days) : 7;
  const today = shanghaiDate(new Date());
  const todayUtc = Date.parse(`${today}T00:00:00Z`);
  const records = Array.from({ length: period }, (_, index) => {
    const date = new Date(todayUtc - (period - index - 1) * DAY_MS).toISOString().slice(0, 10);
    return makeDay(date);
  });
  const models = MODEL_PROFILES.map(({ name }) => {
    const rows = records.flatMap((day) => day.models.filter((model) => model.name === name));
    return {
      name,
      requests: sum(rows, 'requests'),
      cost: round(sum(rows, 'cost')),
      inputTokens: sum(rows, 'inputTokens'),
      outputTokens: sum(rows, 'outputTokens'),
    };
  }).sort((left, right) => right.cost - left.cost);
  const daily = records.map(({ date, cost, requests, tokens }) => ({ date, cost, requests, tokens }));
  const modelDays = records.flatMap((day) => day.models);
  const requests = sum(daily, 'requests');
  const summary = summarizeUsage({
    daily,
    models,
    summary: {
      cacheTokens: sum(modelDays, 'cacheTokens'),
      successRate: round(((requests - sum(modelDays, 'errors')) / requests) * 100, 2),
      averageLatencyMs: Math.round(modelDays.reduce((total, model) => total + model.latencyMs * model.requests, 0) / requests),
    },
  });

  // Quota is the current calendar month's spend, independent of chart period.
  const monthDays = Number(today.slice(-2));
  const monthCost = Array.from({ length: monthDays }, (_, index) => {
    const date = new Date(todayUtc - index * DAY_MS).toISOString().slice(0, 10);
    return makeDay(date).cost;
  }).reduce((total, cost) => total + cost, 0);

  // Records use a fixed completed hour on the preceding day, so demo rows are
  // deterministic and can never appear to be in the future after midnight.
  const previousDate = new Date(todayUtc - DAY_MS).toISOString().slice(0, 10);
  const recentRandom = seededRandom(`${previousDate}:recent`);
  const recentBase = Date.parse(`${previousDate}T23:50:00+08:00`);
  const recent = Array.from({ length: 12 }, (_, index) => {
    const profile = MODEL_PROFILES[index % MODEL_PROFILES.length];
    const inputTokens = 640 + Math.floor(recentRandom() * 1680);
    const outputTokens = 80 + Math.floor(recentRandom() * 720);
    const status = index === 8 ? 'error' : 'success';
    return {
      id: `demo-${previousDate.replaceAll('-', '')}-${String(index + 1).padStart(4, '0')}`,
      time: new Date(recentBase - index * 187_000).toISOString(),
      model: profile.name,
      inputTokens: status === 'error' ? 0 : inputTokens,
      outputTokens: status === 'error' ? 0 : outputTokens,
      cost: status === 'error' ? 0 : round((inputTokens * profile.inputRate + outputTokens * profile.outputRate) / 1_000_000),
      latencyMs: Math.round(profile.latency * (0.72 + recentRandom() * 0.68)),
      status,
    };
  });
  return {
    meta: { source: 'demo', updatedAt: new Date(`${today}T00:00:00+08:00`).toISOString() },
    key: { name: '演示项目', masked: 'sk-demo-••••••••7k2x', status: 'active' },
    summary,
    quota: { limit: 120, used: round(monthCost) },
    daily,
    models,
    recent,
  };
}

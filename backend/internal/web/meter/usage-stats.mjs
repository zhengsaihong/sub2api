const TIMEZONE = 'Asia/Shanghai';
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const TOKEN_FIELDS = ['requests', 'inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'totalTokens'];

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !date(value.slice(0, 10))) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) ? parsed.toISOString() : null;
}

function modelName(value, apiKey) {
  if (typeof value !== 'string') return '未知模型';
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!name || (apiKey && name.includes(apiKey)) || /\b(?:sk-|Bearer\s+|eyJ[A-Za-z0-9_-]*\.)/i.test(name)) return '未知模型';
  return name.slice(0, 160);
}

function metrics(value) {
  const input = record(value);
  const output = Object.fromEntries(TOKEN_FIELDS.map((name) => [name, count(input[name])]));
  // No requests has no average duration, even when an upstream COALESCE returns 0.
  output.averageLatencyMs = output.requests > 0 ? amount(input.averageLatencyMs) : null;
  return output;
}

/** Dates include today, matching the native endpoint's inclusive end_date. */
export function usageDateRange(now = new Date()) {
  const observed = new Date(now);
  if (!Number.isFinite(observed.valueOf())) throw new TypeError('Invalid usage time.');
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(observed);
  const part = (type) => parts.find((item) => item.type === type).value;
  const endDate = `${part('year')}-${part('month')}-${part('day')}`;
  const startDate = new Date(Date.parse(endDate + 'T00:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10);
  return { startDate, endDate };
}

/** Public browser-safe schema. Unknown statistics remain null, never fabricated. */
export function normalizeUsageStats(value, { apiKey = '' } = {}) {
  const input = record(value);
  const realtime = record(input.realtime);
  let models = null;
  if (Array.isArray(input.models) && input.models.length <= 1000 && input.models.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))) {
    models = input.models.map((row) => ({
      name: modelName(row.name, apiKey),
      ...Object.fromEntries(TOKEN_FIELDS.map((name) => [name, count(row[name])])),
      cost: amount(row.cost),
    })).sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1));
  }
  return {
    today: metrics(input.today), total: metrics(input.total),
    realtime: { rpm: count(realtime.rpm), tpm: count(realtime.tpm), windowMinutes: 5 },
    models,
    modelPeriod: '近7天', modelStartDate: date(input.modelStartDate), modelEndDate: date(input.modelEndDate),
    timezone: TIMEZONE, updatedAt: timestamp(input.updatedAt),
  };
}

function nativeMetrics(value) {
  const row = record(value);
  return { requests: row.requests, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    cacheWriteTokens: row.cache_creation_tokens, cacheReadTokens: row.cache_read_tokens,
    totalTokens: row.total_tokens, averageLatencyMs: null };
}

/** Native /v1/usage statistics are filtered by the authenticated API key. */
export function normalizeSub2ApiUsageStats(payload, { now = new Date(), apiKey = '' } = {}) {
  const raw = record(payload);
  const usage = record(raw.usage);
  const range = usageDateRange(now);
  const total = nativeMetrics(usage.total);
  total.averageLatencyMs = usage.average_duration_ms;
  const models = Array.isArray(raw.model_stats) && raw.model_stats.length <= 1000
    && raw.model_stats.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
    ? raw.model_stats.map((row) => ({ ...nativeMetrics(row), name: row.model, cost: row.actual_cost })) : null;
  return normalizeUsageStats({
    today: nativeMetrics(usage.today), total,
    realtime: { rpm: usage.rpm, tpm: usage.tpm }, models,
    modelStartDate: range.startDate, modelEndDate: range.endDate,
    updatedAt: new Date(now).toISOString(),
  }, { apiKey });
}

/** Pure rendering helpers shared by the browser and regression tests. */

const DAY_MS = 86_400_000;
const MAX_DAYS = 90;
const MIN_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
const MAX_DATE_MS = Date.parse('9999-12-31T00:00:00Z');

function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(time) || time < MIN_DATE_MS || time > MAX_DATE_MS) return null;
  return new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

function numeric(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function tokenCount(value) {
  const number = numeric(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

function boundedDays(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? Math.min(MAX_DAYS, number) : 7;
}

/**
 * Build a real calendar axis rather than compressing sparse dates into adjacent
 * positions. Missing measurements stay null so the chart can break its path.
 * Metadata wins; otherwise the existing daily range is used. With only one
 * boundary available the requested period supplies the other boundary.
 * If an upstream range is too wide, retain its most recent 90 calendar days.
 */
export function prepareTrendRows(data, days = 7) {
  const source = data && typeof data === 'object' ? data : {};
  const daily = Array.isArray(source.daily) ? source.daily : [];
  const byDate = new Map();
  const dates = [];
  for (const row of daily) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const time = dateValue(row.date);
    if (time === null) continue;
    // Duplicate dates are not safe to add together. Keep the first complete
    // record without silently doubling usage; the upstream adapter rejects them.
    if (!byDate.has(row.date)) {
      byDate.set(row.date, row);
      dates.push(time);
    }
  }
  dates.sort((left, right) => left - right);
  const requestedDays = boundedDays(days);
  const metaStart = dateValue(source.meta?.startDate);
  const metaEnd = dateValue(source.meta?.endDate);
  let start = metaStart ?? dates[0] ?? null;
  let end = metaEnd ?? dates.at(-1) ?? null;

  if (start === null && end === null) return [];
  if (start === null) start = Math.max(MIN_DATE_MS, end - (requestedDays - 1) * DAY_MS);
  if (end === null) end = Math.min(MAX_DATE_MS, start + (requestedDays - 1) * DAY_MS);
  if (start > end) return [];
  start = Math.max(start, end - (MAX_DAYS - 1) * DAY_MS);

  const length = Math.floor((end - start) / DAY_MS) + 1;
  return Array.from({ length }, (_, index) => {
    const date = new Date(start + index * DAY_MS).toISOString().slice(0, 10);
    const existing = byDate.get(date);
    return {
      ...(existing || {}),
      date,
      cost: numeric(existing?.cost),
      requests: numeric(existing?.requests),
      tokens: numeric(existing?.tokens),
    };
  });
}

/**
 * Live totals must come from the upstream's authoritative total_tokens field.
 * Cache accounting differs by provider, so no live total is guessed from input,
 * output, or cache subtotals. In demo mode cache is already part of input.
 */
export function totalTokens(data) {
  const summary = data?.summary;
  if (!summary || typeof summary !== 'object') return null;
  const total = tokenCount(summary.totalTokens);
  if (data.meta?.source === 'live') return total;
  if (data.meta?.source !== 'demo') return null;
  if (total !== null) return total;
  const input = tokenCount(summary.inputTokens);
  const output = tokenCount(summary.outputTokens);
  if (input === null || output === null) return null;
  const result = input + output;
  return Number.isSafeInteger(result) ? result : null;
}

/** Quote every CSV cell and neutralize formulas, even after leading whitespace. */
export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s\u0000-\u001f]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

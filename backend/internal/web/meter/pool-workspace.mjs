export const MAX_POOLS = 20;

/** Keep the same API-key format as the single-pool query form. */
export function validPoolKey(key) {
  return typeof key === 'string' && /^[\x21-\x7e]{8,512}$/.test(key);
}

function cleanAlias(alias) {
  if (typeof alias !== 'string') throw new TypeError('Pool alias must be text.');
  return alias.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function invalidateQuery(entry) {
  // Increment before aborting: even a response already being decoded is stale.
  entry.queryId += 1;
  entry.abort?.abort();
  entry.abort = null;
  entry.busy = false;
}

function clearQueryData(entry) {
  invalidateQuery(entry);
  Object.assign(entry, {
    pool: null, summary: null, source: 'empty', retrievedAt: null,
    refreshError: false, autoPaused: false, lastAttemptAt: 0, error: '',
  });
}

/**
 * A browser-session workspace. Keys and response data are held in memory only.
 * Entries stay independent even when two pools contain the same upstream account.
 * Hidden entries retain reset locks until this workspace is explicitly cleared;
 * re-adding their key cannot erase a pending/uncertain operation.
 */
export function createPoolWorkspace() {
  const entries = new Map();
  const hidden = new Map();
  let activeId = null;
  let sequence = 0;

  const findByKey = (key) => {
    if (typeof key !== 'string') return undefined;
    const normalized = key.trim();
    return [...entries.values()].find((entry) => entry.key === normalized);
  };

  return Object.freeze({
    get entries() { return [...entries.values()]; },
    get activeId() { return activeId; },
    get active() { return entries.get(activeId) ?? null; },
    get size() { return entries.size; },
    get(id) { return entries.get(id); },
    findByKey,
    add(key, { alias = '' } = {}) {
      if (typeof key !== 'string') throw new TypeError('Pool key must be text.');
      const normalized = key.trim();
      if (!validPoolKey(normalized)) throw new TypeError('Invalid API key.');
      const existing = findByKey(normalized);
      if (existing) return existing;
      if (entries.size >= MAX_POOLS) throw new RangeError('At most 20 pools can be managed at once.');
      const label = cleanAlias(alias);
      let entry = hidden.get(normalized);
      if (entry) {
        hidden.delete(normalized);
        if (label) entry.alias = label;
      } else {
        entry = {
          id: 'pool-' + (++sequence), key: normalized, alias: label,
          pool: null, summary: null, source: 'empty', retrievedAt: null,
          refreshError: false, autoPaused: false, lastAttemptAt: 0,
          busy: false, abort: null, queryId: 0, error: '',
          resetOperations: new Map(),
        };
      }
      entries.set(entry.id, entry);
      if (activeId === null) activeId = entry.id;
      return entry;
    },
    setActive(id) {
      if (id === null) { activeId = null; return null; }
      const entry = entries.get(id);
      if (!entry) throw new RangeError('Unknown pool.');
      activeId = id;
      return entry;
    },
    rename(id, alias) {
      const entry = entries.get(id);
      if (!entry) throw new RangeError('Unknown pool.');
      entry.alias = cleanAlias(alias);
      return entry;
    },
    remove(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      clearQueryData(entry);
      entries.delete(id);
      hidden.set(entry.key, entry);
      if (activeId === id) activeId = entries.keys().next().value ?? null;
      return true;
    },
    clear() {
      for (const entry of [...entries.values(), ...hidden.values()]) {
        clearQueryData(entry);
        entry.key = '';
        entry.alias = '';
        entry.resetOperations.clear();
      }
      entries.clear();
      hidden.clear();
      activeId = null;
    },
  });
}

/** Refresh independently; one failed pool never prevents the remaining queries. */
export async function runPoolQueue(entries, worker, { concurrency = 3 } = {}) {
  if (typeof worker !== 'function') throw new TypeError('A pool worker is required.');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new TypeError('Concurrency must be a positive integer.');
  const pending = Array.from(entries);
  const results = new Array(pending.length);
  let next = 0;
  async function run() {
    while (next < pending.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await worker(pending[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, concurrency, pending.length) }, run));
  return results;
}

import { normalizeAccountPool, summarizeAccountPool, createFullDemoPool, formatReset, effectiveWindowRemaining, effectiveWindowResetAt, weeklyQuotaExhausted } from './account-pool.mjs';
import { csvCell } from './portal-utils.mjs';
import { sortAccounts, quotaTone, quotaColor, quotaWindowView } from './account-view.mjs';
import { createPoolWorkspace, validPoolKey, runPoolQueue, MAX_POOLS } from './pool-workspace.mjs';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const resetTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const STATUS = { available: '可用', cooling: '冷却中', unavailable: '不可用', unknown: '未知' };
const SYNC_ERRORS = {
  token_revoked: '授权失效', authentication: '授权异常', forbidden: '查询受限',
  compliance_required: '查询暂停', rate_limited: '稍后重试',
  missing_window: '额度未返回', invalid_window: '额度异常',
  upstream_unavailable: '查询失败', timeout: '查询超时', network: '连接失败',
  http_error: '查询失败', invalid_response: '查询失败', internal_error: '查询失败',
};
const REFRESH_MS = 60_000;
const workspace = createPoolWorkspace();
const state = {
  pool: null, summary: null, source: 'empty', activeKey: '', retrievedAt: null,
  status: 'all', search: '', sort: 'default', sortDirection: 'asc', page: 1, pageSize: 20,
  busy: false, abort: null, queryId: 0, toastTimer: null,
  lastAttemptAt: 0, refreshError: false, autoPaused: false,
  quotaResetConfigured: null, configRequest: null, configRetryAt: 0, configFailures: 0,
  resetOperations: new Map(), resetSelection: null,
  refreshingAll: false,
};
const POOL_STATE_FIELDS = ['pool', 'summary', 'source', 'retrievedAt', 'refreshError', 'autoPaused', 'lastAttemptAt', 'busy', 'abort', 'queryId', 'resetOperations'];
const number = (value) => numberFormat.format(value);
const percent = (value) => value === null ? '未同步' : number(value) + '%';
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const maskKey = (key) => '••••••••' + key.slice(-4);
const setText = (selector, value) => { $(selector).textContent = value; };
const REMEMBERED_KEY_STORAGE = 'qinglan-meter:last-key:v1';
function rememberPoolKey(entry) {
  if (!validPoolKey(entry?.key)) return;
  try {
    window.localStorage.setItem(REMEMBERED_KEY_STORAGE, JSON.stringify({ version: 1, key: entry.key, alias: entry.alias }));
    setText('#key-hint', '密钥保存在此浏览器，清空输入可删除');
  } catch {
    setText('#key-hint', '浏览器未允许保存密钥，关闭后需重新输入');
  }
}
function forgetRememberedKey() {
  try { window.localStorage.removeItem(REMEMBERED_KEY_STORAGE); } catch {}
}
function restoreRememberedKey() {
  let saved;
  try {
    const raw = window.localStorage.getItem(REMEMBERED_KEY_STORAGE);
    if (!raw) return;
    if (raw.length > 4096) throw new Error('Invalid saved key');
    saved = JSON.parse(raw);
    if (saved?.version !== 1 || !validPoolKey(saved.key) || typeof saved.alias !== 'string' || saved.alias.length > 80) {
      throw new Error('Invalid saved key');
    }
  } catch { forgetRememberedKey(); return; }
  $('#api-key').value = saved.key;
  $('#pool-alias').value = saved.alias;
  resetKeyVisibility();
  return queryPool(saved.key);
}
function dateTime(value) {
  if (!value) return '未提供';
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? timeFormat.format(date) : '未提供';
}
function notify(message) {
  clearTimeout(state.toastTimer);
  setText('#toast', message);
  $('#toast').hidden = false;
  state.toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4000);
}
function showError(message) {
  setText('#form-message', message);
  $('#form-message').hidden = false;
}
function clearError() {
  $('#form-message').hidden = true;
  $('#api-key').removeAttribute('aria-invalid');
}
function setBusy(busy) {
  state.busy = busy;
  document.body.classList.toggle('busy', busy);
  $('#query-button').disabled = busy;
  $$('[data-refresh]').forEach((button) => {
    button.disabled = busy;
    button.setAttribute('aria-busy', String(busy));
  });
  setText('#manual-refresh-button span', busy ? '刷新中…' : '手动刷新');
  $('#key-form').setAttribute('aria-busy', String(busy));
  setText('#query-button span', busy ? '查询中…' : '查询号池');
  renderMeta();
  if (state.pool && state.summary) renderTable();
}
function loadPoolEntry(entry) {
  for (const field of POOL_STATE_FIELDS) state[field] = entry[field];
  state.activeKey = entry.key;
}
function savePoolEntry() {
  const entry = workspace.active;
  if (entry && state.activeKey === entry.key) {
    entry.resetOperations = state.resetOperations;
  }
}
function currentEntry(entry) {
  return workspace.get(entry.id) === entry && workspace.activeId === entry.id
    && $('#api-key').value.trim() === entry.key;
}
function displayPoolEntry(entry) {
  if (!currentEntry(entry)) return;
  loadPoolEntry(entry);
  setBusy(entry.busy);
  if (entry.error) showError(entry.error + (entry.pool ? ' 下方保留上次成功查询结果。' : ''));
  else clearError();
  renderAll();
}
function switchPool(id) {
  const entry = workspace.get(id);
  if (!entry) return;
  savePoolEntry();
  closeQuotaReset();
  workspace.setActive(id);
  $('#api-key').value = entry.key;
  $('#pool-alias').value = entry.alias;
  rememberPoolKey(entry);
  resetKeyVisibility();
  resetFilters();
  displayPoolEntry(entry);
  renderWorkspace();
}
function poolTitle(entry) { return entry.alias || entry.pool?.name || '待查询号池'; }
function hasUnresolvedReset(entry) {
  return [...entry.resetOperations.values()].some((operation) =>
    !['succeeded', 'not_needed'].includes(operation.status) && !resetRejectedWithoutExecution(operation));
}
function miniQuota(entry, name, label) {
  const info = entry.summary?.[name];
  const value = entry.summary?.purchasedCount === 0 ? '0%'
    : !info || !info.knownCount ? '未同步'
    : (info.unknownCount ? '至少 ' : '') + percent(info.knownRemainingPercent);
  const ratio = info?.capacityPercent && info.knownCount ? Math.min(100, info.knownRemainingPercent / info.capacityPercent * 100) : 0;
  return '<div class="pool-mini-quota"><span>' + label + '</span><strong>' + esc(value) + '</strong>'
    + '<div class="pool-mini-track" aria-hidden="true"><i style="width:' + ratio + '%;background:' + quotaColor(info?.knownCount ? ratio : null) + '"></i></div></div>';
}
function renderWorkspace() {
  const entries = workspace.entries;
  $('#pool-workspace').hidden = entries.length === 0;
  setText('#workspace-count', number(entries.length) + ' / ' + MAX_POOLS);
  $('#refresh-all').disabled = state.refreshingAll || entries.length === 0;
  $('#refresh-all').setAttribute('aria-busy', String(state.refreshingAll));
  setText('#refresh-all span', state.refreshingAll ? '全部刷新中…' : '刷新全部');
  $('#pool-cards').innerHTML = entries.map((entry) => {
    const summary = entry.summary;
    const old = entry.pool?.updatedAt && Date.now() - Date.parse(entry.pool.updatedAt) > 5 * 60_000;
    const status = entry.busy ? '查询中…' : entry.error ? entry.pool ? '刷新失败 · 保留上次数据' : '查询失败'
      : old ? '数据待更新' : entry.pool ? '已同步' : '待查询';
    const statuses = summary ? '<div class="pool-card-count"><strong>' + number(summary.purchasedCount) + '</strong><span>个账号</span></div>'
      + '<div class="pool-card-statuses"><span><i class="status-dot available"></i>可用 ' + number(summary.statusCounts.available) + '</span>'
      + '<span>冷却 ' + number(summary.statusCounts.cooling) + '</span><span>不可用 ' + number(summary.statusCounts.unavailable) + '</span>'
      + (summary.statusCounts.unknown ? '<span>未知 ' + number(summary.statusCounts.unknown) + '</span>' : '') + '</div>' : '<p class="pool-card-await">' + esc(entry.error || '正在读取账号和额度') + '</p>';
    return '<article class="pool-card' + (workspace.activeId === entry.id ? ' is-selected' : '') + (entry.error || old ? ' is-stale' : '') + '">'
      + '<button type="button" class="pool-card-select" data-pool-select="' + entry.id + '" aria-pressed="' + (workspace.activeId === entry.id) + '">'
      + '<div class="pool-card-heading"><strong title="' + esc(poolTitle(entry)) + '">' + esc(poolTitle(entry)) + '</strong><span>' + (workspace.activeId === entry.id ? '当前查看' : '查看明细') + '</span></div>'
      + '<span class="pool-card-key">' + esc(maskKey(entry.key)) + '</span>' + statuses
      + '<div class="pool-card-quotas">' + miniQuota(entry, 'fiveHour', '5 小时') + miniQuota(entry, 'weekly', '一周') + '</div>'
      + '</button><div class="pool-card-foot"><span role="status"' + (entry.error ? ' title="' + esc(entry.error) + '"' : '') + '>' + esc(status)
      + (entry.retrievedAt ? ' · ' + esc(dateTime(entry.retrievedAt)) : '') + '</span>'
      + '<button type="button" class="text-button pool-remove" data-pool-remove="' + entry.id + '" aria-label="移除' + esc(poolTitle(entry)) + '">移除</button></div></article>';
  }).join('');
}
function removePool(id) {
  const entry = workspace.get(id);
  if (!entry) return;
  if (hasUnresolvedReset(entry)) {
    notify('此号池有重置结果待确认，请先查询原操作结果。切换号池不会取消重置。');
    return;
  }
  const wasActive = workspace.activeId === id;
  workspace.remove(id);
  if (wasActive) {
    const next = workspace.active;
    if (next) switchPool(next.id);
    else { forgetRememberedKey(); showEmptyQuery(); }
  }
  renderWorkspace();
}
async function refreshAllPools(automatic = false, entries = workspace.entries) {
  if (state.refreshingAll) return;
  state.refreshingAll = true;
  renderWorkspace();
  try {
    await runPoolQueue(entries, async (entry) => {
      if (workspace.get(entry.id) !== entry || entry.busy) return;
      await queryPool(entry.key, { automatic: true, background: true });
    });
  } finally {
    state.refreshingAll = false;
    renderWorkspace();
    if (!automatic) notify('号池刷新完成，未成功的号池已单独标记。');
  }
}
function resetKeyVisibility() {
  $('#api-key').type = 'password';
  $('#toggle-key').setAttribute('aria-label', '显示密钥');
  $('#toggle-key').setAttribute('aria-pressed', 'false');
  $('#toggle-key use').setAttribute('href', '#i-eye');
}
function resetFilters() {
  state.status = 'all';
  state.search = '';
  state.sort = 'default';
  state.sortDirection = 'asc';
  state.page = 1;
  $('#account-search').value = '';
  $('#account-sort').value = 'default';
}

function renderMeta() {
  const { pool, source, summary } = state;
  const inputKey = $('#api-key').value.trim();
  const live = source === 'live' && pool && summary && inputKey === state.activeKey && Boolean(inputKey);
  const demo = source === 'demo' && pool && summary && !inputKey;
  const visible = Boolean(live || demo);
  $$('[data-query-results]').forEach((section) => { section.hidden = !visible; });
  $('#query-empty').hidden = visible;
  $$('[data-refresh]').forEach((button) => { button.disabled = !live || state.busy; });
  $('#source-badge').classList.toggle('is-live', Boolean(live));
  $('#source-badge').classList.toggle('is-demo', Boolean(demo));
  $('#source-badge').innerHTML = '<i></i>' + (live ? '真实数据' : demo ? '演示数据' : state.busy ? '查询中' : '待查询');
  if (!visible) {
    setText('#query-empty-title', state.busy ? '正在查询账号用量…' : inputKey ? '点击查询查看账号用量' : '请输入 API 密钥查询');
    setText('#query-empty-description', state.busy ? '查询完成后，将显示此密钥对应的账号和额度。' : '查询成功后，这里将显示账号状态、5 小时及一周剩余额度。');
    setText('#updated-at', 'Asia/Shanghai');
    return;
  }
  if (demo) {
    setText('#package-name', pool.name);
    $('#package-name').title = pool.name;
    setText('#account-label', '演示数据');
    $('#data-notice').classList.toggle('is-stale', false);
    $('#data-notice').hidden = false;
    setText('#data-notice span', '当前为 5 个满额账号的演示数据，仅展示页面效果。请输入 API 密钥查询真实账号用量。');
    setText('#pool-updated', '演示数据 · 不代表真实账号状态');
    setText('#updated-at', '演示数据 · Asia/Shanghai');
    setText('#pool-count', number(summary.purchasedCount));
    return;
  }
  const staleTime = live && pool.updatedAt && Date.now() - Date.parse(pool.updatedAt) > 5 * 60_000;
  setText('#package-name', workspace.active?.alias || pool.name);
  $('#package-name').title = pool.name;
  setText('#account-label', maskKey(state.activeKey));
  $('#data-notice').classList.toggle('is-stale', Boolean(state.refreshError || staleTime));
  $('#data-notice').hidden = !(state.refreshError || staleTime);
  const notice = state.refreshError
      ? '刷新未成功，保留密钥 ' + maskKey(state.activeKey) + ' 上次成功查询结果；请勿视为实时状态。'
      : staleTime
        ? '数据源超过 5 分钟未更新。以下是最近一次上报的状态，不代表当前可用情况。'
        : '仅展示此密钥分配的账号。周额度耗尽时，5 小时暂不可用。';
  setText('#data-notice span', notice);
  const sync = pool.updatedAt ? dateTime(pool.updatedAt) + ' 更新' : '同步时间未知';
  const refreshNote = !$('#auto-refresh').checked ? '自动刷新已关闭'
      : state.autoPaused ? '自动刷新已暂停，请重新查询'
        : $('#api-key').value.trim() !== state.activeKey ? '密钥编辑中，自动刷新已暂停'
          : document.hidden ? '暂停自动刷新' : '每 60 秒刷新';
  setText('#pool-updated', sync + ' · ' + refreshNote);
  setText('#updated-at', (live && state.retrievedAt ? '最近查询 ' + dateTime(state.retrievedAt) + ' · ' : '') + 'Asia/Shanghai');
  setText('#pool-count', number(summary.purchasedCount));
}

function renderStats() {
  const { pool, summary } = state;
  setText('#metric-total', number(summary.purchasedCount));
  for (const status of ['available', 'cooling', 'unavailable']) {
    setText('#metric-' + status, number(summary.statusCounts[status]));
  }
  setText('#total-caption', summary.missingCount
    ? '已同步 ' + number(summary.reportedCount) + ' 个 · ' + number(summary.missingCount) + ' 个待同步'
    : '满额 ' + number(summary.purchasedCount * 100) + '%');
  const unknown = summary.statusCounts.unknown;
  $('#unknown-notice').hidden = unknown === 0;
  setText('#unknown-notice', number(unknown) + ' 个账号状态待同步'
    + (summary.missingCount ? '，其中 ' + number(summary.missingCount) + ' 个尚未返回账号资料' : '')
    + '。');
  $('#unknown-tab').hidden = unknown === 0;
  if (!unknown && state.status === 'unknown') state.status = 'all';
  setText('#tab-all', number(summary.purchasedCount));
  for (const status of Object.keys(STATUS)) setText('#tab-' + status, number(summary.statusCounts[status]));
}

function renderCapacity(name, prefix) {
  const { pool, summary } = state;
  const info = summary[name];
  const view = quotaWindowView(pool, name);
  const issue = windowIssue(name);
  const notProvided = pool.accounts.filter((account) => missingWindow(account, name)).length;
  const allNotProvided = notProvided > 0 && notProvided === pool.purchasedCount;
  const weeklyBlocked = name === 'fiveHour' ? pool.accounts.filter(weeklyQuotaExhausted).length : 0;
  const total = $('#' + prefix + '-total');
  const remainingRatio = view.remainingRatio;
  const card = total.closest('.capacity-card');
  card.dataset.tone = quotaTone(remainingRatio);
  card.style.setProperty('--quota-color', quotaColor(remainingRatio));
  total.classList.toggle('unknown-value', info.knownCount === 0 && info.unknownCount > 0);
  if (info.knownCount === 0 && info.unknownCount > 0) {
    total.textContent = issue === 'token_revoked' ? '账号授权失效' : issue ? SYNC_ERRORS[issue]
      : allNotProvided ? '未提供此窗口' : '尚未同步';
  } else if (info.totalRemainingPercent === null) {
    total.innerHTML = '<span class="at-least">已知至少</span>' + esc(percent(info.knownRemainingPercent));
  } else {
    total.textContent = percent(info.totalRemainingPercent);
  }
  setText('#' + prefix + '-capacity', percent(info.capacityPercent));
  setText('#' + prefix + '-state', !pool.purchasedCount ? '尚未分配账号'
    : !info.knownCount ? issue ? SYNC_ERRORS[issue] : allNotProvided ? '上游未提供' : '额度待同步'
      : info.unknownCount ? pool.accounts.some((account) => account[name].remainingPercent === null && account.syncError)
        ? '部分查询失败' : notProvided ? '部分窗口未提供' : '部分额度待同步'
        : weeklyBlocked ? weeklyBlocked === pool.purchasedCount ? '周额度耗尽 · 暂不可用' : '已扣除周额度耗尽账号'
          : name === 'fiveHour' ? '当前可用余量' : '当前剩余');
  setText('#' + prefix + '-coverage', number(info.knownCount) + ' / ' + number(pool.purchasedCount) + ' 已同步'
    + (view.skippedCount ? ' · 已跳过 ' + number(view.skippedCount) + ' 个' : ''));
  const equivalent = info.totalRemainingPercent === null ? info.knownRemainingPercent / 100 : info.equivalentAccounts;
  setText('#' + prefix + '-equivalent', !info.knownCount && info.unknownCount
    ? issue === 'token_revoked' ? '请联系服务商重新授权' : issue ? '稍后重试或联系服务商'
      : allNotProvided ? '以实际上报周期为准' : '等待服务提供窗口余量'
    : (info.unknownCount ? '至少约 ' : '约 ') + number(equivalent) + ' 个满额账号');
  const segments = $('#' + prefix + '-segments');
  const scrollable = view.accounts.length > 30;
  segments.classList.toggle('dense', view.accounts.length > 5);
  segments.classList.toggle('scrollable', scrollable);
  segments.classList.toggle('is-empty', view.accounts.length === 0);
  segments.style.setProperty('--slots', String(Math.max(1, Math.min(5, view.accounts.length))));
  if (scrollable) segments.setAttribute('tabindex', '0'); else segments.removeAttribute('tabindex');
  segments.setAttribute('role', 'img');
  const windowLabel = name === 'fiveHour' ? '5 小时' : '一周';
  segments.setAttribute('aria-label', windowLabel + '账号包剩余：'
    + (!info.knownCount && info.unknownCount ? issue ? SYNC_ERRORS[issue] : allNotProvided ? '上游未提供' : '额度待同步'
      : (info.unknownCount ? '已知至少 ' : '') + percent(info.knownRemainingPercent))
    + '，满额 ' + percent(info.capacityPercent) + '。显示 ' + number(view.accounts.length) + ' 个有效额度方块'
    + (view.skippedCount ? '，跳过 ' + number(view.skippedCount) + ' 个余量未知的账号' : '')
    + (weeklyBlocked ? '，' + number(weeklyBlocked) + ' 个账号周额度耗尽，5 小时暂不可用' : '')
    + (scrollable ? '，可滚动查看' : ''));
  segments.parentElement.querySelector('.capacity-scale > span:first-child').textContent =
    !pool.purchasedCount ? '尚未分配账号' : !view.accounts.length ? '等待有效额度数据'
      : '每格 1 个账号' + (scrollable ? ' · 可滚动查看' : '');
  segments.innerHTML = view.accounts.length ? view.accounts.map((account) => {
    const value = effectiveWindowRemaining(account, name);
    const blocked = name === 'fiveHour' && weeklyQuotaExhausted(account);
    const note = (blocked ? ' · 周额度已耗尽，5 小时暂不可用（5 小时原始余量 ' + percent(account.fiveHour.remainingPercent) + '）' : '')
      + (account.syncError ? ' · 上次额度，' + SYNC_ERRORS[account.syncError]
      : account.status === 'unavailable' ? ' · 账号不可用，上次上报额度' : '');
    return '<div class="capacity-segment ' + quotaTone(value) + '" style="--quota-color:' + quotaColor(value)
      + '" title="' + esc(account.label + ' · ' + percent(value) + note) + '">'
      + '<i style="width:' + value + '%"></i><span>' + esc(percent(value)) + '</span></div>';
  }).join('') : '<span class="capacity-empty">' + (pool.purchasedCount ? '暂无可展示的额度，账号明细仍保留' : '暂无账号') + '</span>';
}

function windowIssue(name) {
  const accounts = state.pool.accounts;
  if (!accounts.length || accounts.length !== state.pool.purchasedCount
    || accounts.some((account) => account[name].remainingPercent !== null || !SYNC_ERRORS[account.syncError])) return null;
  return accounts.every((account) => account.syncError === accounts[0].syncError)
    ? accounts[0].syncError : 'http_error';
}

function missingWindow(account, name) {
  const periods = account.reportedWindows;
  const seconds = name === 'fiveHour' ? 18_000 : 604_800;
  if (account.syncError || !periods || periods.includes(seconds)) return null;
  const labels = periods.map((period) => period === 18_000 ? '5 小时' : period === 604_800 ? '一周'
    : period % 86_400 === 0 ? number(period / 86_400) + '天' : '其他周期');
  return { detail: periods.length === 1 ? '仅' + labels[0] + '窗口' : '上游未提供',
    title: '上游返回' + labels.join('、') + '窗口，未提供' + (name === 'fiveHour' ? '5 小时' : '一周') + '额度。' };
}

function resetLabel(value) {
  const text = formatReset(value);
  return text === '未提供' ? '重置时间未知' : text === '等待同步' ? '等待同步' : compactDuration(text) + '后重置';
}
function compactDuration(value) {
  return value.replaceAll(' 天', '天').replaceAll(' 小时', '时').replaceAll(' 分钟', '分').replaceAll(' ', '');
}
function nearestReset(name) {
  const issue = windowIssue(name);
  if (issue) return issue === 'token_revoked' ? '待重新授权' : SYNC_ERRORS[issue];
  if (state.pool.accounts.length === state.pool.purchasedCount
    && state.pool.accounts.length && state.pool.accounts.every((account) => missingWindow(account, name))) return '上游未提供此窗口';
  const resets = quotaWindowView(state.pool, name).accounts
    .filter((account) => effectiveWindowRemaining(account, name) !== 100 && effectiveWindowResetAt(account, name))
    .map((account) => effectiveWindowResetAt(account, name)).sort();
  if (!resets.length) return '重置时间未知';
  const value = formatReset(resets[0]);
  return value === '等待同步' ? '到期 · 等待同步' : compactDuration(value) + '后最近重置';
}
function renderCountdowns() {
  if (!state.pool) return;
  if (state.source === 'demo') {
    setText('#five-reset', '演示满额');
    setText('#week-reset', '演示满额');
    return;
  }
  $$('[data-reset-at]').forEach((element) => { element.textContent = resetLabel(element.dataset.resetAt || null); });
  setText('#five-reset', nearestReset('fiveHour'));
  setText('#week-reset', nearestReset('weekly'));
}
function filteredAccounts() {
  if (!state.pool) return [];
  const search = state.search.trim().toLocaleLowerCase('zh-CN');
  const records = state.pool.accounts.filter((account) =>
    (state.status === 'all' || account.status === state.status)
    && (!search || account.label.toLocaleLowerCase('zh-CN').includes(search) || account.id.toLowerCase().includes(search)));
  return sortAccounts(records, state.sort, state.sortDirection);
}
function windowCell(account, name) {
  const value = effectiveWindowRemaining(account, name);
  const blocked = name === 'fiveHour' && weeklyQuotaExhausted(account);
  const error = SYNC_ERRORS[account.syncError];
  const missing = missingWindow(account, name);
  return '<div class="window-cell ' + quotaTone(value) + '" style="--quota-color:' + quotaColor(value) + '">'
    + '<div class="window-value"><strong' + (blocked ? ' title="' + esc('周额度已耗尽，5 小时暂不可用；5 小时原始余量 ' + percent(account.fiveHour.remainingPercent)) + '"'
      : missing ? ' title="' + esc(missing.title) + '"' : '') + '>'
    + esc(value === null ? error || (missing ? '未提供' : percent(value)) : percent(value)) + '</strong></div>'
    + '<div class="mini-track" aria-hidden="true"><span style="width:' + (value ?? 0) + '%"></span></div>'
    + (blocked ? '<small class="window-note">周额度耗尽 · 暂不可用</small>' : '') + '</div>';
}
function resetCell(account, name) {
  if (state.source === 'demo') return '<div class="reset-time"><span class="window-reset">满额示例</span></div>';
  if (name === 'fiveHour' && weeklyQuotaExhausted(account)) {
    const resetAt = effectiveWindowResetAt(account, name);
    return '<div class="reset-time" title="周额度恢复后方可使用；恢复情况以刷新结果为准。">'
      + '<span class="window-reset">等待周额度恢复</span>'
      + (resetAt ? '<time datetime="' + esc(resetAt) + '">' + esc(resetTimeFormat.format(new Date(resetAt))) + '</time>' : '<small>周重置时间未知</small>') + '</div>';
  }
  const { remainingPercent: value, resetAt } = account[name];
  const error = SYNC_ERRORS[account.syncError];
  const missing = missingWindow(account, name);
  const resetText = error ? value === null
    ? account.syncError === 'token_revoked' ? '待重新授权' : '请联系服务商'
    : '上次额度 · ' + error : missing ? missing.detail : resetLabel(resetAt);
  const resetTitle = error ? account.syncError === 'token_revoked'
    ? '账号授权已失效，请联系服务商重新授权。' : '最近额度查询未成功：' + error
    : missing ? missing.title : resetAt ? '预计重置 ' + dateTime(resetAt) + '（Asia/Shanghai）' : '数据源未提供重置时间';
  return '<div class="reset-time"><span class="window-reset"' + (error || missing ? '' : ' data-reset-at="' + esc(resetAt || '') + '"')
    + ' title="' + esc(resetTitle) + '">' + esc(resetText) + '</span>'
    + (resetAt && !error ? '<time datetime="' + esc(resetAt) + '">' + esc(resetTimeFormat.format(new Date(resetAt))) + '</time>' : '') + '</div>';
}
function quotaResetButton(account) {
  if (state.source === 'demo') return '<button type="button" class="quota-reset-button" data-quota-reset="' + esc(account.id) + '" disabled title="演示数据无法重置">演示不可重置</button>';
  releaseCompletedReset(account);
  const operation = state.resetOperations.get(account.id);
  const submitting = operation?.status === 'submitting';
  const canRetry = resetFinishedWithoutReset(operation);
  const canCheck = operation && !canRetry && ['pending', 'uncertain', 'failed'].includes(operation.status);
  const checking = canCheck && resetStatusChecking(operation);
  const disabled = state.source !== 'live' || !state.quotaResetConfigured || submitting
    || $('#api-key').value.trim() !== state.activeKey
    || (!canCheck && (operation?.status === 'succeeded' || !Number.isSafeInteger(account.resetCount) || account.resetCount < 1));
  const configUnknown = state.quotaResetConfigured === null;
  const label = submitting ? '重置中…' : checking ? '后台核查中…' : canCheck ? '查询重置结果' : operation?.status === 'succeeded' ? '已重置'
    : configUnknown ? state.configFailures ? '等待连接' : '连接中…' : '重置额度';
  const hint = state.source !== 'live' ? '请先查询账号用量'
    : $('#api-key').value.trim() !== state.activeKey ? '密钥已改变，请重新查询'
    : submitting ? '正在重置，可以继续操作其他账号' : operation?.status === 'succeeded' ? '本次重置已完成'
    : configUnknown ? '重置服务暂未连接，正在自动重试；也可以点击刷新用量'
    : !state.quotaResetConfigured ? '重置功能尚未启用' : checking ? '正在后台核查；点击可手动查询，不会再次消耗次数' : canCheck ? '仅查询结果，不会再次消耗次数'
      : operation?.status === 'not_needed' ? RESET_NOT_NEEDED_MESSAGE
      : canRetry ? RESET_ERROR_MESSAGES[operation.failureCode]
      : account.resetCount === 0 ? '没有可用重置次数' : !Number.isSafeInteger(account.resetCount) ? '重置次数尚未同步' : '消耗 1 次重置次数';
  return '<button type="button" class="quota-reset-button' + (submitting ? ' is-resetting' : '') + '" data-quota-reset="' + esc(account.id) + '"'
    + (submitting ? ' aria-busy="true"' : '')
    + (disabled ? ' disabled' : '') + ' title="' + esc(hint) + '">' + label + '</button>';
}
function releaseCompletedReset(account) {
  const operation = state.resetOperations.get(account.id);
  if (operation?.status === 'succeeded' && Number.isSafeInteger(account.resetCount)
    && Number.isSafeInteger(operation.previousCount) && account.resetCount < operation.previousCount
    && Date.now() - operation.completedAt >= 60_000) state.resetOperations.delete(account.id);
}
const RESET_ERROR_MESSAGES = {
  RESET_NO_CREDITS: '此账号没有可用的重置次数。',
  RESET_ACCOUNT_LOCKED: '上次重置结果待核查，已暂停再次提交。请联系服务商处理，无需在此等待。',
  RESET_SNAPSHOT_STALE: '重置次数正在更新，请稍后刷新再操作。',
  RESET_ACCOUNT_CHANGED: '账号或重置次数已变化，请刷新后重新确认。',
  RESET_PREVIEW_EXPIRED: '确认已过期，请刷新后重新操作。',
  RESET_RATE_LIMITED: '重置请求较多，请稍后再试。',
  QUOTA_RESET_FORBIDDEN: '当前密钥无法查看此账号，请重新查询账号包。',
  RESET_ACCOUNT_MAINTENANCE: '此账号正在维护或核查，暂时无法重置，请联系服务商。',
  RESET_SNAPSHOT_UNAVAILABLE: '可重置次数尚未同步完成，请稍后刷新。',
  RESET_SNAPSHOT_MISMATCH: '重置次数正在同步，请稍后刷新再操作。',
  RESET_AUTOMATIC_ENABLED: '此账号已启用自动重置，请联系服务商调整后再手动重置。',
  RESET_ACCOUNT_CONFLICT: '此账号存在重复记录，请联系服务商核查后重置。',
  RESET_IDENTITY_UNAVAILABLE: '此账号的授权信息不完整，请联系服务商处理。',
  RESET_NOT_AUTHORIZED: '无法验证账号归属或重置次数，请刷新后重试。',
  RESET_AUTH_REQUIRED: '请重新输入有效密钥。',
  RESET_NOT_CONFIGURED: '重置功能尚未启用。',
  QUOTA_RESET_CONFIG_INVALID: '重置服务配置异常，本次未提交，请联系服务商修复后重试。',
  RESET_ADMIN_AUTH_REJECTED: '重置服务的管理员凭据已失效，本次未执行、未消耗次数。请联系服务商修复配置后重新操作。',
  RESET_NATIVE_NOT_DISPATCHED: '重置请求未发送至上游，本次未执行、未消耗次数。请稍后重新确认操作。',
};
// These exact HTTP/code pairs are emitted before a native reset intent exists.
// Generic errors and failed status lookups never establish that a reset was skipped.
const RESET_PRE_INTENT_ERRORS = {
  RESET_ACCOUNT_CHANGED: 409, RESET_PREVIEW_EXPIRED: 409, RESET_SNAPSHOT_STALE: 409,
  RESET_NO_CREDITS: 409, RESET_SNAPSHOT_UNAVAILABLE: 409, RESET_SNAPSHOT_MISMATCH: 409,
  RESET_AUTOMATIC_ENABLED: 409, RESET_ACCOUNT_CONFLICT: 409, RESET_IDENTITY_UNAVAILABLE: 409,
  RESET_ACCOUNT_MAINTENANCE: 409, RESET_RATE_LIMITED: 429, RESET_NOT_CONFIGURED: 503,
  QUOTA_RESET_CONFIG_INVALID: 503,
};
function resetRejectedWithoutExecution(operation) {
  return operation?.status === 'failed'
    && ['RESET_ADMIN_AUTH_REJECTED', 'RESET_NATIVE_NOT_DISPATCHED'].includes(operation.failureCode);
}
const RESET_NOT_NEEDED_MESSAGE = '当前额度无需重置；重置次数以刷新结果为准。';
function resetFinishedWithoutReset(operation) {
  return operation?.status === 'not_needed' || resetRejectedWithoutExecution(operation);
}
function resetMessage(message) { setText('#quota-reset-message', message); }
function resetContextValid(selection) {
  return selection && state.source === 'live' && state.activeKey === selection.key
    && (!selection.operations || selection.operations === state.resetOperations)
    && $('#api-key').value.trim() === selection.key && state.pool.accounts.some((account) => account.id === selection.accountId);
}
function resetOperationCurrent(selection) {
  return selection && (selection.operations || state.resetOperations).get(selection.accountId)?.id === selection.operation?.id;
}
function resetDialogMatches(selection) {
  const current = state.resetSelection;
  return resetContextValid(selection) && current && current.key === selection.key
    && current.accountId === selection.accountId && current.operations === selection.operations
    && current.operation?.id === selection.operation?.id;
}
function resetFeedback(selection, message) {
  if (!resetContextValid(selection)) return;
  if (resetDialogMatches(selection)) resetMessage(message);
  else notify((selection.label || '账号 ' + selection.accountId) + '：' + message);
}

const RESET_STATUS_POLL_MS = 5000;
const RESET_STATUS_POLL_LIMIT = 12;
// A workspace owns its read-only checks; identical account IDs in other pools do not share jobs.
const resetStatusPolls = new WeakMap();
function resetPollContextValid(selection) {
  if (!resetOperationCurrent(selection)) return false;
  if (!selection.entry) return resetContextValid(selection);
  return workspace.get(selection.entry.id) === selection.entry && selection.entry.key === selection.key
    && selection.entry.resetOperations === selection.operations && selection.entry.source === 'live'
    && selection.entry.pool?.accounts.some((account) => account.id === selection.accountId);
}
function resetPollJob(selection) {
  return resetStatusPolls.get(selection.operations)?.get(selection.operation?.id);
}
function resetStatusChecking(operation) {
  const job = resetStatusPolls.get(state.resetOperations)?.get(operation?.id);
  return Boolean(job && !job.stopped);
}
function stopResetStatusPoll(selection) {
  const job = resetPollJob(selection);
  if (!job) return;
  clearTimeout(job.timer);
  job.timer = null;
  job.stopped = true;
}
function resetPendingMessage(operation, checking) {
  return operation.reconcilable === true
    ? checking ? '重置结果待确认，正在后台核查，可以继续操作其他账号。不会重复提交重置。'
      : '重置结果仍待确认，自动核查已暂停。可手动查询结果，请勿重复提交重置。'
    : '历史重置结果待核查：缺少确认回执，已暂停再次提交。请联系服务商处理，继续等待不会自动解除。';
}
function queueResetStatusPoll(selection) {
  const operation = selection.operations.get(selection.accountId);
  if (operation?.reconcilable !== true || !['pending', 'uncertain'].includes(operation.status)
    || !resetPollContextValid(selection)) return false;
  let jobs = resetStatusPolls.get(selection.operations);
  if (!jobs) { jobs = new Map(); resetStatusPolls.set(selection.operations, jobs); }
  let job = jobs.get(operation.id);
  if (!job) { job = { selection, attempts: 0, timer: null, inFlight: false, stopped: false }; jobs.set(operation.id, job); }
  if (job.stopped) return false;
  if (job.timer !== null || job.inFlight) return true;
  if (job.attempts >= RESET_STATUS_POLL_LIMIT) { stopResetStatusPoll(selection); return false; }
  job.timer = setTimeout(async () => {
    job.timer = null;
    if (!resetPollContextValid(job.selection)) { stopResetStatusPoll(job.selection); renderTable(); return; }
    job.inFlight = true;
    job.attempts += 1;
    try {
      const payload = await resetRequest(job.selection.accountId,
        'operations/' + encodeURIComponent(job.selection.operation.id), job.selection.key);
      if (resetPollContextValid(job.selection)) await applyResetResult(job.selection, payload.operation, { background: true });
    } catch {
      // A failed status read never unlocks or resubmits the original reset.
    } finally {
      job.inFlight = false;
      if (!job.stopped && !queueResetStatusPoll(job.selection)) {
        stopResetStatusPoll(job.selection);
        const current = job.selection.operations.get(job.selection.accountId);
        if (resetDialogMatches(job.selection) && ['pending', 'uncertain'].includes(current?.status)) {
          resetMessage(resetPendingMessage(current, false));
          $('#quota-reset-status').hidden = false;
        }
      }
      renderTable();
    }
  }, RESET_STATUS_POLL_MS);
  return true;
}
function hydrateResetOperations(entry, records) {
  if (!Array.isArray(records) || workspace.get(entry.id) !== entry || entry.source !== 'live') return;
  for (const record of records) {
    if (!record || typeof record.id !== 'string' || !record.id || typeof record.accountId !== 'string'
      || !['succeeded', 'not_needed', 'pending', 'uncertain', 'failed'].includes(record.status)) continue;
    const account = entry.pool?.accounts.find((row) => row.id === record.accountId);
    if (!account) continue;
    const previous = entry.resetOperations.get(record.accountId);
    if (previous && (previous.id !== record.id || ['succeeded', 'not_needed'].includes(previous.status)
      || resetRejectedWithoutExecution(previous))) continue;
    const operation = { ...record, ...(previous?.reconcilable === true ? { reconcilable: true } : {}),
      ...(record.status === 'succeeded' ? { completedAt: previous?.completedAt ?? Date.now(), previousCount: previous?.previousCount ?? account.resetCount } : {}) };
    entry.resetOperations.set(record.accountId, operation);
    const selection = { accountId: account.id, key: entry.key, label: account.label, operation,
      previousCount: account.resetCount, entry, operations: entry.resetOperations };
    if (['pending', 'uncertain'].includes(operation.status)) queueResetStatusPoll(selection);
    else stopResetStatusPoll(selection);
  }
}
async function resetRequest(accountId, action, key, body) {
  const response = await fetch(new URL('./api/accounts/' + encodeURIComponent(accountId) + '/quota-reset/' + action, import.meta.url), {
    method: body === undefined ? 'GET' : 'POST', credentials: 'omit', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(action === 'confirm' ? 115_000 : 30_000),
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error('重置服务暂不可用，请稍后查询结果或联系服务商。');
    const code = payload?.error?.code;
    if (typeof code === 'string' && Object.hasOwn(RESET_ERROR_MESSAGES, code)) {
      error.code = code;
      error.status = response.status;
      error.publicMessage = code === 'RESET_ADMIN_AUTH_REJECTED'
        ? '重置服务的管理员凭据异常，请联系服务商核查。若已提交，请查询原操作结果。'
        : RESET_ERROR_MESSAGES[code];
    }
    const retryAfter = response.headers?.get('Retry-After');
    if (payload?.error?.code === 'RESET_RATE_LIMITED' && /^\d{1,4}$/.test(retryAfter ?? '')) {
      error.publicMessage = '操作较多，请等待 ' + Math.max(1, Number(retryAfter)) + ' 秒后再试。';
    }
    throw error;
  }
  const operation = payload?.operation;
  if (action === 'current' && operation === null) return payload;
  if (!operation || typeof operation.id !== 'string' || operation.accountId !== accountId
    || !['prepared', 'succeeded', 'not_needed', 'pending', 'uncertain', 'failed'].includes(operation.status)) throw new Error('重置结果待确认，请联系服务商。');
  return payload;
}
async function recoverCurrentReset(selection) {
  const payload = await resetRequest(selection.accountId, 'current', selection.key);
  if (!resetContextValid(selection) || state.resetSelection !== selection || !payload.operation
    || payload.operation.status === 'prepared') return false;
  const previous = selection.operations.get(selection.accountId);
  if (previous && previous.id !== payload.operation.id) return false;
  selection.operation = payload.operation;
  if (!previous) selection.operations.set(selection.accountId, { ...payload.operation, status: 'uncertain' });
  await applyResetResult(selection, payload.operation);
  return true;
}
async function openQuotaReset(accountId) {
  if (state.resetSelection?.loading) return;
  const account = state.pool.accounts.find((row) => row.id === accountId);
  if (!account || state.source !== 'live' || !state.quotaResetConfigured || $('#api-key').value.trim() !== state.activeKey) return;
  releaseCompletedReset(account);
  let existing = state.resetOperations.get(accountId);
  if (resetFinishedWithoutReset(existing)) {
    if (!Number.isSafeInteger(account.resetCount) || account.resetCount < 1) return;
    // A new preview still requires a fresh user confirmation; never replay the failed POST.
    state.resetOperations.delete(accountId);
    existing = null;
  }
  if (['succeeded', 'submitting'].includes(existing?.status)) return;
  if (!existing && (!Number.isSafeInteger(account.resetCount) || account.resetCount < 1)) return;
  const selection = { accountId, key: state.activeKey, label: account.label, operation: existing || null, previousCount: account.resetCount, loading: true,
    entry: workspace.findByKey(state.activeKey), operations: state.resetOperations };
  state.resetSelection = selection;
  setText('#quota-reset-account', account.label);
  $('#quota-reset-confirm').hidden = true;
  $('#quota-reset-status').hidden = true;
  resetMessage(existing ? '正在查询重置结果…' : '正在核对可重置次数…');
  $('#quota-reset-dialog').showModal();
  renderTable();
  try {
    const payload = existing
      ? await resetRequest(accountId, 'operations/' + encodeURIComponent(existing.id), selection.key)
      : await resetRequest(accountId, 'prepare', selection.key, {});
    if (existing && resetOperationCurrent(selection) && payload.operation.status !== 'prepared') {
      if (payload.operation.id !== existing.id) throw new Error('Unexpected operation');
      await applyResetResult(selection, payload.operation);
      return;
    }
    if (!resetContextValid(selection) || state.resetSelection !== selection) return;
    if (existing && payload.operation.id !== existing.id) throw new Error('Unexpected operation');
    selection.operation = payload.operation;
    if (payload.operation.status === 'prepared' && !existing) {
      if (!Number.isSafeInteger(payload.resetCount) || payload.resetCount < 1
        || typeof payload.confirmationToken !== 'string' || !payload.confirmationToken
        || !Number.isFinite(Date.parse(payload.operation.expiresAt))) throw new Error('Invalid preparation');
      selection.confirmationToken = payload.confirmationToken;
      selection.previousCount = payload.resetCount;
      resetMessage('当前可重置 ' + number(payload.resetCount) + ' 次。本次操作将消耗 1 次，提交后无法撤销。额度恢复情况以平台返回结果为准。');
      $('#quota-reset-confirm').hidden = false;
    } else if (payload.operation.status === 'prepared') {
      selection.operation = existing;
      resetMessage('尚未确认重置结果，请联系服务商核查。此处不会重复提交重置。');
      $('#quota-reset-status').hidden = false;
    } else await applyResetResult(selection, payload.operation);
  } catch (error) {
    if (!existing && error.code === 'RESET_ACCOUNT_LOCKED' && error.status === 409) {
      try { if (await recoverCurrentReset(selection)) return; } catch { /* Keep the original lock and its safe guidance. */ }
    }
    if (resetContextValid(selection) && state.resetSelection === selection) {
      resetMessage(error.publicMessage || (existing ? '暂时无法查询结果。请稍后查询，不要重复提交重置。' : '暂时无法核对重置次数，请关闭后重试。'));
      if (existing) $('#quota-reset-status').hidden = false;
    }
  } finally {
    selection.loading = false; renderTable();
  }
}
async function applyResetResult(selection, operation, { background = false } = {}) {
  if (!resetOperationCurrent(selection) || operation.id !== selection.operation.id) return;
  const operations = selection.operations || state.resetOperations;
  const previous = operations.get(selection.accountId);
  if (['succeeded', 'not_needed'].includes(previous.status)) return;
  if (resetFinishedWithoutReset(previous) && operation.status !== 'succeeded' && !resetFinishedWithoutReset(operation)) return;
  operation = { ...operation, ...(previous.reconcilable === true ? { reconcilable: true } : {}) };
  operations.set(selection.accountId, { ...operation,
    ...(operation.status === 'succeeded' ? { completedAt: previous?.completedAt ?? Date.now(), previousCount: previous?.previousCount ?? selection.previousCount } : {}) });
  if (!['pending', 'uncertain'].includes(operation.status)) stopResetStatusPoll(selection);
  if (operation.status === 'succeeded') {
    resetFeedback(selection, operation.warning ? '重置已确认，额度/状态仍待同步。' : '重置成功，已消耗 1 次重置次数。');
    if (resetDialogMatches(selection)) {
      $('#quota-reset-confirm').hidden = true;
      $('#quota-reset-status').hidden = true;
    }
    renderTable();
    if (resetContextValid(selection) || selection.entry && workspace.get(selection.entry.id) === selection.entry) await queryPool(selection.key, { automatic: true, background: true });
    if (resetDialogMatches(selection)) resetMessage(operation.warning ? '重置已确认，额度/状态仍待同步。请稍后手动刷新。'
      : state.refreshError ? '重置成功；额度刷新暂未成功，请稍后手动刷新。' : '重置成功，账号额度已重新读取。');
  } else if (operation.status === 'not_needed') {
    resetFeedback(selection, RESET_NOT_NEEDED_MESSAGE);
    if (resetDialogMatches(selection)) {
      $('#quota-reset-confirm').hidden = true;
      $('#quota-reset-status').hidden = true;
    }
    renderTable();
    if (resetContextValid(selection) || selection.entry && workspace.get(selection.entry.id) === selection.entry) await queryPool(selection.key, { automatic: true, background: true });
  } else if (['pending', 'uncertain'].includes(operation.status)) {
    const message = resetPendingMessage(operation, queueResetStatusPoll(selection));
    if (!background) resetFeedback(selection, message);
    if (resetDialogMatches(selection)) {
      resetMessage(message);
      $('#quota-reset-status').hidden = false;
    }
  } else if (resetRejectedWithoutExecution(operation)) {
    resetFeedback(selection, RESET_ERROR_MESSAGES[operation.failureCode]);
    if (resetDialogMatches(selection)) {
      $('#quota-reset-confirm').hidden = true;
      $('#quota-reset-status').hidden = true;
    }
  } else resetFeedback(selection, '本次重置未完成，请联系服务商核查。');
  renderTable();
}
async function confirmQuotaReset() {
  const selection = state.resetSelection;
  if (selection?.loading || !resetContextValid(selection) || selection.operation?.status !== 'prepared'
    || state.resetOperations.has(selection.accountId)) return;
  if (Date.parse(selection.operation.expiresAt) <= Date.now()) { resetMessage('确认已过期，请关闭后重新操作。'); $('#quota-reset-confirm').hidden = true; return; }
  // Lock before the POST: a timeout must only lead to read-only status checks.
  const pending = { ...selection.operation, status: 'submitting', previousCount: selection.previousCount };
  state.resetOperations.set(selection.accountId, pending);
  selection.operation = pending;
  const confirmationToken = selection.confirmationToken;
  delete selection.confirmationToken;
  $('#quota-reset-confirm').hidden = true;
  closeQuotaReset();
  notify(selection.label + '：重置中，可以继续操作其他账号。');
  renderTable();
  try {
    const payload = await resetRequest(selection.accountId, 'confirm', selection.key, { operationId: pending.id, confirmationToken, confirm: true });
    if (payload.operation.id !== pending.id) throw new Error('Unexpected operation');
    await applyResetResult(selection, payload.operation);
  } catch (error) {
    if (resetOperationCurrent(selection)) {
      if ((selection.operations || state.resetOperations).get(selection.accountId) === pending && pending.status === 'submitting'
        && Object.hasOwn(RESET_PRE_INTENT_ERRORS, error.code ?? '') && RESET_PRE_INTENT_ERRORS[error.code] === error.status) {
        (selection.operations || state.resetOperations).delete(selection.accountId);
        resetFeedback(selection, error.publicMessage);
      } else await applyResetResult(selection, { ...pending, status: 'uncertain' });
    }
  } finally {
    renderTable();
  }
}
function renderTable() {
  if (!state.pool || !state.summary) return;
  $$('[data-sort]').forEach((button) => {
    const active = button.dataset.sort === state.sort;
    button.closest('th').setAttribute('aria-sort', active ? state.sortDirection === 'asc' ? 'ascending' : 'descending' : 'none');
    button.querySelector('use').setAttribute('href', active ? state.sortDirection === 'asc' ? '#i-sort-up' : '#i-sort-down' : '#i-sort');
    const label = button.dataset.sort === 'five-reset' ? '5 小时下次重置'
      : button.dataset.sort === 'week-reset' ? '一周下次重置' : button.textContent;
    button.setAttribute('aria-label', label + '，' + (active && state.sortDirection === 'asc' ? '降序排列' : '升序排列'));
  });
  $$('[data-status]').forEach((button) => {
    const selected = button.dataset.status === state.status;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  $$('[data-metric-filter]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.metricFilter === state.status)));
  const records = filteredAccounts();
  const pages = Math.max(1, Math.ceil(records.length / state.pageSize));
  state.page = Math.min(pages, Math.max(1, state.page));
  const start = (state.page - 1) * state.pageSize;
  const visible = records.slice(start, start + state.pageSize);
  $('#pool-body').innerHTML = visible.length ? visible.map((account, index) =>
    '<tr><td><div class="account-cell"><span class="account-avatar" aria-hidden="true">'
    + String(start + index + 1).padStart(2, '0') + '</span><div><div class="account-name" title="' + esc(account.label) + '">'
    + esc(account.label) + '</div></div></div></td>'
    + '<td class="reset-count">' + (Number.isSafeInteger(account.resetCount) && account.resetCount >= 0 ? number(account.resetCount) : '—') + '</td>'
    + '<td>' + windowCell(account, 'fiveHour') + '</td><td>' + resetCell(account, 'fiveHour') + '</td>'
    + '<td>' + windowCell(account, 'weekly') + '</td><td>' + resetCell(account, 'weekly') + '</td>'
    + '<td><span class="status-pill ' + account.status + '"><i class="status-dot ' + account.status + '"></i>'
    + (account.status === 'cooling' && weeklyQuotaExhausted(account) ? '周额度耗尽' : STATUS[account.status]) + '</span></td><td class="quota-reset-cell">' + quotaResetButton(account) + '</td></tr>').join('')
    : '<tr><td colspan="8" class="empty-table"><strong>'
      + (!state.pool.purchasedCount ? '当前密钥尚未分配账号'
        : state.status === 'unknown' && state.summary.missingCount ? '尚有 ' + number(state.summary.missingCount) + ' 个账号资料待同步'
          : '没有符合条件的账号')
      + '</strong>' + (state.summary.missingCount && (state.status === 'all' || state.status === 'unknown')
        ? '等待数据同步' : '请调整筛选或搜索内容') + '</td></tr>';
  setText('#table-range', (records.length ? '显示 ' + number(start + 1) + '–' + number(start + visible.length) : '显示 0')
    + ' / ' + number(records.length) + ' 个账号'
    + (state.summary.missingCount ? ' · 另 ' + number(state.summary.missingCount) + ' 个资料待同步' : ''));
  setText('#page-label', state.page + ' / ' + pages);
  $('#previous-page').disabled = state.page <= 1;
  $('#next-page').disabled = state.page >= pages;
  $('#export-button').disabled = state.source !== 'live' || records.length === 0;
}
function renderAll() {
  if (!state.pool) { renderMeta(); return; }
  state.summary = summarizeAccountPool(state.pool);
  renderMeta();
  renderStats();
  renderCapacity('fiveHour', 'five');
  renderCapacity('weekly', 'week');
  const revokedCount = state.pool.accounts.filter((account) => account.syncError === 'token_revoked').length;
  const weeklyBlocked = state.pool.accounts.filter(weeklyQuotaExhausted).length;
  const missingPeriods = [['fiveHour', '5 小时'], ['weekly', '一周']].map(([name, label]) => {
    const count = state.pool.accounts.filter((account) => missingWindow(account, name)).length;
    return count ? number(count) + ' 个账号未提供' + label + '窗口' : '';
  }).filter(Boolean);
  const quotaNotice = revokedCount
    ? (revokedCount === state.pool.purchasedCount ? '账号授权失效' : '部分账号授权失效') + '，请联系服务商重新授权。'
    : missingPeriods.length ? missingPeriods.join('，') + '；仅合计已知余量。'
    : state.summary.fiveHour.unknownCount || state.summary.weekly.unknownCount
    ? !state.summary.fiveHour.knownCount && !state.summary.weekly.knownCount
      ? '额度待同步。' : '部分额度待同步，当前仅合计已知余量。'
    : state.summary.statusCounts.unavailable ? '含不可用账号上次上报的额度。' : '';
  setText('#capacity-note-text', (state.summary.fiveHour.unknownCount || state.summary.weekly.unknownCount
    ? '方块已跳过无有效额度的账号；总数及满额上限不变，异常账号仍保留在明细中。' : '')
    + (weeklyBlocked ? number(weeklyBlocked) + ' 个账号周额度已耗尽，已知的 5 小时余量按 0% 计入；需等待周额度恢复。' : '') + quotaNotice);
  renderTable();
  renderCountdowns();
}

function readConfig() {
  if (state.configRequest) return state.configRequest;
  state.configRetryAt = 0;
  // A configuration read never submits, retries or clears an account reset.
  state.configRequest = Promise.resolve().then(async () => {
    try {
      const response = await fetch(new URL('./api/config', import.meta.url), { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Config unavailable');
      const config = await response.json();
      if (typeof config?.quotaResetConfigured !== 'boolean' || typeof config?.accountPoolConfigured !== 'boolean') {
        throw new Error('Invalid config');
      }
      state.quotaResetConfigured = config.quotaResetConfigured;
      state.configFailures = 0;
      if (config.accountPoolConfigured) {
        setText('#connection-hint', '查询服务已连接');
        setText('#guide-connection', '查询服务已连接。');
      } else {
        setText('#connection-hint', '账号数据待接入');
        setText('#guide-connection', '账号数据尚未接入，请联系服务提供方。');
      }
    } catch {
      // Keep the last confirmed setting; an unavailable response is not "disabled".
      state.configFailures = Math.min(state.configFailures + 1, 4);
      state.configRetryAt = Date.now() + Math.min(5000 * 2 ** (state.configFailures - 1), 30_000);
      setText('#connection-hint', '服务配置暂未同步，正在重试');
      setText('#guide-connection', '服务配置暂未同步，将自动重试；也可以点击查询或刷新用量。');
    } finally {
      state.configRequest = null;
      renderTable();
    }
  });
  return state.configRequest;
}

async function queryPool(key, { automatic = false, background = false, entry: requestedEntry = null } = {}) {
  key = typeof key === 'string' ? key.trim() : '';
  if (!validPoolKey(key)) {
    $('#api-key').setAttribute('aria-invalid', 'true');
    showError('请输入 8–512 位有效 API 密钥，不包含空格或中文。');
    $('#api-key').focus();
    return;
  }
  let entry = requestedEntry || workspace.findByKey(key);
  try {
    if (!entry) entry = workspace.add(key, { alias: !automatic ? $('#pool-alias').value : '' });
    if (!automatic && !background) {
      workspace.rename(entry.id, $('#pool-alias').value);
      switchPool(entry.id);
    }
  } catch {
    showError('当前最多管理 ' + MAX_POOLS + ' 个号池，请先移除不需要的号池。');
    return;
  }
  if (workspace.get(entry.id) !== entry || entry.key !== key || entry.busy) return;
  const previousSource = entry.source;
  const queryId = ++entry.queryId;
  const controller = new AbortController();
  entry.abort = controller;
  entry.lastAttemptAt = Date.now();
  entry.busy = true;
  if (currentEntry(entry)) loadPoolEntry(entry);
  void readConfig();
  if (!automatic) clearError();
  if (currentEntry(entry)) setBusy(true);
  renderWorkspace();
  const timeout = setTimeout(() => controller.abort(), 16_000);
  try {
    const response = await fetch(new URL('./api/pool', import.meta.url), {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      credentials: 'omit', cache: 'no-store', signal: controller.signal,
    });
    if (queryId !== entry.queryId || workspace.get(entry.id) !== entry) return;
    if (!response.ok) {
      if ([401, 403].includes(response.status)) entry.autoPaused = true;
      const messages = {
        400: '密钥格式不正确，请检查后重新输入。',
        401: '密钥无效或已过期，请检查后重试。',
        403: '此密钥无权查询账号包，请联系服务提供方确认分配权限。',
        429: '查询暂时受限，请稍后重试。',
        502: '账号数据源暂时不可用或返回格式不正确，请联系服务提供方。',
        503: '账号数据尚未接入，请联系服务提供方。',
        504: '账号数据源响应超时，请稍后重试。',
      };
      if (response.status === 429) {
        const failure = await response.json().catch(() => null);
        const retryAfter = response.headers.get('Retry-After');
        if (failure?.error?.code === 'RATE_LIMITED' && /^\d{1,4}$/.test(retryAfter ?? '')) {
          messages[429] = '查询较多，请等待 ' + Math.max(1, Number(retryAfter)) + ' 秒后再试。';
        } else if (failure?.error?.code === 'UPSTREAM_RATE_LIMITED') {
          messages[429] = '上游查询服务暂时限流，请稍后重试。';
        }
      }
      throw new Error(messages[response.status] || '查询失败，请稍后重试或联系服务提供方。');
    }
    let payload;
    let pool;
    try {
      payload = await response.json();
      if (payload?.meta?.source !== 'live') throw new Error('Invalid source');
      pool = normalizeAccountPool(payload.pool);
    } catch {
      throw new Error('账号数据格式不正确，无法安全展示。请联系服务提供方。');
    }
    if (queryId !== entry.queryId || workspace.get(entry.id) !== entry) return;
    Object.assign(entry, { pool, source: 'live', retrievedAt: new Date().toISOString(), refreshError: false, autoPaused: false, error: '' });
    entry.summary = summarizeAccountPool(pool);
    hydrateResetOperations(entry, payload.meta.resetOperations);
    if (currentEntry(entry)) {
      loadPoolEntry(entry); state.source = 'live'; state.activeKey = key;
      if (previousSource !== 'live') resetFilters();
      clearError(); renderAll();
      if (!automatic) notify('已更新当前号池的用量数据');
    }
    renderWorkspace();
  } catch (error) {
    if (queryId !== entry.queryId || workspace.get(entry.id) !== entry) return;
    const message = error.name === 'AbortError' ? '查询超时，请检查连接后重试。'
      : error instanceof TypeError ? '无法连接账号查询服务，请检查网络或服务配置。'
        : error.message;
    entry.refreshError = Boolean(entry.pool);
    entry.error = message;
    if (currentEntry(entry)) { loadPoolEntry(entry); showError(message + (entry.pool ? ' 下方保留上次成功查询结果。' : '')); renderMeta(); }
    renderWorkspace();
  } finally {
    clearTimeout(timeout);
    if (queryId === entry.queryId) {
      entry.abort = null; entry.busy = false;
      if (currentEntry(entry)) { state.abort = null; setBusy(false); }
      renderWorkspace();
    }
  }
}

function showEmptyQuery({ clearInput = true } = {}) {
  savePoolEntry();
  closeQuotaReset(true);
  workspace.setActive(null);
  state.resetOperations = new Map();
  state.abort = null;
  state.queryId = 0;
  state.activeKey = '';
  state.source = 'demo';
  state.retrievedAt = null;
  state.refreshError = false;
  state.autoPaused = false;
  state.pool = createFullDemoPool(5);
  state.summary = summarizeAccountPool(state.pool);
  if (clearInput) $('#api-key').value = '';
  $('#pool-alias').value = '';
  resetKeyVisibility();
  resetFilters();
  clearError();
  setBusy(false);
  renderAll();
  renderWorkspace();
}
function refreshCurrent(automatic = false) {
  if (state.busy && !automatic) return;
  if (state.source === 'live' && state.activeKey && $('#api-key').value.trim() === state.activeKey) {
    queryPool(state.activeKey, { automatic, entry: workspace.active });
  } else if (!automatic) {
    $('#api-key').focus();
    notify('请输入 API 密钥并点击查询');
  }
}
function maybeAutoRefresh() {
  if (!document.hidden && state.configRetryAt && Date.now() >= state.configRetryAt) void readConfig();
  if (!document.hidden && $('#auto-refresh').checked && !state.refreshingAll) {
    const due = workspace.entries.filter((entry) => entry.source === 'live' && !entry.busy && !entry.autoPaused
      && Date.now() - entry.lastAttemptAt >= REFRESH_MS);
    if (due.length) void refreshAllPools(true, due);
  }
}

function removeCredentialQuery() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('api-key') && !url.searchParams.has('pool-alias')) return;
  url.searchParams.delete('api-key');
  url.searchParams.delete('pool-alias');
  history.replaceState(history.state, document.title, url.pathname + url.search + url.hash);
}

function exportCsv() {
  if (state.source !== 'live' || !state.activeKey || $('#api-key').value.trim() !== state.activeKey) return;
  const accounts = filteredAccounts();
  if (!accounts.length) { notify('当前筛选没有可导出的账号'); return; }
  const headers = ['账号名称', '账号状态', '可重置次数', '5 小时可用余量 (%)', '5 小时可用恢复时间 (UTC)', '一周剩余 (%)', '一周重置时间 (UTC)', '账号同步时间 (UTC)', '数据来源', '已购账号总数', '未返回账号资料数', '额度说明'];
  const source = 'LIVE 账号数据';
  const rows = accounts.map((account) => [
    account.label, account.status === 'cooling' && weeklyQuotaExhausted(account) ? '周额度耗尽' : STATUS[account.status], account.resetCount ?? '未提供', effectiveWindowRemaining(account, 'fiveHour') ?? (missingWindow(account, 'fiveHour') ? '未提供' : '未同步'), effectiveWindowResetAt(account, 'fiveHour'),
    account.weekly.remainingPercent ?? (missingWindow(account, 'weekly') ? '未提供' : '未同步'), account.weekly.resetAt, account.updatedAt,
    source, state.summary.purchasedCount, state.summary.missingCount, weeklyQuotaExhausted(account) ? '周额度已耗尽，5 小时暂不可用' : '',
  ]);
  const csv = '\uFEFF' + [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'meter-' + state.source + '-accounts.csv';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify('已导出当前筛选的 ' + number(accounts.length) + ' 个账号（不含密钥）');
}

$('#key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  queryPool($('#api-key').value.trim());
});
$('#api-key').addEventListener('input', () => {
  // Leave other pools and their submitted resets intact while a new key is typed.
  forgetRememberedKey();
  showEmptyQuery({ clearInput: false });
});
$('#pool-alias').addEventListener('change', () => {
  if (!workspace.active || $('#api-key').value.trim() !== workspace.active.key) return;
  workspace.rename(workspace.activeId, $('#pool-alias').value);
  rememberPoolKey(workspace.active);
  renderMeta(); renderWorkspace();
});
$('#add-pool').addEventListener('click', () => {
  savePoolEntry();
  forgetRememberedKey();
  showEmptyQuery({ clearInput: true });
  $('#api-key').focus();
  notify('请输入新的 API 密钥，可为它设置号池名称。');
});
$('#pool-cards').addEventListener('click', (event) => {
  const remove = event.target.closest('[data-pool-remove]');
  if (remove) { removePool(remove.dataset.poolRemove); return; }
  const select = event.target.closest('[data-pool-select]');
  if (select) switchPool(select.dataset.poolSelect);
});
$('#refresh-all').addEventListener('click', () => { void refreshAllPools(); });
$('#toggle-key').addEventListener('click', () => {
  const show = $('#api-key').type === 'password';
  $('#api-key').type = show ? 'text' : 'password';
  $('#toggle-key').setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
  $('#toggle-key').setAttribute('aria-pressed', String(show));
  $('#toggle-key use').setAttribute('href', show ? '#i-eye-off' : '#i-eye');
});
$$('[data-refresh]').forEach((button) => button.addEventListener('click', () => refreshCurrent()));
$('#auto-refresh').addEventListener('change', () => { renderMeta(); maybeAutoRefresh(); });
$$('[data-status]').forEach((button) => button.addEventListener('click', () => {
  state.status = button.dataset.status; state.page = 1; renderTable();
}));
$$('[data-metric-filter]').forEach((button) => button.addEventListener('click', () => {
  state.status = button.dataset.metricFilter; state.page = 1; renderTable();
  $('#account-pool').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}));
$('#account-search').addEventListener('input', () => {
  state.search = $('#account-search').value; state.page = 1; renderTable();
});
$('#account-sort').addEventListener('change', () => {
  const match = $('#account-sort').value.match(/^(.*)-(asc|desc)$/);
  state.sort = match ? match[1] : 'default'; state.sortDirection = match ? match[2] : 'asc'; state.page = 1; renderTable();
});
$$('[data-sort]').forEach((button) => button.addEventListener('click', () => {
  state.sortDirection = state.sort === button.dataset.sort && state.sortDirection === 'asc' ? 'desc' : 'asc';
  state.sort = button.dataset.sort; state.page = 1;
  $('#account-sort').value = state.sort + '-' + state.sortDirection;
  renderTable(); renderCountdowns();
}));
$('#page-size').addEventListener('change', () => {
  const size = Number($('#page-size').value);
  state.pageSize = [20, 50, 100].includes(size) ? size : 20;
  state.page = 1; renderTable(); renderCountdowns();
});
$('#previous-page').addEventListener('click', () => { state.page -= 1; renderTable(); });
$('#next-page').addEventListener('click', () => { state.page += 1; renderTable(); });
$('#export-button').addEventListener('click', exportCsv);
function closeQuotaReset() {
  state.resetSelection = null;
  $('#quota-reset-dialog').close();
}
$('#pool-body').addEventListener('click', (event) => {
  const button = event.target.closest('[data-quota-reset]');
  if (button && !button.disabled) openQuotaReset(button.dataset.quotaReset);
});
$('#quota-reset-confirm').addEventListener('click', confirmQuotaReset);
$('#quota-reset-close').addEventListener('click', () => closeQuotaReset());
$('#quota-reset-status').addEventListener('click', () => {
  if (state.resetSelection && !state.resetSelection.loading) openQuotaReset(state.resetSelection.accountId);
});
$('#quota-reset-dialog').addEventListener('cancel', () => { state.resetSelection = null; });
const dialog = $('#guide-dialog');
$$('[data-open-guide]').forEach((button) => button.addEventListener('click', () => dialog.showModal()));
['#close-guide', '#guide-done'].forEach((selector) => $(selector).addEventListener('click', () => dialog.close()));
dialog.addEventListener('click', (event) => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
});
document.addEventListener('visibilitychange', () => { renderMeta(); if (!document.hidden) { renderCountdowns(); maybeAutoRefresh(); } });
window.addEventListener('online', () => { void readConfig(); });
// Clear response/reset state before back/forward-cache retention; restore only
// the remembered key and query fresh data when the page is shown again.
window.addEventListener('pagehide', () => {
  closeQuotaReset(true);
  workspace.clear();
  state.activeKey = '';
  $('#api-key').value = '';
  resetKeyVisibility();
  state.queryId += 1;
  state.abort?.abort();
  showEmptyQuery();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) { showEmptyQuery(); void restoreRememberedKey(); }
});
setInterval(() => { if (!document.hidden) { renderCountdowns(); renderMeta(); } }, 15_000);
setInterval(maybeAutoRefresh, 1000);
removeCredentialQuery();
showEmptyQuery();
void restoreRememberedKey();
readConfig();

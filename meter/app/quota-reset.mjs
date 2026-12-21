import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, lstat, open, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const operationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const warnings = new Set(['reset_credit_cache_refresh_failed', 'account_state_recovery_failed', 'account_state_refresh_failed']);
const warningView = (value) => warnings.has(value) ? { warningCode: value } : {};
const failureView = (value) => ['RESET_ADMIN_AUTH_REJECTED', 'RESET_NATIVE_NOT_DISPATCHED'].includes(value) ? { failureCode: value } : {};
export class QuotaResetError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status; }
}
const reject = (code, status, message) => { throw new QuotaResetError(code, status, message); };
function identity(apiKey, context) {
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(apiKey)) reject('RESET_AUTH_REQUIRED', 401, '请重新输入有效密钥。');
  if (typeof context !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(context)) reject('RESET_CONTEXT_INVALID', 400, '重置请求无效。');
  return digest(JSON.stringify([apiKey, context]));
}
function accountId(value) {
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,14}$/.test(value)) reject('RESET_ACCOUNT_INVALID', 400, '账号无效。');
  return value;
}
function snapshot(value, id) {
  if (!value || String(value.accountId) !== id || !Number.isSafeInteger(value.resetCount) || value.resetCount < 0
    || typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint)
    || typeof value.creditFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.creditFingerprint)) {
    reject('RESET_NOT_AUTHORIZED', 403, '无法验证账号归属或重置次数，请刷新后重试。');
  }
  // Labels are public masked identifiers; exclude anything shaped like credentials.
  const label = typeof value.label === 'string' && value.label.length <= 160
    && !/[\u0000-\u001f\u007f]/.test(value.label)
    && !/(?:sk-|Bearer\s|eyJ|token|secret|password)/i.test(value.label) ? value.label : `账号 ${id}`;
  return { accountId: id, resetCount: value.resetCount, fingerprint: value.fingerprint,
    creditFingerprint: value.creditFingerprint, label };
}

/** Persistent, single-attempt reset coordinator. The directory must be private and shared
 * by every worker serving these accounts. Never automatically delete abandoned locks.
 * authorize must independently enforce current key ownership and return a SHA-256
 * fingerprint covering account identity, memberships and the selected credit snapshot.
 * creditFingerprint must hash stable credit IDs/availability, excluding observation times.
 * reset must issue exactly one native request, with HTTP retries disabled. */
export function createQuotaResetService({ journalDirectory, authorize, reset, prepareDispatch, reconcile, protocolVersion,
  reconcileIntervalMs = 10_000, now = () => new Date(), previewTtlMs = 120_000 }) {
  if (!path.isAbsolute(journalDirectory ?? '') || typeof authorize !== 'function' || typeof reset !== 'function'
    || !Number.isSafeInteger(previewTtlMs) || previewTtlMs < 1000 || previewTtlMs > 300_000
    || (protocolVersion !== undefined && (protocolVersion !== 1 || typeof prepareDispatch !== 'function' || typeof reconcile !== 'function'))
    || !Number.isSafeInteger(reconcileIntervalMs) || reconcileIntervalMs < 1000 || reconcileIntervalMs > 60_000) throw new TypeError('Invalid reset configuration');
  const root = path.resolve(journalDirectory);
  async function ready() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid reset journal directory');
  }
  const filename = (name) => path.join(root, name);
  async function writeExclusive(name, value) {
    const handle = await open(filename(name), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
    // Persist newly created directory entries on platforms which support it.
    let directory;
    try { directory = await open(root, 'r'); await directory.sync(); }
    catch (error) { if (process.platform !== 'win32' || !['EPERM', 'EISDIR', 'EINVAL', 'EACCES'].includes(error.code)) throw error; }
    finally { await directory?.close(); }
  }
  async function read(name) {
    try {
      const stat = await lstat(filename(name));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) throw new Error('Invalid journal record');
      return JSON.parse(await readFile(filename(name), 'utf8'));
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function releaseOwnLock(record) {
    const name = `account-${record.accountId}.lock.json`;
    const lock = await read(name);
    if (lock?.operationId !== record.operationId) return;
    // New locks carry a unique acquisition ID. Each acquisition has exactly one
    // immutable release claimant, including normal and recovery paths. A second
    // stale reader must never unlink a successor lock after the first releases.
    // Legacy locks have no acquisition ID and remain on the old explicit path.
    if (!operationPattern.test(lock.lockId ?? '')) {
      if (record.protocolVersion === 1) return;
      if ((await read(name))?.operationId === record.operationId) await unlink(filename(name));
      return;
    }
    try {
      await writeExclusive(`${record.operationId}.release-${lock.lockId}.json`, {
        operationId: record.operationId, accountId: record.accountId, lockId: lock.lockId,
        at: new Date(now()).toISOString(), purpose: 'lock_release_claim',
      });
    } catch (error) { if (error.code === 'EEXIST') return; throw error; }
    const current = await read(name);
    if (current?.operationId === record.operationId && current.lockId === lock.lockId) await unlink(filename(name));
  }
  async function writeMatching(name, value, matches) {
    try { await writeExclusive(name, value); return true; }
    catch (error) {
      if (error.code !== 'EEXIST' || !matches(await read(name))) throw error;
      return false;
    }
  }
  function exactProtocol(record, intent) {
    return record.protocolVersion === 1 && intent?.protocolVersion === 1
      && intent.operationId === record.operationId && intent.nativeOperationId === record.operationId
      && intent.accountId === record.accountId;
  }
  function terminalResult(value) {
    if (value?.success === true) return { status: 'succeeded', ...warningView(value.warningCode) };
    if (value?.success === false && value.notNeeded === true) return { status: 'not_needed' };
    const failure = value?.success === false ? failureView(value.failureCode) : {};
    return failure.failureCode ? { status: 'failed', ...failure } : null;
  }
  function sameTerminal(left, right) {
    return left?.status === right.status && left.failureCode === right.failureCode && left.warningCode === right.warningCode;
  }
  function resolutionMatches(record, value, intent) {
    return exactProtocol(record, intent) && value?.protocolVersion === 1
      && value.operationId === record.operationId && value.accountId === record.accountId
      && (['succeeded', 'not_needed'].includes(value.status) || (value.status === 'failed' && failureView(value.failureCode).failureCode));
  }
  async function snapshotNeedsRefresh(id, creditFingerprint, observedAt) {
    if (await read(`account-${id}.consumed-${creditFingerprint}.json`)) return true;
    // A native no-op proves that no window changed, not whether the platform
    // consumed a credit. Fence that snapshot until a later authoritative
    // observation is available, without claiming consumption or blocking the
    // same still-available card forever. No request is automatically replayed.
    const observed = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
    for (const name of await readdir(root)) {
      const suffix = name.endsWith('.result.json') ? '.result.json' : name.endsWith('.resolution.json') ? '.resolution.json' : null;
      if (!suffix) continue;
      const operationId = name.slice(0, -suffix.length);
      if (!operationPattern.test(operationId)) continue;
      const result = await read(name);
      if (result?.status !== 'not_needed') continue;
      const prepared = await read(`${operationId}.prepared.json`);
      if (prepared?.operationId !== operationId || prepared.accountId !== id || prepared.creditFingerprint !== creditFingerprint) continue;
      const intent = await read(`${operationId}.intent.json`);
      if (intent?.operationId === operationId && intent.accountId === id
        && (suffix !== '.resolution.json' || resolutionMatches(prepared, result, intent))) {
        const completed = typeof result.at === 'string' ? Date.parse(result.at) : NaN;
        if (!Number.isFinite(observed) || !Number.isFinite(completed) || observed <= completed) return true;
      }
    }
    return false;
  }
  function operation(value) {
    if (typeof value !== 'string' || !operationPattern.test(value)) reject('RESET_OPERATION_INVALID', 400, '重置操作无效。');
    return value;
  }
  function view(record, status, extra = {}) {
    return { operationId: record.operationId, accountId: record.accountId, label: record.label,
      resetCount: record.resetCount, expiresAt: record.expiresAt, status,
      ...(record.protocolVersion === 1 ? { reconcilable: true } : {}), ...extra };
  }
  async function load({ apiKey, operationId, accountId: selected, context = 'customer' }) {
    const owner = identity(apiKey, context);
    const selectedId = accountId(selected);
    const id = operation(operationId);
    await ready();
    const record = await read(`${id}.prepared.json`);
    if (!record || record.operationId !== id || record.owner !== owner || record.context !== context || record.accountId !== selectedId) reject('RESET_OPERATION_NOT_FOUND', 404, '未找到此重置操作。');
    // Status authorization validates current scope only. Credits may already have
    // been consumed or their cached snapshot may be unavailable after a reset.
    const scope = await authorize({ apiKey, accountId: record.accountId, context, purpose: 'status' });
    if (!scope || String(scope.accountId) !== record.accountId) reject('RESET_NOT_AUTHORIZED', 403, '无法验证账号归属，请刷新后重试。');
    return record;
  }
  async function state(record) {
    const intent = await read(`${record.operationId}.intent.json`);
    const resolution = await read(`${record.operationId}.resolution.json`);
    if (resolutionMatches(record, resolution, intent)) return view(record, resolution.status,
      { ...warningView(resolution.warningCode), ...failureView(resolution.failureCode) });
    const result = await read(`${record.operationId}.result.json`);
    if (result?.status !== 'succeeded') {
      // A durable consumption marker is written only after confirmed success.
      // It also permits evidence-based recovery without rewriting old results.
      const consumed = await read(`account-${record.accountId}.consumed-${record.creditFingerprint}.json`);
      if (consumed?.operationId === record.operationId && intent?.operationId === record.operationId && intent.accountId === record.accountId) {
        return view(record, 'succeeded', warningView(result?.warningCode));
      }
    }
    if (result?.status === 'not_needed') return view(record, 'not_needed');
    if (result?.status === 'failed' && failureView(result.failureCode).failureCode) return view(record, 'failed', failureView(result.failureCode));
    if (result) return view(record, ['succeeded','pending'].includes(result.status) ? result.status : 'uncertain', warningView(result.warningCode));
    if (intent) return view(record, 'uncertain');
    const lock = await read(`account-${record.accountId}.lock.json`);
    if (lock?.operationId === record.operationId) return view(record, 'uncertain');
    return view(record, Date.parse(record.expiresAt) <= new Date(now()).valueOf() ? 'expired' : 'prepared');
  }
  async function reconcileState(record) {
    const previous = await state(record);
    const intent = await read(`${record.operationId}.intent.json`);
    if (exactProtocol(record,intent) && ['succeeded','not_needed','failed'].includes(previous.status)) {
      // Recover a crash after a durable result/consumption marker but before the
      // canonical resolution. An unclaimed release can also recover a crash
      // after resolution. A claimed but incomplete release remains conservative.
      await persistResolution(record,intent,{status:previous.status,...warningView(previous.warningCode),...failureView(previous.failureCode)});
      return previous;
    }
    if (!['uncertain','pending'].includes(previous.status) || !exactProtocol(record,intent) || typeof reconcile !== 'function') return previous;
    // Exclusive immutable time buckets bound native GETs across workers/restarts.
    // A crashed claim never prevents a later read-only attempt in another bucket.
    const bucket = Math.floor(new Date(now()).valueOf() / reconcileIntervalMs);
    try { await writeExclusive(`${record.operationId}.reconcile-${bucket}.json`, {
      operationId: record.operationId, accountId: record.accountId, protocolVersion: 1, at: new Date(now()).toISOString() }); }
    catch (error) { if (error.code === 'EEXIST') return state(record); throw error; }
    let native;
    try { native = await reconcile({ accountId: record.accountId, operationId: record.operationId }); }
    catch { return state(record); }
    const terminal = terminalResult(native);
    // Admin authorization rejection on a GET says nothing about the earlier POST.
    if (!terminal || terminal.failureCode === 'RESET_ADMIN_AUTH_REJECTED') {
      const latest = await state(record);
      return native?.pending === true && ['uncertain','pending'].includes(latest.status) ? view(record,'pending') : latest;
    }
    try {
      const latest = await state(record);
      if (!['uncertain','pending'].includes(latest.status)) return latest;
      // A pre-existing malformed or foreign evidence file is never replaced,
      // and must not be followed by creating a new consumption marker either.
      if (await read(`${record.operationId}.resolution.json`)) return latest;
      if (terminal.status === 'succeeded') await writeMatching(`account-${record.accountId}.consumed-${record.creditFingerprint}.json`,
        { operationId: record.operationId }, (value) => value?.operationId === record.operationId);
      await persistResolution(record,intent,terminal);
      return state(record);
    } catch { return state(record); }
  }
  async function persistResolution(record,intent,terminal) {
    const evidence = { operationId: record.operationId, accountId: record.accountId, protocolVersion: 1,
      ...terminal, at: new Date(now()).toISOString() };
    await writeMatching(`${record.operationId}.resolution.json`, evidence,
      (value)=>resolutionMatches(record,value,intent) && sameTerminal(value,evidence));
    await releaseOwnLock(record);
  }
  async function currentRecord({apiKey, accountId:selected, context='customer'}, scopeChecked=false) {
    const owner=identity(apiKey,context); const id=accountId(selected);
    if(!scopeChecked)await ready();
    if (!scopeChecked) {
      const scope=await authorize({apiKey,accountId:id,context,purpose:'status'});
      if (!scope || String(scope.accountId)!==id) reject('RESET_NOT_AUTHORIZED',403,'无法验证账号归属，请刷新后重试。');
    }
    const lock=await read(`account-${id}.lock.json`);
    if (!operationPattern.test(lock?.operationId ?? '')) return null;
    const record=await read(`${lock.operationId}.prepared.json`);
    // Only the exact original key/context can recover an operation identifier.
    if (record?.operationId!==lock.operationId || record.accountId!==id || record.owner!==owner || record.context!==context) return null;
    return record;
  }
  return {
    async prepare({ apiKey, accountId: selected, context = 'customer' }) {
      const owner = identity(apiKey, context); const id = accountId(selected);
      await ready();
      const target = await authorize({ apiKey, accountId: id, context, purpose: 'reset' });
      const fresh = snapshot(target, id);
      if (fresh.resetCount < 1) reject('RESET_NO_CREDITS', 409, '此账号没有可用的重置次数。');
      if (await read(`account-${id}.lock.json`)) reject('RESET_ACCOUNT_LOCKED', 409, '此账号已有重置操作待确认，请联系管理员。');
      if (await snapshotNeedsRefresh(id, fresh.creditFingerprint, target.resetCountUpdatedAt)) reject('RESET_SNAPSHOT_STALE', 409, '重置次数正在更新，请稍后刷新。');
      const token = randomBytes(32).toString('hex'); const operationId = randomUUID();
      const record = { ...fresh, operationId, owner, context, tokenHash: digest(token),
        ...(protocolVersion === 1 ? { protocolVersion: 1 } : {}),
        expiresAt: new Date(new Date(now()).valueOf() + previewTtlMs).toISOString() };
      await writeExclusive(`${operationId}.prepared.json`, record);
      return { ...view(record, 'prepared'), confirmationToken: token };
    },
    async status(request) { return reconcileState(await load(request)); },
    async current(request) {
      const record=await currentRecord(request);
      return record ? reconcileState(record) : null;
    },
    // Internal-only: the caller has independently authenticated the pool response.
    // Never expose a key's lock outside that response's current visible account IDs.
    async currentForAccounts({apiKey,accountIds,context='customer'}) {
      identity(apiKey,context);
      if(!Array.isArray(accountIds) || accountIds.length>10_000) throw new TypeError('Invalid visible reset accounts');
      await ready();
      const results=[];
      for(const selected of new Set(accountIds.map(accountId))) {
        const record=await currentRecord({apiKey,accountId:selected,context},true);
        if(record)results.push(await state(record));
      }
      return results;
    },
    async confirm(request) {
      const record = await load(request);
      const token = request.confirmationToken;
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
        || !timingSafeEqual(Buffer.from(digest(token)), Buffer.from(record.tokenHash))) reject('RESET_CONFIRMATION_INVALID', 403, '确认信息无效，请重新操作。');
      const previous = await state(record);
      if (previous.status !== 'prepared') {
        if (previous.status === 'expired') reject('RESET_PREVIEW_EXPIRED', 409, '确认已过期，请刷新后重新操作。');
        return previous;
      }
      // A preview opened immediately before a protocol upgrade has no durable
      // dispatch intent. Require a fresh preview rather than trying the new
      // transport with an old record or manufacturing an uncertain operation.
      if (protocolVersion === 1 && record.protocolVersion !== 1) reject('RESET_PREVIEW_EXPIRED',409,'重置服务已更新，请关闭后重新确认。');
      const lock = `account-${record.accountId}.lock.json`;
      try { await writeExclusive(lock, { operationId: record.operationId, lockId: randomUUID() }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const current = await read(lock);
        if (current?.operationId === record.operationId) return view(record, 'uncertain');
        reject('RESET_ACCOUNT_LOCKED', 409, '此账号已有重置操作待确认，请联系管理员。');
      }
      let intended = false;
      try {
        const target = await authorize({ apiKey: request.apiKey, accountId: record.accountId, context: record.context, purpose: 'reset' });
        const fresh = snapshot(target, record.accountId);
        if (Date.parse(record.expiresAt) <= new Date(now()).valueOf()) reject('RESET_PREVIEW_EXPIRED', 409, '确认已过期，请重新操作。');
        if (fresh.fingerprint !== record.fingerprint || fresh.creditFingerprint !== record.creditFingerprint || fresh.resetCount !== record.resetCount) reject('RESET_ACCOUNT_CHANGED', 409, '账号或重置次数已变化，请刷新后重新确认。');
        if (await snapshotNeedsRefresh(record.accountId, fresh.creditFingerprint, target.resetCountUpdatedAt)) reject('RESET_SNAPSHOT_STALE', 409, '重置次数正在更新，请稍后刷新。');
        // Local credential/configuration failures prove no request was dispatched.
        // Keep them before intent so the exact own lock can safely be released.
        const dispatch = record.protocolVersion === 1 ? await prepareDispatch(target) : undefined;
        // Any failure after attempting to persist intent is conservative: retain lock.
        intended = true;
        await writeExclusive(`${record.operationId}.intent.json`, { operationId: record.operationId, accountId: record.accountId,
          ...(record.protocolVersion === 1 ? { protocolVersion: 1, nativeOperationId: record.operationId } : {}), at: new Date(now()).toISOString() });
        let result;
        try { result = await reset(target, { operationId: record.operationId, dispatch }); }
        catch { result = null; }
        const succeeded = result?.success === true;
        const notNeeded = result?.success === false && result.notNeeded === true;
        const failure = result?.success === false ? failureView(result.failureCode) : {};
        const status = succeeded ? 'succeeded' : notNeeded ? 'not_needed' : failure.failureCode ? 'failed' : result?.pending === true ? 'pending' : 'uncertain';
        const warning = succeeded ? warningView(result.warningCode) : {};
        if (record.protocolVersion === 1) {
          const resolution=await read(`${record.operationId}.resolution.json`);
          if(resolutionMatches(record,resolution,await read(`${record.operationId}.intent.json`))) {
            return state(record);
          }
        }
        const persisted={ status, ...warning, ...failure, at: new Date(now()).toISOString() };
        if (succeeded) {
          if(record.protocolVersion===1) await writeMatching(`account-${record.accountId}.consumed-${fresh.creditFingerprint}.json`,
            { operationId: record.operationId }, (value)=>value?.operationId===record.operationId);
          else await writeExclusive(`account-${record.accountId}.consumed-${fresh.creditFingerprint}.json`, { operationId: record.operationId });
        }
        await writeExclusive(`${record.operationId}.result.json`, persisted);
        if (succeeded || notNeeded || status === 'failed') {
          if(record.protocolVersion===1) await persistResolution(record,await read(`${record.operationId}.intent.json`),{status,...warning,...failure});
          else await releaseOwnLock(record);
        }
        return record.protocolVersion === 1 ? state(record) : view(record, status, { ...warning, ...failure });
      } catch (error) {
        if (!intended) { await releaseOwnLock(record); throw error; }
        return view(record, 'uncertain');
      }
    },
  };
}

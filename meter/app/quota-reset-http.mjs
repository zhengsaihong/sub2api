import { QuotaResetError } from './quota-reset.mjs';
import { createHash } from 'node:crypto';

const ACCOUNT = '[1-9][0-9]{0,14}';
const ROUTE = new RegExp('^/api/accounts/(' + ACCOUNT + ')/quota-reset/(prepare|confirm|current|operations/([a-f0-9-]{36}))$');
const MESSAGES = {
  prepared: '确认后消耗 1 次重置次数。',
  succeeded: '额度重置已确认；请读取最新额度。',
  not_needed: '当前额度无需重置；重置次数以刷新结果为准。',
  uncertain: '重置结果待确认，请联系服务商核查；不会自动重复提交。',
  pending: '重置正在处理，请稍后查询结果。',
  expired: '确认已过期，未提交新的重置。',
  failed: '本次重置未执行，未消耗次数。',
};
const BRIDGE_ERRORS = {
  QUOTA_RESET_FORBIDDEN: [403, '当前密钥无法查看此账号，请重新查询账号包。'],
  RESET_ACCOUNT_MAINTENANCE: [409, '此账号正在维护或核查，暂时无法重置，请联系服务商。'],
  RESET_NO_CREDITS: [409, '此账号没有可用的重置次数。'],
  RESET_SNAPSHOT_UNAVAILABLE: [409, '可重置次数尚未同步完成，请稍后刷新。'],
  RESET_SNAPSHOT_STALE: [409, '重置次数数据已过期，请稍后刷新再操作。'],
  RESET_SNAPSHOT_MISMATCH: [409, '重置次数正在同步，请稍后刷新再操作。'],
  RESET_AUTOMATIC_ENABLED: [409, '此账号已启用自动重置，请联系服务商调整后再手动重置。'],
  RESET_ACCOUNT_CONFLICT: [409, '此账号存在重复记录，请联系服务商核查后重置。'],
  RESET_IDENTITY_UNAVAILABLE: [409, '此账号的授权信息不完整，请联系服务商处理。'],
  QUOTA_RESET_AUTH_UNAVAILABLE: [503, '暂时无法核对账号归属，请稍后再试。'],
  QUOTA_RESET_CONFIG_INVALID: [503, '重置服务尚未正确配置，请联系服务商。'],
};

function error(code, status, message) { return new QuotaResetError(code, status, message); }
export function publicResetResult(value, prepared = false) {
  if (value === null) return { operation: null };
  if (!value || !Object.hasOwn(MESSAGES, value.status)) throw new Error('Invalid reset result');
  const authRejected = value.status === 'failed' && value.failureCode === 'RESET_ADMIN_AUTH_REJECTED';
  const notDispatched = value.status === 'failed' && value.failureCode === 'RESET_NATIVE_NOT_DISPATCHED';
  if (value.status === 'failed' && !authRejected && !notDispatched) throw new Error('Invalid reset failure');
  return { operation: { id: value.operationId, accountId: value.accountId,
    status: value.status === 'expired' ? 'failed' : value.status, expiresAt: value.expiresAt,
    message: authRejected ? '重置服务授权已失效，本次未执行、未消耗次数。请联系服务商处理后再试。'
      : notDispatched ? '重置请求未发出，本次未执行、未消耗次数。可以重新确认。' : MESSAGES[value.status],
    ...(authRejected || notDispatched ? { failureCode: value.failureCode } : {}), ...(value.warningCode ? { warning: true } : {}),
    ...(value.reconcilable === true ? { reconcilable: true } : {}) },
    ...(prepared ? { resetCount: value.resetCount, label: value.label, confirmationToken: value.confirmationToken } : {}) };
}

async function bodyJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    req.resume(); throw error('RESET_JSON_REQUIRED', 415, '重置请求必须使用 JSON。');
  }
  if (req.headers['content-encoding'] || req.headers['transfer-encoding']
    || !/^\d+$/.test(req.headers['content-length'] || '') || Number(req.headers['content-length']) > 1024) {
    req.resume(); throw error('RESET_BODY_INVALID', 413, '重置请求大小或格式不正确。');
  }
  let text = '';
  for await (const part of req) {
    text += part.toString('utf8');
    if (Buffer.byteLength(text) > 1024) throw error('RESET_BODY_INVALID', 413, '重置请求过大。');
  }
  let value;
  try { value = JSON.parse(text); } catch { throw error('RESET_BODY_INVALID', 400, '重置请求格式不正确。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('RESET_BODY_INVALID', 400, '重置请求格式不正确。');
  return value;
}

/** Called only after the portal's Host/Origin checks. No arbitrary proxy actions. */
export function createQuotaResetHttpHandler({ service, sendJson, fail, rateLimit = 120, rateWindowMs = 60_000 }) {
  if (!Number.isSafeInteger(rateLimit) || rateLimit < 1 || !Number.isSafeInteger(rateWindowMs) || rateWindowMs < 1) {
    throw new TypeError('Invalid reset rate limit');
  }
  const actionLimits = { prepare: new Map(), confirm: new Map(), status: new Map() };
  function takeLimits(req, res, client, apiKey, accountId, action) {
    const timestamp = Date.now();
    const kind = action.startsWith('operations/') || action === 'current' ? 'status' : action;
    const limits = actionLimits[kind];
    const owner = createHash('sha256').update(apiKey).digest('hex');
    const multiplier = kind === 'status' ? 3 : 1;
    // Different accounts and phases must not exhaust one another's small budget.
    // Key totals remain bounded across IP changes; the wider IP cap bounds key rotation.
    const budgets = [
      [`ip:${client}:${kind}`, rateLimit * 5 * multiplier],
      [`key:${owner}:${kind}`, rateLimit * multiplier],
      [`account:${owner}:${accountId}:${kind}`, Math.min(rateLimit * multiplier, kind === 'status' ? 30 : 6)],
    ];
    const denied = (retrySeconds) => {
      req.resume();
      res.setHeader('Retry-After', String(Math.max(1, retrySeconds)));
      throw error('RESET_RATE_LIMITED', 429, '操作较多，请按提示稍后再试。');
    };
    const buckets = budgets.map(([key, maximum]) => {
      let bucket = limits.get(key);
      if (!bucket || bucket.expires <= timestamp) {
        bucket = { count: 0, expires: timestamp + rateWindowMs };
      }
      return { key, bucket, maximum };
    });
    const exhausted = buckets.filter(({bucket, maximum}) => bucket.count >= maximum);
    if (exhausted.length) denied(Math.max(...exhausted.map(({bucket}) => Math.ceil((bucket.expires - timestamp) / 1000))));
    let additions = buckets.filter(({key}) => !limits.has(key)).length;
    if (limits.size + additions > 20_000) {
      for (const [key, value] of limits) if (value.expires <= timestamp) limits.delete(key);
      additions = buckets.filter(({key}) => !limits.has(key)).length;
      if (limits.size + additions > 20_000) denied(Math.ceil(rateWindowMs / 1000));
    }
    for (const {key, bucket} of buckets) { limits.set(key, bucket); bucket.count++; }
  }
  return async function handleReset(req, res, url, client) {
    if (!url.pathname.startsWith('/api/accounts/')) return false;
    try {
      const match = ROUTE.exec(url.pathname);
      if (!match) throw error('NOT_FOUND', 404, '接口不存在。');
      if (url.search) throw error('RESET_QUERY_FORBIDDEN', 400, '重置请求不接受查询参数。');
      const [, accountId, action, operationId] = match;
      const method = action.startsWith('operations/') || action === 'current' ? 'GET' : 'POST';
      if (req.method !== method) {
        req.resume(); res.setHeader('Allow', method);
        throw error('RESET_METHOD_NOT_ALLOWED', 405, '此操作不支持该请求方法。');
      }
      // Browser mutations must be same-origin JSON + Bearer, never cookie-authenticated.
      if (method === 'POST' && !req.headers.origin) {
        req.resume(); throw error('RESET_ORIGIN_REQUIRED', 403, '请从本站用量查询页确认重置。');
      }
      const authCount = req.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'authorization').length;
      const auth = req.headers.authorization;
      if (authCount !== 1 || typeof auth !== 'string' || !/^Bearer [\x21-\x7e]{8,512}$/.test(auth)) {
        req.resume(); throw error('API_KEY_REQUIRED', 401, '请输入有效的 API 密钥。');
      }
      if (!service) { req.resume(); throw error('RESET_NOT_CONFIGURED', 503, '重置功能尚未启用。'); }
      takeLimits(req, res, client, auth.slice(7), accountId, action);
      const common = { apiKey: auth.slice(7), accountId, context: 'customer' };
      let result;
      if (method === 'GET') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0) {
          req.resume(); throw error('RESET_BODY_INVALID', 413, '结果查询不接受请求体。');
        }
        result = action === 'current' ? await service.current(common) : await service.status({ ...common, operationId });
      } else {
        const body = await bodyJson(req);
        if (action === 'prepare') {
          if (Object.keys(body).length) throw error('RESET_BODY_INVALID', 400, '预览请求不接受额外参数。');
          result = await service.prepare(common);
        } else {
          if (Object.keys(body).length !== 3 || !['operationId', 'confirmationToken', 'confirm'].every((name) => Object.hasOwn(body, name))
            || body.confirm !== true || typeof body.operationId !== 'string' || typeof body.confirmationToken !== 'string') {
            throw error('RESET_CONFIRM_REQUIRED', 400, '请明确确认消耗 1 次重置次数。');
          }
          // Do not cancel a submitted reset if the browser disconnects. The durable
          // coordinator must finish recording its one-and-only native attempt.
          res.setTimeout(120_000);
          result = await service.confirm({ ...common, operationId: body.operationId, confirmationToken: body.confirmationToken });
        }
      }
      sendJson(res, 200, publicResetResult(result, action === 'prepare'));
    } catch (cause) {
      if (cause instanceof QuotaResetError) fail(res, cause.status, cause.code, cause.message);
      else if (Object.hasOwn(BRIDGE_ERRORS, cause?.code || '')) fail(res, BRIDGE_ERRORS[cause.code][0], cause.code, BRIDGE_ERRORS[cause.code][1]);
      else fail(res, 503, 'RESET_SERVICE_UNAVAILABLE', '暂时无法处理重置；如已提交，请查询结果，不要重复操作。');
    }
    return true;
  };
}

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, lstat } from 'node:fs/promises';
import { isIP } from 'node:net';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = (value) => typeof value === 'string' && /^[1-9][0-9]{0,14}$/.test(value) && Number.isSafeInteger(Number(value));
const operationIdValid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const warnings = new Set(['reset_credit_cache_refresh_failed','account_state_recovery_failed','account_state_refresh_failed']);
const fail = (code) => Object.assign(new Error(code), { code });
const token = (value) => typeof value === 'string' && /^[\x21-\x7e]{8,512}$/.test(value);
const eligibilityErrors = Object.freeze({
  no_credits: 'RESET_NO_CREDITS',
  snapshot_unavailable: 'RESET_SNAPSHOT_UNAVAILABLE',
  snapshot_stale: 'RESET_SNAPSHOT_STALE',
  snapshot_mismatch: 'RESET_SNAPSHOT_MISMATCH',
  auto_reset_enabled: 'RESET_AUTOMATIC_ENABLED',
  duplicate_identity: 'RESET_ACCOUNT_CONFLICT',
  identity_unavailable: 'RESET_IDENTITY_UNAVAILABLE',
});
const publicErrors = new Set(['QUOTA_RESET_FORBIDDEN', 'RESET_ACCOUNT_MAINTENANCE', ...Object.values(eligibilityErrors)]);
// These exact envelopes are emitted by native admin middleware before the
// reset handler runs. Other errors, including unstructured 401/403, stay unknown.
const adminRejections = new Map([
  ['401:INVALID_ADMIN_KEY', new Set(['Invalid admin API key'])],
  ['401:UNAUTHORIZED', new Set(['Authorization required', 'User not found in context', 'Authorization header is required'])],
  ['403:FORBIDDEN', new Set(['Admin access required'])],
]);
function adminRejected(response, payload) {
  return !response.redirected && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
    && payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    && Object.keys(payload).length === 2 && Object.hasOwn(payload, 'code') && Object.hasOwn(payload, 'message')
    && adminRejections.get(`${response.status}:${payload.code}`)?.has(payload.message) === true;
}

async function json(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw fail('QUOTA_RESET_SOURCE_INVALID');
  const parts = []; let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 1_048_576) throw fail('QUOTA_RESET_SOURCE_INVALID');
      parts.push(part.value);
    }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

/** No customer credential enters argv, SQL or a persistent operation record. */
export function createSub2ApiResetBridge(config) {
  if (!Array.isArray(config.blockedAccountIds) || config.blockedAccountIds.some((value) => !id(String(value)))) throw fail('QUOTA_RESET_CONFIG_INVALID');
  const protectedIds = new Set(config.blockedAccountIds.map(String));
  const base = new URL(config.baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash
    || !['/', '/v1', '/v1/'].includes(base.pathname)
    || (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) throw fail('QUOTA_RESET_CONFIG_INVALID');
  const transport = config.transport ?? 'ssh';
  if (!['ssh','postgres'].includes(transport)) throw fail('QUOTA_RESET_CONFIG_INVALID');
  const timeoutMs = config.resetTimeoutMs ?? 105_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180_000) throw fail('QUOTA_RESET_CONFIG_INVALID');
  if ((config.adminKey === undefined) === (config.adminKeyFile === undefined)) throw fail('QUOTA_RESET_CONFIG_INVALID');
  if (config.adminKey !== undefined && !token(config.adminKey)) throw fail('QUOTA_RESET_CONFIG_INVALID');
  if (config.adminKeyFile !== undefined && (typeof config.adminKeyFile !== 'string' || !config.adminKeyFile || /[\r\n\0]/.test(config.adminKeyFile))) throw fail('QUOTA_RESET_CONFIG_INVALID');
  if (transport === 'postgres') {
    if (typeof config.pgHost !== 'string' || (!isIP(config.pgHost) && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(config.pgHost))) throw fail('QUOTA_RESET_CONFIG_INVALID');
    if (!Number.isInteger(config.pgPort ?? 5432) || (config.pgPort ?? 5432) < 1 || (config.pgPort ?? 5432) > 65535) throw fail('QUOTA_RESET_CONFIG_INVALID');
    for (const key of ['pgDatabase','pgUser']) if (typeof config[key] !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(config[key])) throw fail('QUOTA_RESET_CONFIG_INVALID');
    if (typeof config.pgPassFile !== 'string' || !config.pgPassFile || /[\r\n\0]/.test(config.pgPassFile)) throw fail('QUOTA_RESET_CONFIG_INVALID');
  } else {
    for (const [key,re] of [['host',/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/],['user',/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/],['container',/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/]]) if (typeof config[key] !== 'string' || !re.test(config[key])) throw fail('QUOTA_RESET_CONFIG_INVALID');
    for (const key of ['identityFile','knownHosts']) if (typeof config[key] !== 'string' || !config[key] || /[\r\n\0]/.test(config[key])) throw fail('QUOTA_RESET_CONFIG_INVALID');
  }
  const issued = new WeakSet();
  const dispatches = new WeakMap();
  const fetchImpl = config.fetchImpl ?? fetch;
  async function query(apiKey, accountId, signal) {
    const sql = `BEGIN READ ONLY;\nSET LOCAL statement_timeout = '12000ms';\nSELECT meter_portal.lookup_reset_target('${hash(apiKey)}',${accountId});\nROLLBACK;\n`;
    const opts = {stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false};
    let binary; let args;
    if (transport === 'postgres') {
      binary=config.psqlBinary ?? 'psql'; args=['-X','-q','-At','-v','ON_ERROR_STOP=1','--no-password'];
      opts.env={...process.env,PGHOST:config.pgHost,PGPORT:String(config.pgPort ?? 5432),PGDATABASE:config.pgDatabase,PGUSER:config.pgUser,PGPASSFILE:config.pgPassFile,PGCONNECT_TIMEOUT:'10'};
      for (const key of ['PGPASSWORD','PGSERVICE','PGSERVICEFILE','PGHOSTADDR']) delete opts.env[key];
    } else {
      binary=config.sshBinary ?? 'ssh';
      args=['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o',`UserKnownHostsFile=${config.knownHosts}`,'-o','ConnectTimeout=10','-o','IdentitiesOnly=yes','-i',config.identityFile,`${config.user}@${config.host}`,`sudo -n docker exec -i ${config.container} sh -c 'exec psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`];
    }
    return new Promise((resolve,reject) => {
      signal.throwIfAborted();
      const child=(config.spawnImpl ?? spawn)(binary,args,opts);
      let done=false; let size=0; const parts=[];
      const finish=(error,value) => { if(done)return; done=true; signal.removeEventListener('abort',abort); error?reject(error):resolve(value); };
      const abort=()=> {child.kill();finish(fail('QUOTA_RESET_AUTH_UNAVAILABLE'));};
      signal.addEventListener('abort',abort,{once:true});
      child.on('error',()=>finish(fail('QUOTA_RESET_AUTH_UNAVAILABLE')));
      child.stdin.on('error',abort); child.stderr.on('data',()=>{});
      child.stdout.on('data',(part)=>{size+=part.length;if(size>1_048_576)return abort();parts.push(part);});
      child.on('close',(code)=>{if(code!==0)return finish(fail('QUOTA_RESET_AUTH_UNAVAILABLE'));try{finish(null,JSON.parse(Buffer.concat(parts).toString('utf8')));}catch{finish(fail('QUOTA_RESET_AUTH_UNAVAILABLE'));}});
      child.stdin.end(sql);
      if(signal.aborted)abort();
    });
  }
  async function authorize({apiKey,accountId,signal,purpose='reset'}) {
    accountId=String(accountId);
    if (!['reset','status'].includes(purpose) || !token(apiKey) || !id(accountId)) throw fail('QUOTA_RESET_FORBIDDEN');
    const controller=new AbortController();
    const abort=()=>controller.abort(); signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    const timer=setTimeout(abort,20_000);
    try {
      const usageUrl=new URL('/v1/usage',base.origin);usageUrl.searchParams.set('days','1');
      const response=await fetchImpl(usageUrl,{method:'GET',headers:{Authorization:`Bearer ${apiKey}`,Accept:'application/json'},signal:controller.signal,redirect:'error',credentials:'omit',cache:'no-store'});
      if(response.status!==200 || response.redirected){await response.body?.cancel().catch(()=>{});throw fail('QUOTA_RESET_FORBIDDEN');}
      const usage=await json(response,controller.signal);
      if(usage?.isValid!==true)throw fail('QUOTA_RESET_FORBIDDEN');
      const raw=await query(apiKey,accountId,controller.signal);
      if(raw?.allowed!==true || raw.accountId!==accountId) throw fail('QUOTA_RESET_FORBIDDEN');
      if(!digest(raw.scopeFingerprint) || !digest(raw.identityFingerprint) || !digest(raw.protectedFingerprint)
        || (raw.resetCount!==null && (!Number.isSafeInteger(raw.resetCount) || raw.resetCount<0 || raw.resetCount>9999))) throw fail('QUOTA_RESET_SOURCE_INVALID');
      if(purpose==='reset') {
        if(protectedIds.has(accountId)) throw fail('RESET_ACCOUNT_MAINTENANCE');
        if(raw.resetCount===0) throw fail('RESET_NO_CREDITS');
        if(raw.resetEligible!==true) throw fail(eligibilityErrors[raw.resetBlockReason] ?? 'RESET_SNAPSHOT_UNAVAILABLE');
        if(raw.resetCount===null || !digest(raw.creditFingerprint)) throw fail('RESET_SNAPSHOT_UNAVAILABLE');
      }
      const target={accountId,scopeFingerprint:raw.scopeFingerprint,identityFingerprint:raw.identityFingerprint,protectedFingerprint:raw.protectedFingerprint,creditFingerprint:digest(raw.creditFingerprint) ? raw.creditFingerprint : null,resetCount:raw.resetCount,
        resetCountUpdatedAt:typeof raw.resetCountUpdatedAt==='string' && Number.isFinite(Date.parse(raw.resetCountUpdatedAt)) ? new Date(raw.resetCountUpdatedAt).toISOString():null};
      target.fingerprint=hash(JSON.stringify({accountId,scope:target.scopeFingerprint,identity:target.identityFingerprint,protected:target.protectedFingerprint,credit:target.creditFingerprint})); if(purpose==='reset')issued.add(target); return Object.freeze(target);
    } catch(error) {
      if(publicErrors.has(error?.code))throw error;
      throw fail('QUOTA_RESET_AUTH_UNAVAILABLE');
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);}
  }
  async function adminKey() {
    let key=config.adminKey;
    if(key===undefined){
      try {
        const stat=await lstat(config.adminKeyFile);
        if(!stat.isFile() || stat.isSymbolicLink() || stat.size>16384)throw fail('QUOTA_RESET_CONFIG_INVALID');
        key=(await readFile(config.adminKeyFile,'utf8')).trim();
      } catch {throw fail('QUOTA_RESET_CONFIG_INVALID');}
    }
    if(!token(key))throw fail('QUOTA_RESET_CONFIG_INVALID');
    return key;
  }
  // Resolve credentials before durable dispatch intent, without exposing them in journals.
  async function prepareDispatch(target) {
    if(!issued.has(target))throw fail('QUOTA_RESET_TARGET_INVALID');
    const key=await adminKey();const dispatch=Object.freeze({});
    dispatches.set(dispatch,{target,key});return dispatch;
  }
  function nativeResult(response,payload,accountId,operationId) {
    const data=payload?.data;
    if(response.status!==200 || response.redirected
      || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
      || !payload || Array.isArray(payload) || payload.code!==0 || !data || Array.isArray(data)
      || data.protocol_version!==1 || data.operation_id!==operationId || data.account_id!==accountId)throw fail('QUOTA_RESET_UNCERTAIN');
    if(data.status==='succeeded')return {success:true,...(warnings.has(data.warning_code)?{warningCode:data.warning_code}:{})};
    if(data.status==='not_needed')return {success:false,notNeeded:true};
    if(data.status==='failed' && data.failure_code==='RESET_NOT_DISPATCHED')return {success:false,failureCode:'RESET_NATIVE_NOT_DISPATCHED'};
    if(['pending','uncertain'].includes(data.status))return {success:false,pending:data.status==='pending'};
    throw fail('QUOTA_RESET_UNCERTAIN');
  }
  async function requestOperation({accountId,operationId,key,method}) {
    const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),method==='POST'?timeoutMs:20_000);
    try {
      const url=new URL('/api/v1/admin/openai/accounts/'+accountId+'/reset-quota/operations/'+operationId,base.origin);
      const response=await fetchImpl(url,{method,
        headers:{'x-api-key':key,...(method==='POST'?{'Content-Type':'application/json'}:{}),Accept:'application/json'},
        ...(method==='POST'?{body:'{}'}:{}),signal:controller.signal,redirect:'error',credentials:'omit',cache:'no-store'});
      if(method==='POST' && [401,403].includes(response.status) && !response.redirected) {
        const rejection=await json(response,controller.signal);
        if(adminRejected(response,rejection))return {success:false,failureCode:'RESET_ADMIN_AUTH_REJECTED'};
        throw fail('QUOTA_RESET_UNCERTAIN');
      }
      if(response.status!==200 || response.redirected){await response.body?.cancel().catch(()=>{});throw fail('QUOTA_RESET_UNCERTAIN');}
      return nativeResult(response,await json(response,controller.signal),accountId,operationId);
    } catch {throw fail('QUOTA_RESET_UNCERTAIN');} finally {clearTimeout(timer);}
  }
  async function reset(target,{operationId,dispatch}={}) {
    if(!issued.has(target))throw fail('QUOTA_RESET_TARGET_INVALID');
    const ticket=dispatches.get(dispatch);
    if(!operationIdValid(operationId) || ticket?.target!==target)throw fail('QUOTA_RESET_TARGET_INVALID');
    issued.delete(target);dispatches.delete(dispatch);
    return requestOperation({accountId:target.accountId,operationId,key:ticket.key,method:'POST'});
  }
  async function reconcile({accountId,operationId}) {
    if(!id(accountId) || !operationIdValid(operationId))throw fail('QUOTA_RESET_TARGET_INVALID');
    return requestOperation({accountId,operationId,key:await adminKey(),method:'GET'});
  }
  return {authorize,prepareDispatch,reset,reconcile,protocolVersion:1};
}

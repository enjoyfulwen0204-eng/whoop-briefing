import {ANALYTICS_PATH,validateAnalyticsRequest} from './nightAnalytics.js';
import {COMPANION_PATH,validateCompanionRequest,EXTRAS_PATH,validateExtrasRequest} from './companionService.js';
import { BRIEFING_TRIGGER, verifyTriggerRequest, bodySha256 } from './briefingTriggerAuth.js';
import { log } from './logger.js';
import { validatePhaseRequest,configurationProof } from './phase4ExecutionStore.js';
import {executionProfile} from './phase4Rollback.js';
import {runningReleaseSha} from './phase4Release.js';
import {publicBetaConfiguration,publicBetaKeys} from './publicBetaConfig.js';
import {CONTINUATION_PATH,validateContinuationQuery} from './phase4Continuation.js';
import {MORNING_READINESS_PATH,validateMorningReadinessRequest} from './morningReadiness.js';
import {beginMemoryStage, endMemoryStage, webhookHours} from './stageMemoryDiagnostics.js';
import {recordRoundMemory} from './roundMemory.js';

export function createBriefingEndpoint({
  secret, runPhase, discoverContinuation, runReadiness, runCompanion, runAnalytics, runExtras, runtimeCounts, now = () => Date.now(), maxBodyBytes = BRIEFING_TRIGGER.MAX_BODY_BYTES,environment=process.env,
}) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw new Error('BRIEFING_TRIGGER_SECRET must be at least 32 bytes');
  }
  if (typeof runPhase !== 'function') throw new Error('runPhase is required');
  const recent = new Map();
  const prune = (at) => {
    for (const [id, v] of recent) if (at - v.at > BRIEFING_TRIGGER.MAX_CLOCK_SKEW_MS) recent.delete(id);
  };

  return async function briefingEndpoint(req, body) {
    const rawUrl = String(req.url ?? '');
    const path = rawUrl.split('?')[0];
    if (![BRIEFING_TRIGGER.PATH,CONTINUATION_PATH,MORNING_READINESS_PATH,COMPANION_PATH,ANALYTICS_PATH,EXTRAS_PATH].includes(path)) return null;
    if (rawUrl !== path) return { status: 400, body: { ok: false, error: 'query_not_allowed' } };
    if (req.method !== 'POST') return { status: 405, body: { ok: false, error: 'method_not_allowed' } };
    if (!String(req.headers?.['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return { status: 415, body: { ok: false, error: 'unsupported_media_type' } };
    }
    if (Buffer.byteLength(body) > maxBodyBytes) return { status: 413, body: { ok: false, error: 'body_too_large' } };
    let parsed;
    try {
      parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
    } catch {
      return { status: 400, body: { ok: false, error: 'invalid_json' } };
    }

    const timestamp = String(req.headers?.['x-briefing-timestamp'] ?? '');
    const requestId = String(req.headers?.['x-briefing-request-id'] ?? '');
    const signature = String(req.headers?.['x-briefing-signature'] ?? '');
    const at = now();
    const auth = verifyTriggerRequest({
      timestamp, requestId, method: req.method, path, body, signature, secret, now: at,
    });
    if (!auth.ok) {
      log.warn('briefing_trigger_rejected', { reason: auth.reason });
      return { status: 401, body: { ok: false, error: 'unauthorized' } };
    }

    if(path===CONTINUATION_PATH){
      if(executionProfile(environment)==='RC2_V32_ROLLBACK'||typeof discoverContinuation!=='function')return {status:503,body:{ok:false,error:'continuation_unavailable'}};
      try{validateContinuationQuery(parsed);}catch{return {status:400,body:{ok:false,error:'CONTINUATION_QUERY_INVALID'}};}
      try{return await discoverContinuation({query:parsed});}catch(error){
        const code=['RELEASE_CHECKOUT_MISMATCH','EXECUTION_CONFIG_CHANGED','CONTINUATION_TRANSPORT_IDENTITY_UNAVAILABLE'].includes(error?.code)?error.code:'CONTINUATION_DISCOVERY_FAILED';
        return {status:code==='RELEASE_CHECKOUT_MISMATCH'?403:code==='CONTINUATION_DISCOVERY_FAILED'?503:409,body:{ok:false,error:code}};
      }
    }

    const originalBody=body;
    const readiness=path===MORNING_READINESS_PATH,companion=path===COMPANION_PATH,analytics=path===ANALYTICS_PATH,extras=path===EXTRAS_PATH;
    if(extras&&typeof runExtras!=='function')return {status:503,body:{ok:false,error:'extras_unavailable'}};
    if(analytics&&typeof runAnalytics!=='function')return {status:503,body:{ok:false,error:'analytics_unavailable'}};
    if(companion&&typeof runCompanion!=='function')return {status:503,body:{ok:false,error:'companion_unavailable'}};
    if(readiness&&typeof runReadiness!=='function')return {status:503,body:{ok:false,error:'readiness_unavailable'}};
    if(!readiness&&!companion&&!analytics&&!extras&&executionProfile(environment)==='RC2_V32_ROLLBACK'&&parsed.phase===undefined){
      const releaseSha=runningReleaseSha(environment);
      parsed={requestId,releaseSha,phase:'SYNC',triggerSource:'cloudflare',executionMode:'OFF',
        configProof:configurationProof(publicBetaKeys(environment),publicBetaConfiguration(environment),environment,releaseSha),legacyBodyDigest:bodySha256(originalBody)};
      body=JSON.stringify(parsed);
    }
    try { extras?validateExtrasRequest(parsed):analytics?validateAnalyticsRequest(parsed):companion?validateCompanionRequest(parsed):readiness?validateMorningReadinessRequest(parsed):validatePhaseRequest(parsed); }
    catch { return {status:400,body:{ok:false,error:'EXECUTION_REQUEST_INVALID'}}; }
    if(parsed.requestId!==requestId||parsed.triggerSource!=='cloudflare')return {status:400,body:{ok:false,error:'EXECUTION_IDENTITY_INVALID'}};
    prune(at);
    const identity=bodySha256(originalBody),previous=recent.get(requestId);
    if(previous) {
      if(previous.identity!==identity)return {status:409,body:{ok:false,error:'REQUEST_ID_CONFLICT'}};
      return previous.promise;
    }
    const started=Date.now();
    log.info('briefing_trigger_received',{source:'cloudflare',phase:parsed.phase});
    const stage = extras ? 'extras' : companion ? 'companion' : parsed.phase === 'SYNC' ? 'sync' : null;
    webhookHours.flush();
    const promise=(async()=>{
      const sample = beginMemoryStage(stage);
      try {
        const response=await (extras?runExtras:analytics?runAnalytics:companion?runCompanion:readiness?runReadiness:runPhase)({request:parsed,body});
        log.info('briefing_trigger_finished',{source:'cloudflare',phase:parsed.phase,duration_ms:Date.now()-started});
        if(response.body?.result?.resumable===true||response.status===503||response.body?.result?.outcome==='COMMIT_INDETERMINATE')recent.delete(requestId);
        return response;
      } catch(error) {
        recent.delete(requestId);
        const code=['REQUEST_ID_CONFLICT','REQUEST_PENDING','REQUEST_SCOPE_PENDING','SYNC_HANDOFF_REJECTED','EXECUTION_CONFIG_CHANGED','RELEASE_CHECKOUT_MISMATCH','EXECUTION_STALE_REQUEST'].includes(error?.code)?error.code:'PHASE_EXECUTION_FAILED';
        return {status:code==='EXECUTION_STALE_REQUEST'?410:['REQUEST_ID_CONFLICT','REQUEST_PENDING','REQUEST_SCOPE_PENDING'].includes(code)?409:['SYNC_HANDOFF_REJECTED','RELEASE_CHECKOUT_MISMATCH'].includes(code)?403:503,
          body:{ok:false,error:code,...(code==='REQUEST_PENDING'&&Number.isSafeInteger(error.retryAfterMs)&&error.retryAfterMs>=0&&error.retryAfterMs<=225000?{retryAfterMs:error.retryAfterMs}:{})}};
      } finally {
        endMemoryStage(stage, sample);
        // Extras is the last common phase of every natural tick. Its owned DB
        // has closed here. Use the same point on nights with optional analytics.
        if (extras) recordRoundMemory(recent.size, runtimeCounts);
      }
    })();
    recent.set(requestId,{at,identity,promise});
    return promise;
  };
}

import {BUFFER_PATH,BUFFER_PROBE_PATH,createEncryptedWhoopBuffer,createWhoopBufferProbeAuthenticator} from './whoop-event-buffer.js';
import {APPROVED_WHOOP_BUFFER_PIN} from './whoop-buffer-approval.js';
const PATH='/internal/briefing/run';
const CONTINUATION_PATH='/internal/briefing/continuation';
export const MAX_CONTINUATION_SEGMENTS=2;
export const MAX_SYNC_CONTINUATION_SEGMENTS=3;
export const MAX_ATTEMPTS=2;
export const TIMEOUT_MS=180_000;
export const DRAIN_TIMEOUT_MS=100_000;
export const WAKE_TIMEOUT_MS=90_000;
const WAKE_ATTEMPT_MS=18_000,WAKE_RETRY_MS=2_000;
const COMPANION_HTTP_MS=55_000,EXTRAS_HTTP_MS=55_000,ANALYTICS_HTTP_MS=100_000;
export const MAX_RESPONSE_BYTES=16*1024;
export const MAX_CONFIGURED_WINDOW_MS=MAX_ATTEMPTS*(TIMEOUT_MS+DRAIN_TIMEOUT_MS)+1000;
export const REDIRECT_MODE='manual';
export const ALLOWED_REDIRECT_MODES=Object.freeze(['follow','manual']);
export const isRedirect=status=>status>=300&&status<400;
export const retryableStatus=status=>[429,502,503,504].includes(status);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const hex=bytes=>[...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
const sha256=async text=>hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
const canonical=value=>JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])));
const syncScopes=new Set(['sync','sync-and-stage6-shadow']);
const drainScopes=new Set(['stage6-shadow','sync-and-stage6-shadow']);
const syncSuccessOutcomes=new Set(['COMPLETE_SUCCESS','NO_NEW_DATA_SUCCESS','INTENTIONALLY_INAPPLICABLE']);
export async function canonicalMessage({timestamp,requestId,method,path,body}) {return [timestamp,requestId,method.toUpperCase(),path,await sha256(body)].join('\n');}
export async function signRequest(args,secret) {
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return `v1=${hex(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(await canonicalMessage(args))))}`;
}
function error(category,nonRetryable=false) {const e=new Error(category);e.category=category;e.nonRetryable=nonRetryable;return e;}
async function raceAbort(work,signal) {
 if(signal.aborted){void Promise.resolve(work).catch(()=>{});throw error('timeout');}let onAbort;
 const aborted=new Promise((_,reject)=>{onAbort=()=>reject(error('timeout'));signal.addEventListener('abort',onAbort,{once:true});});
 try{const result=await Promise.race([work,aborted]);if(signal.aborted)throw error('timeout');return result;}
 finally{signal.removeEventListener('abort',onAbort);}
}
export async function readResponseBody(response,{controller,maxBytes=MAX_RESPONSE_BYTES,deadlineAt=Infinity,now=Date.now}={}) {
 if(!response.body?.getReader)throw error('invalid_response',true);
 const reader=response.body.getReader(),chunks=[];let size=0,done=false;
 const assertTime=()=>{if(now()>=deadlineAt||controller.signal.aborted)throw error('timeout');};
 try{
  while(true){assertTime();const part=await raceAbort(reader.read(),controller.signal);assertTime();if(part.done){done=true;break;}
   size+=part.value.byteLength;if(size>maxBytes){controller.abort();throw error('body_too_large',true);}chunks.push(part.value);}
  const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.byteLength;}
  assertTime();return new TextDecoder().decode(bytes);
 }finally{
  if(!done){controller.abort();try{void reader.cancel().catch(()=>{});}catch{}}
  try{reader.releaseLock();}catch{}
 }
}
async function waitForRender(env,wake,{fetchImpl=fetch,now=Date.now,sleep=delay,setTimer=setTimeout,clearTimer=clearTimeout,deadlineAt}){
 const endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||endpoint.username||endpoint.password
   ||/replace|placeholder/i.test(endpoint.hostname))throw error('configuration',true);
 const health=new URL('/health',endpoint);
 while(now()<deadlineAt){
  wake.attempts++;
  const controller=new AbortController(),attemptEnd=Math.min(deadlineAt,now()+WAKE_ATTEMPT_MS);
  const timer=setTimer(()=>controller.abort(),attemptEnd-now());
  let response;
  try{
   const pending=Promise.resolve(fetchImpl(health.toString(),{method:'GET',redirect:REDIRECT_MODE,cache:'no-store',
    headers:{accept:'application/json'},signal:controller.signal})).then(value=>{
     if(controller.signal.aborted){try{void value.body?.cancel().catch(()=>{});}catch{}}
     return value;
    });
   response=await raceAbort(pending,controller.signal);wake.http=response.status;
   if(response.status===200){
    const raw=await readResponseBody(response,{controller,maxBytes:2048,deadlineAt:attemptEnd,now});
    const body=JSON.parse(raw);
    if(body?.ok===true&&body.service==='telegram-webhook'&&body.scheduler==='enabled')return;
   }
  }catch{
   // A cold proxy response, connection failure, or a timed-out probe is retried.
  }finally{controller.abort();clearTimer(timer);try{void response?.body?.cancel().catch(()=>{});}catch{}}
  const remaining=deadlineAt-now();
  if(remaining>0)await sleep(Math.min(remaining,WAKE_RETRY_MS));
 }
 throw error('wake_timeout',true);
}
export async function invoke(env,{fetchImpl=fetch,now=()=>Date.now(),sleep=delay,timeoutMs=TIMEOUT_MS,
 drainTimeoutMs=DRAIN_TIMEOUT_MS,setTimer=setTimeout,clearTimer=clearTimeout,signal,signImpl=signRequest,deadlineAt=Infinity,requestRoot=crypto.randomUUID()}={}) {
 deadlineAt=Math.min(deadlineAt,now()+MAX_CONFIGURED_WINDOW_MS);
 const endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||/replace|placeholder/i.test(endpoint.hostname))throw error('configuration',true);
 if(!env.BRIEFING_TRIGGER_SECRET||new TextEncoder().encode(env.BRIEFING_TRIGGER_SECRET).length<32
   ||!['OFF','SHADOW'].includes(env.BRIEFING_EXECUTION_MODE)||!/^[a-f0-9]{40}$/.test(env.BRIEFING_RELEASE_SHA??'')||!/^[a-f0-9]{64}$/.test(env.BRIEFING_CONFIG_PROOF))throw error('configuration',true);
 deadlineAt=Math.min(deadlineAt,now()+MAX_CONFIGURED_WINDOW_MS);
 const assertCaller=()=>{if(signal?.aborted)throw error('cancelled',true);if(now()>=deadlineAt)throw error('timeout',true);};
 assertCaller();
 const root=requestRoot;
 const continuation=env.BRIEFING_CONTINUATION_DISCOVERY==='on';
 if(![undefined,'on','off'].includes(env.BRIEFING_CONTINUATION_DISCOVERY))throw error('configuration',true);
 const scope=env.BRIEFING_CONTINUATION_SCOPE,syncContinuation=continuation&&syncScopes.has(scope),drainContinuation=continuation&&drainScopes.has(scope);
 if(![undefined,'off',...syncScopes,...drainScopes].includes(scope)
  ||continuation&&!syncContinuation&&!drainContinuation
  ||drainScopes.has(scope)&&env.BRIEFING_EXECUTION_MODE!=='SHADOW'
  ||(syncScopes.has(scope)||drainScopes.has(scope))&&!continuation)throw error('configuration',true);
 let recovered=null;
 if(continuation){
  const requestId=crypto.randomUUID(),timestamp=String(now());
  const body=canonical({releaseSha:env.BRIEFING_RELEASE_SHA,executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF,scope:env.BRIEFING_CONTINUATION_SCOPE});
  const controller=new AbortController(),onAbort=()=>controller.abort();signal?.addEventListener('abort',onAbort,{once:true});
  const discoveryDeadline=Math.min(deadlineAt,now()+30000),timer=setTimer(()=>controller.abort(),discoveryDeadline-now());let response;
  try{
   assertCaller();if(signal?.aborted)controller.abort();
   const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path:CONTINUATION_PATH,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
   assertCaller();if(controller.signal.aborted||now()>=discoveryDeadline)throw error('timeout',true);
   const pendingDiscovery=Promise.resolve(fetchImpl(new URL(CONTINUATION_PATH,endpoint).toString(),{method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
    headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}})).then(value=>{
      if(controller.signal.aborted){try{void value.body?.cancel().catch(()=>{});}catch{}}return value;
    });
   response=await raceAbort(pendingDiscovery,controller.signal);
   const text=await readResponseBody(response,{controller,deadlineAt:discoveryDeadline,now});assertCaller();
   let payload;try{payload=JSON.parse(text);}catch{throw error('invalid_discovery',true);}
   if(response.status!==200||payload?.ok!==true)throw error('continuation_discovery_failed',true);
   if(['TERMINAL_FAILURE','STALE_REQUEST'].includes(payload.state))throw error(payload.state==='STALE_REQUEST'?'stale_request':'terminal_phase_failure',true);
   if(payload.state==='NONE'){if(payload.requestBody!==null)throw error('invalid_discovery',true);}
   else{
    if(!['IN_PROGRESS','INCOMPLETE_RESUMABLE','COMMIT_UNCERTAIN','WORK_COMMITTED_UNFINALIZED','FINALIZED_SUCCESS'].includes(payload.state)
     ||typeof payload.requestBody!=='string'||new TextEncoder().encode(payload.requestBody).length>1024)throw error('invalid_discovery',true);
    let request;try{request=JSON.parse(payload.requestBody);}catch{throw error('invalid_discovery',true);}
    const required=request.phase==='STAGE6_DRAIN'?'configProof,executionMode,handoff,phase,releaseSha,requestId,syncRequestId,triggerSource':'configProof,executionMode,phase,releaseSha,requestId,triggerSource';
    if(Object.keys(request).sort().join(',')!==required||!['SYNC','STAGE6_DRAIN'].includes(request.phase)
     ||request.phase==='SYNC'&&(payload.state!=='FINALIZED_SUCCESS'&&(!syncContinuation||!/^p4s1_[a-zA-Z0-9_-]{10,122}$/.test(request.requestId??''))
      ||/^p4s1_/.test(request.requestId??'')&&!syncContinuation)
     ||request.phase==='STAGE6_DRAIN'&&(!drainContinuation||!/^p4c1_[a-zA-Z0-9_-]{10,122}$/.test(request.requestId??''))||request.triggerSource!=='cloudflare'||request.releaseSha!==env.BRIEFING_RELEASE_SHA||request.executionMode!==env.BRIEFING_EXECUTION_MODE
     ||request.configProof!==env.BRIEFING_CONFIG_PROOF||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{15,127}$/.test(request.requestId)||canonical(request)!==payload.requestBody)throw error('invalid_discovery',true);
    if(request.phase==='STAGE6_DRAIN'&&(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{15,127}$/.test(request.syncRequestId)||!/^[a-f0-9]{64}$/.test(request.handoff)||request.requestId===request.syncRequestId))throw error('invalid_discovery',true);
    recovered={requestId:request.requestId,body:payload.requestBody,phase:request.phase};
   }
  }finally{controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);signal?.removeEventListener('abort',onAbort);}
 }
 async function phase(phaseName,handoff) {
  const requestId=recovered?.phase===phaseName?recovered.requestId:drainContinuation&&handoff?`p4c1_${await sha256(`stage6-drain-v1:${handoff.requestId}`)}`:`${phaseName==='SYNC'&&syncContinuation?'p4s1_':''}${root}_${phaseName.toLowerCase()}`;
  const serialize=continuation?canonical:JSON.stringify;
  const body=recovered?.phase===phaseName?recovered.body:serialize({requestId,releaseSha:env.BRIEFING_RELEASE_SHA,phase:phaseName,executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF,
   ...(handoff?{syncRequestId:handoff.requestId,handoff:handoff.token}:{})});
  let last, retryWait=0;
  const scopedSync=phaseName==='SYNC'&&syncContinuation;
  const maxAttempts=scopedSync?MAX_SYNC_CONTINUATION_SEGMENTS:phaseName==='STAGE6_DRAIN'&&drainContinuation?MAX_CONTINUATION_SEGMENTS:MAX_ATTEMPTS;
  for(let attempt=1;attempt<=maxAttempts;attempt++) {
   assertCaller();
   const timestamp=String(now());
   const controller=new AbortController(),onAbort=()=>controller.abort();signal?.addEventListener('abort',onAbort,{once:true});
   if(signal?.aborted)controller.abort();
   const attemptDeadline=Math.min(deadlineAt,now()+(phaseName==='SYNC'?timeoutMs:drainTimeoutMs));
   const assertAttempt=()=>{assertCaller();if(controller.signal.aborted||now()>=attemptDeadline)throw error('timeout');};
   const timer=setTimer(()=>controller.abort(),attemptDeadline-now());
   let response;
   try{
    assertCaller();
    const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path:PATH,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
    assertAttempt();
    const pendingResponse=Promise.resolve(fetchImpl(endpoint.toString(),{method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
     headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}}))
      .then(value=>{if(controller.signal.aborted){try{void value.body?.cancel().catch(()=>{});}catch{}}return value;});
    response=await raceAbort(pendingResponse,controller.signal);
    assertAttempt();
    const text=await readResponseBody(response,{controller,deadlineAt:attemptDeadline,now});assertAttempt();let payload;try{payload=JSON.parse(text);}catch{payload=null;}
    if(isRedirect(response.status))throw error('redirect',true);
    if([401,403].includes(response.status))throw error('authentication',true);
    if(response.status===200&&!payload)throw error('invalid_response',true);
    if(response.status===200&&payload?.ok===true&&payload.phase===phaseName&&payload.source==='cloudflare'
      &&payload.result?.settlementState==='FINALIZED_SUCCESS'&&(phaseName!=='SYNC'||payload.syncComplete===true)) {
      if(scopedSync&&(!syncSuccessOutcomes.has(payload.result.outcome)||payload.result.resumable===true))throw error('invalid_response',true);
      console.log(JSON.stringify({event:'briefing_phase_ok',phase:phaseName,attempt,status:response.status}));
      return {requestId,payload,status:response.status,attempt};
    }
    if(response.status===202 && payload?.result?.resumable===true && payload.phase===phaseName && payload.source==='cloudflare' && payload.ok===false) {
      if(scopedSync&&(payload.syncComplete!==false||payload.drainAuthorized!==false||payload.handoff!==undefined
       ||['WORK_COMMITTED','FINALIZED_SUCCESS','FINALIZED_FAILURE'].includes(payload.result.settlementState)))throw error('invalid_response',true);
      const wait=payload.result.retryAfterMs;
      if(!Number.isSafeInteger(wait)||wait<0||wait>15_000)throw error('invalid_response',true);
      retryWait=wait;
      const pending=error('continuation_pending');pending.requestId=requestId;pending.resumable=true;
      pending.acknowledgedSyncYield=scopedSync&&payload.result.outcome==='PARTIAL'&&payload.result.continuationState==='INCOMPLETE_RESUMABLE'
       &&payload.result.yieldReason==='COMPLETED_UNITS_BUDGET'&&wait===0;
      throw pending;
    }
    if(response.status===207||(payload?.syncComplete===false&&payload?.result?.outcome!=='COMMIT_INDETERMINATE'))throw error('sync_incomplete',true);
    if((phaseName==='STAGE6_DRAIN'&&drainContinuation||scopedSync)&&response.status===409&&['REQUEST_PENDING','REQUEST_SCOPE_PENDING'].includes(payload?.error)){
      const delay=payload.retryAfterMs??15000;
      if(!Number.isSafeInteger(delay)||delay<0||delay>225000)throw error('invalid_response',true);
      retryWait=delay;
      const pending=error('continuation_pending');pending.requestId=requestId;pending.resumable=true;pending.coordinationPending=true;throw pending;
    }
    last=error(isRedirect(response.status)?'redirect':response.status===401||response.status===403?'authentication':`http_${Math.floor(response.status/100)}xx`,
      !retryableStatus(response.status)&&!(response.status===409&&['REQUEST_PENDING','REQUEST_SCOPE_PENDING'].includes(payload?.error)));
    throw last;
   }catch(e){if(now()>=deadlineAt)throw error('timeout',true);if(signal?.aborted)throw error('cancelled',true);last=e;if(e?.name==='TypeError'&&/redirect/i.test(e.message))last=error('redirect',true);if(!last.category)last=error(controller.signal.aborted?'timeout':'transport');
    // A third scoped SYNC leg requires a known resumable acknowledgement.
    // Unknown transport/COMMIT acknowledgements retain the ordinary two-attempt
    // bound; every retry still signs the exact body for fresh app reconciliation.
    if(last.nonRetryable||attempt===maxAttempts||scopedSync&&attempt>=MAX_ATTEMPTS&&!last.acknowledgedSyncYield&&!last.coordinationPending)throw last;}
   finally{controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);signal?.removeEventListener('abort',onAbort);}
   const wait=Math.max(attempt*500,retryWait);retryWait=0;
   if(now()+wait>=deadlineAt)throw last;
   // Cancellation and the original whole deadline also bound backoff. A
   // custom sleep may ignore abort; discard its late completion safely.
   const waiting=new AbortController(),cancelWait=()=>waiting.abort();signal?.addEventListener('abort',cancelWait,{once:true});
   if(signal?.aborted)waiting.abort();const waitTimer=setTimer(()=>waiting.abort(),Math.max(0,deadlineAt-now()));
   try{await raceAbort(sleep(wait),waiting.signal);assertCaller();}
   catch(errorValue){if(signal?.aborted)throw error('cancelled',true);if(now()>=deadlineAt)throw error('timeout',true);throw errorValue;}
   finally{clearTimer(waitTimer);signal?.removeEventListener('abort',cancelWait);}
  }
  throw last;
 }
 if(recovered?.phase==='STAGE6_DRAIN'){
  const drain=await phase('STAGE6_DRAIN');return {ok:true,status:drain.status,attempt:drain.attempt,phase:'STAGE6_DRAIN',outcome:drain.payload.result?.outcome};
 }
 const sync=await phase('SYNC');
 if(scope==='sync')return {ok:true,status:sync.status,attempt:sync.attempt,phase:'SYNC',drain:'DISABLED'};
 if(sync.payload.drainAuthorized!==true)return {ok:true,status:sync.status,attempt:sync.attempt,phase:'SYNC',drain:'DISABLED'};
 if(env.BRIEFING_EXECUTION_MODE!=='SHADOW'||!/^[a-f0-9]{64}$/.test(sync.payload.handoff))throw error('invalid_handoff',true);
 const drain=await phase('STAGE6_DRAIN',{requestId:sync.requestId,token:sync.payload.handoff});
 return {ok:true,status:drain.status,attempt:drain.attempt,phase:'STAGE6_DRAIN',outcome:drain.payload.result?.outcome};
}
export const READINESS_CRON='10 4-23 * * *';
export const MORNING_CRON='*/10 0-3 * * *';
export const READINESS_PATH='/internal/briefing/readiness';
export const READINESS_TIMEOUT_MS=100_000;
// One bounded signed readiness request. No continuation discovery, full SYNC,
// optional DRAIN, or immediate retry; durable daily claims govern the next tick.
export async function invokeReadiness(env,{fetchImpl=fetch,now=Date.now,signImpl=signRequest,
 setTimer=setTimeout,clearTimer=clearTimeout,timeoutMs=READINESS_TIMEOUT_MS}={}) {
 const endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||/replace|placeholder/i.test(endpoint.hostname)
  ||!env.BRIEFING_TRIGGER_SECRET||new TextEncoder().encode(env.BRIEFING_TRIGGER_SECRET).length<32
  ||!['OFF','SHADOW'].includes(env.BRIEFING_EXECUTION_MODE)||!/^[a-f0-9]{40}$/.test(env.BRIEFING_RELEASE_SHA??'')
  ||!/^[a-f0-9]{64}$/.test(env.BRIEFING_CONFIG_PROOF??'')||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>READINESS_TIMEOUT_MS)throw error('configuration',true);
 const requestId=crypto.randomUUID(),timestamp=String(now());
 const body=canonical({requestId,releaseSha:env.BRIEFING_RELEASE_SHA,kind:'MORNING_READINESS_V1',
  executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF});
 const controller=new AbortController(),deadlineAt=now()+timeoutMs,timer=setTimer(()=>controller.abort(),timeoutMs);let response;
 try {
  const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path:READINESS_PATH,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
  if(controller.signal.aborted||now()>=deadlineAt)throw error('timeout',true);
  response=await raceAbort(Promise.resolve(fetchImpl(new URL(READINESS_PATH,endpoint).toString(),{
   method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
   headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}})),controller.signal);
  const text=await readResponseBody(response,{controller,deadlineAt,now});let payload;
  try{payload=JSON.parse(text);}catch{throw error('invalid_readiness',true);}
  if(response.status!==200||payload?.ok!==true||payload.kind!=='MORNING_READINESS_V1'||payload.source!=='cloudflare'
    ||payload.releaseSha!==env.BRIEFING_RELEASE_SHA||payload.readinessChecked!==true||payload.syncComplete!==false
    ||payload.drainAuthorized!==false||payload.handoff!==undefined)throw error('readiness_failed',true);
  console.log(JSON.stringify({event:'morning_readiness_ok',status:200}));
  return {ok:true,kind:payload.kind,status:200};
 } finally {controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);}
}
export const COMPANION_CRON=READINESS_CRON;
export async function invokeCompanion(env,{fetchImpl=fetch,now=Date.now,signImpl=signRequest,setTimer=setTimeout,clearTimer=clearTimeout,timeoutMs=55000}={}){
 if(![undefined,'off','on'].includes(env.BRIEFING_COMPANION_ENABLED))throw error('configuration',true);
 if(env.BRIEFING_COMPANION_ENABLED!=='on')return {enabled:false};
 const path='/internal/briefing/companion',endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||/replace|placeholder/i.test(endpoint.hostname)||!env.BRIEFING_TRIGGER_SECRET
  ||new TextEncoder().encode(env.BRIEFING_TRIGGER_SECRET).length<32||!['OFF','SHADOW'].includes(env.BRIEFING_EXECUTION_MODE)
  ||!/^[a-f0-9]{40}$/.test(env.BRIEFING_RELEASE_SHA??'')||!/^[a-f0-9]{64}$/.test(env.BRIEFING_CONFIG_PROOF??'')
  ||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>55000)throw error('configuration',true);
 const requestId=crypto.randomUUID(),timestamp=String(now()),body=canonical({requestId,releaseSha:env.BRIEFING_RELEASE_SHA,kind:'COMPANION_V1',executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF});
 const controller=new AbortController(),deadlineAt=now()+timeoutMs,timer=setTimer(()=>controller.abort(),timeoutMs);let response;
 try{const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
  if(controller.signal.aborted||now()>=deadlineAt)throw error('timeout',true);
  response=await raceAbort(Promise.resolve(fetchImpl(new URL(path,endpoint).toString(),{method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
   headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}})),controller.signal);
  const raw=await readResponseBody(response,{controller,deadlineAt,now});let payload;try{payload=JSON.parse(raw);}catch{throw error('invalid_companion',true);}
  const bound=payload?.kind==='COMPANION_V1'&&payload.source==='cloudflare'&&payload.releaseSha===env.BRIEFING_RELEASE_SHA&&payload.drainAuthorized===false&&payload.handoff===undefined;
  if(response.status!==200||payload?.ok!==true||!bound){
   if(bound)console.log(JSON.stringify({event:'companion_tick_incomplete',status:response.status,...safeProgress(payload)}));
   throw error('companion_failed',true);
  }
  console.log(JSON.stringify({event:'companion_tick_ok',status:200,enabled:payload.enabled===true,...safeProgress(payload)}));return {ok:true,kind:payload.kind,deferredSteps:safeDeferredSteps(payload.deferredSteps)};
 }finally{controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);}
}
export async function invokeExtras(env,{scheduledTime=null,nonce=crypto.randomUUID(),fetchImpl=fetch,now=Date.now,signImpl=signRequest,setTimer=setTimeout,clearTimer=clearTimeout,timeoutMs=55000}={}){
 if(![undefined,'off','on'].includes(env.BRIEFING_COMPANION_ENABLED))throw error('configuration',true);
 if(env.BRIEFING_COMPANION_ENABLED!=='on')return {enabled:false};
 const path='/internal/briefing/extras',endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||/replace|placeholder/i.test(endpoint.hostname)||!env.BRIEFING_TRIGGER_SECRET
  ||new TextEncoder().encode(env.BRIEFING_TRIGGER_SECRET).length<32||!['OFF','SHADOW'].includes(env.BRIEFING_EXECUTION_MODE)
  ||!/^[a-f0-9]{40}$/.test(env.BRIEFING_RELEASE_SHA??'')||!/^[a-f0-9]{64}$/.test(env.BRIEFING_CONFIG_PROOF??'')
  ||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>55000)throw error('configuration',true);
 const requestId=(Number.isSafeInteger(scheduledTime)?'energy_'+scheduledTime+'_':'')+nonce,timestamp=String(now()),body=canonical({requestId,releaseSha:env.BRIEFING_RELEASE_SHA,kind:'EXTRAS_V1',executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF});
 const controller=new AbortController(),deadlineAt=now()+timeoutMs,timer=setTimer(()=>controller.abort(),timeoutMs);let response;
 try{const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
  if(controller.signal.aborted||now()>=deadlineAt)throw error('timeout',true);
  response=await raceAbort(Promise.resolve(fetchImpl(new URL(path,endpoint).toString(),{method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
   headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}})),controller.signal);
  const raw=await readResponseBody(response,{controller,deadlineAt,now});let payload;try{payload=JSON.parse(raw);}catch{throw error('invalid_extras',true);}
  const bound=payload?.kind==='EXTRAS_V1'&&payload.source==='cloudflare'&&payload.releaseSha===env.BRIEFING_RELEASE_SHA&&payload.drainAuthorized===false&&payload.handoff===undefined;
  if(response.status!==200||payload?.ok!==true||!bound){
   if(bound)console.log(JSON.stringify({event:'extras_tick_incomplete',status:response.status,...safeProgress(payload)}));
   throw error('extras_failed',true);
  }
  console.log(JSON.stringify({event:'extras_tick_ok',status:200,enabled:payload.enabled===true,...safeProgress(payload)}));return {ok:true,kind:payload.kind,deferredSteps:safeDeferredSteps(payload.deferredSteps)};
 }finally{controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);}
}
export const analyticsScheduledAt=ms=>{const at=new Date(ms);return Number.isFinite(at.getTime())&&[19,20,21].includes(at.getUTCHours())&&at.getUTCMinutes()===10;};
export async function invokeAnalytics(env,{fetchImpl=fetch,now=Date.now,signImpl=signRequest,setTimer=setTimeout,clearTimer=clearTimeout,timeoutMs=100000}={}){
 const path='/internal/briefing/analytics',endpoint=new URL(env.BRIEFING_ENDPOINT_URL);
 if(endpoint.protocol!=='https:'||endpoint.pathname!==PATH||endpoint.search||endpoint.hash||/replace|placeholder/i.test(endpoint.hostname)||!env.BRIEFING_TRIGGER_SECRET
  ||new TextEncoder().encode(env.BRIEFING_TRIGGER_SECRET).length<32||!['OFF','SHADOW'].includes(env.BRIEFING_EXECUTION_MODE)
  ||!/^[a-f0-9]{40}$/.test(env.BRIEFING_RELEASE_SHA??'')||!/^[a-f0-9]{64}$/.test(env.BRIEFING_CONFIG_PROOF??'')
  ||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>100000)throw error('configuration',true);
 const requestId=crypto.randomUUID(),timestamp=String(now()),body=canonical({requestId,releaseSha:env.BRIEFING_RELEASE_SHA,kind:'NIGHT_ANALYTICS_V1',executionMode:env.BRIEFING_EXECUTION_MODE,triggerSource:'cloudflare',configProof:env.BRIEFING_CONFIG_PROOF});
 const controller=new AbortController(),deadlineAt=now()+timeoutMs,timer=setTimer(()=>controller.abort(),timeoutMs);let response;
 try{const signature=await raceAbort(signImpl({timestamp,requestId,method:'POST',path,body},env.BRIEFING_TRIGGER_SECRET),controller.signal);
  if(controller.signal.aborted||now()>=deadlineAt)throw error('timeout',true);
  response=await raceAbort(Promise.resolve(fetchImpl(new URL(path,endpoint).toString(),{method:'POST',body,signal:controller.signal,redirect:REDIRECT_MODE,
   headers:{'content-type':'application/json','x-briefing-timestamp':timestamp,'x-briefing-request-id':requestId,'x-briefing-signature':signature}})),controller.signal);
  const raw=await readResponseBody(response,{controller,deadlineAt,now});let payload;try{payload=JSON.parse(raw);}catch{throw error('invalid_analytics',true);}
  if(response.status!==200||payload?.ok!==true||payload.kind!=='NIGHT_ANALYTICS_V1'||payload.source!=='cloudflare'||payload.releaseSha!==env.BRIEFING_RELEASE_SHA||payload.drainAuthorized!==false||payload.handoff!==undefined)throw error('analytics_failed',true);
  console.log(JSON.stringify({event:'night_analytics_ok',status:200,deferred:payload.deferred===true,failed:payload.failed??0,deferred_steps:safeDeferredSteps(payload.deferredSteps)}));return {ok:true,kind:payload.kind,deferredSteps:safeDeferredSteps(payload.deferredSteps)};
 }finally{controller.abort();try{void response?.body?.cancel().catch(()=>{});}catch{}clearTimer(timer);}
}
// The entire natural tick, including wake and retries, fits within nine minutes.
export const MAX_SCHEDULED_WINDOW_MS=540_000;
const deferredNames=new Set(['daily','coach','weekly','low','insight','brief_update','no_sleep','prediction','timed_energy','family_daily','family_alert','family_weekly','LIGHT','HEAVY','MEMORY']);
function safeProgress(payload){
 const result={deferred_steps:safeDeferredSteps(payload.deferredSteps),interrupted_steps:safeDeferredSteps(payload.interruptedSteps),budget_exhausted:payload.budgetExhausted===true};
 for(const [key,field] of [['checked','checked'],['completed_users','completedUsers'],['unprocessed_users','unprocessedUsers'],['incomplete_users','incompleteUsers'],['failed','failed']])
  if(Number.isSafeInteger(payload[field])&&payload[field]>=0)result[key]=payload[field];
 return result;
}
export function safeDeferredSteps(value){return Object.fromEntries(Object.entries(value??{}).filter(([k,n])=>deferredNames.has(k)&&Number.isSafeInteger(n)&&n>0));}
export async function runScheduled(event,env,options={}){
  if(![READINESS_CRON,MORNING_CRON].includes(event.cron))throw error('unsupported_cron',true);
  const now=options.now??Date.now;
  const nonce=crypto.randomUUID(),requestRoot=Number.isSafeInteger(event.scheduledTime)?'energy_'+event.scheduledTime+'_'+nonce:nonce;
  const started=now(),deadlineAt=started+MAX_SCHEDULED_WINDOW_MS;
  const companionEnabled=env.BRIEFING_COMPANION_ENABLED==='on',night=analyticsScheduledAt(event.scheduledTime);
  const reserve=companionEnabled?COMPANION_HTTP_MS+EXTRAS_HTTP_MS+(night?ANALYTICS_HTTP_MS:0):0;
  const remaining=limit=>{const ms=Math.min(limit,deadlineAt-now());if(ms<1)throw error('timeout',true);return ms;};
  const wake={attempts:0,http:null};let ready=false,wakeDuration=0,syncDuration=0;
  let syncStatus=null,companionStatus=null,extrasStatus=null,analyticsStatus=null,analyticsDuration=0,companionDuration=0,extrasDuration=0;
  const deferredSteps={};
  try{
   try{
    await waitForRender(env,wake,{...options,deadlineAt:Math.min(deadlineAt,started+WAKE_TIMEOUT_MS)});
    ready=true;
   }finally{wakeDuration=now()-started;}
   const at=now();
   try{
    const result=await invoke(env,{...options,requestRoot,deadlineAt:deadlineAt-reserve});
    syncStatus=result.status;return result;
   }finally{syncDuration=now()-at;}
  }finally{
   if(ready&&companionEnabled){
    let at=now();try{const r=await invokeCompanion(env,{...options,timeoutMs:remaining(COMPANION_HTTP_MS)});companionStatus=200;deferredSteps.companion=r.deferredSteps;}catch(e){console.error(JSON.stringify({event:'companion_tick_failed',category:e.category??'unknown'}));}finally{companionDuration=now()-at;}
    at=now();try{const r=await invokeExtras(env,{...options,scheduledTime:event.scheduledTime,nonce,timeoutMs:remaining(EXTRAS_HTTP_MS)});extrasStatus=200;deferredSteps.extras=r.deferredSteps;}catch(e){console.error(JSON.stringify({event:'extras_tick_failed',category:e.category??'unknown'}));}finally{extrasDuration=now()-at;}
   }
   if(syncStatus===200&&companionStatus===200&&night){
    const at=now();try{const r=await invokeAnalytics(env,{...options,timeoutMs:remaining(ANALYTICS_HTTP_MS)});analyticsStatus=200;deferredSteps.analytics=r.deferredSteps;}catch(e){console.error(JSON.stringify({event:'night_analytics_failed',category:e.category??'unknown'}));}finally{analyticsDuration=now()-at;}
   }
   console.log(JSON.stringify({event:'scheduled_tick_completed',schedule:event.cron===MORNING_CRON?'morning':'hourly',
    wake_ready:ready,wake_status:wake.http,wake_attempts:wake.attempts,wake_duration_ms:wakeDuration,
    sync_status:syncStatus,companion_status:companionStatus,extras_status:extrasStatus,extras_duration_ms:extrasDuration,companion_duration_ms:companionDuration,deferred_steps:deferredSteps,analytics_status:analyticsStatus,analytics_duration_ms:analyticsDuration,sync_duration_ms:syncDuration,total_duration_ms:now()-started}));
  }
}
export default {
 scheduled(event,env,ctx){ctx.waitUntil(runScheduled(event,env).catch(e=>{console.error(JSON.stringify({event:'briefing_trigger_failed',category:e.category??'unknown',retryable:!e.nonRetryable}));throw e;}));},
 async fetch(request,env={}){
  const path=request?.url?new URL(request.url).pathname:'/';
  if([BUFFER_PATH,BUFFER_PROBE_PATH].includes(path)){
   let binding;try{binding=JSON.parse(env.WHOOP_BUFFER_BINDING??'null');}catch{}
   const handler=createEncryptedWhoopBuffer({approvedPin:APPROVED_WHOOP_BUFFER_PIN,
    configuration:{enabled:env.WHOOP_BUFFER_ENABLED??'off',binding},queue:env.WHOOP_EVENT_BUFFER,triggerSecret:env.BRIEFING_TRIGGER_SECRET,
    assertOperatorProbe:APPROVED_WHOOP_BUFFER_PIN?createWhoopBufferProbeAuthenticator({approvedPin:APPROVED_WHOOP_BUFFER_PIN,secret:env.BRIEFING_TRIGGER_SECRET}):null});
   return handler(request);
  }
  // A mistyped WHOOP URL must never inherit the scheduler's health200.
  if(path.startsWith('/whoop/'))return new Response(JSON.stringify({ok:false}),{status:404,headers:{'content-type':'application/json','cache-control':'no-store'}});
  return new Response(JSON.stringify({ok:true,service:'briefing-scheduler'}),{status:200,headers:{'content-type':'application/json','cache-control':'no-store'}});
 },
};

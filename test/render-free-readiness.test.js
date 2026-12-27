import test from 'node:test';
import assert from 'node:assert/strict';
import {runScheduled,READINESS_CRON,WAKE_TIMEOUT_MS} from '../cloudflare/briefing-scheduler/worker.js';
import {createReleaseAttestation,RELEASE_ATTESTATION_PATH,signReleaseAttestation} from '../src/releaseAttestation.js';
import {createTelegram} from '../src/telegram.js';
import {deliverReport} from '../src/reportDelivery.js';
import {readyRender} from './render-health-fixture.js';

const sha='a'.repeat(40),serviceId='srv-synthetic';
const scheduler={BRIEFING_ENDPOINT_URL:'https://synthetic.invalid/internal/briefing/run',BRIEFING_TRIGGER_SECRET:'s'.repeat(32),
 BRIEFING_RELEASE_SHA:sha,BRIEFING_CONFIG_PROOF:'b'.repeat(64),BRIEFING_EXECUTION_MODE:'OFF',BRIEFING_COMPANION_ENABLED:'on'};
const slot={cron:READINESS_CRON,scheduledTime:Date.UTC(2026,11,28,10,10)};

test('cold Render retries timeout, proxy errors and wrong readiness before touching SYNC',async t=>{
 let at=0,probes=0;
 const calls=[],logs=[];
 t.mock.method(console,'log',line=>logs.push(JSON.parse(line)));
 const options={
  now:()=>at,sleep:async ms=>{at+=ms;},setTimer:()=>null,clearTimer:()=>{},
  signImpl:async()=> 'synthetic',
  fetchImpl:async(url,request)=>{
   const path=new URL(url).pathname;calls.push(path);
   if(path==='/health'){
    assert.equal(request.method,'GET');assert.equal(request.redirect,'manual');assert.equal(request.body,undefined);
    probes++;
    if(probes===1){at+=18_000;throw Error('synthetic connection timeout');}
    if(probes===2)return new Response('proxy',{status:503});
    if(probes===3)return Response.json({ok:true,service:'telegram-webhook',scheduler:'disabled'});
    return readyRender();
   }
   const body=JSON.parse(request.body);at+=500;
   return Response.json({ok:true,phase:body.phase,kind:body.kind,source:'cloudflare',releaseSha:sha,
    syncComplete:true,drainAuthorized:false,result:{settlementState:'FINALIZED_SUCCESS'},failed:0});
  },
 };
 await runScheduled(slot,scheduler,options);
 assert.deepEqual(calls,['/health','/health','/health','/health','/internal/briefing/run','/internal/briefing/companion','/internal/briefing/extras']);
 const summary=logs.find(row=>row.event==='scheduled_tick_completed');
 assert.equal(summary.wake_duration_ms,24_000);
 assert.equal(summary.wake_attempts,4);
 assert.equal(summary.sync_duration_ms,500);
 assert.equal(summary.total_duration_ms,25_500);
 assert.deepEqual([summary.sync_status,summary.companion_status,summary.extras_status],[200,200,200]);
});

test('wake window ends at 90 seconds and never sends an authenticated job request',async t=>{
 let at=0,attempts=0,timer;
 const logs=[];t.mock.method(console,'log',line=>logs.push(JSON.parse(line)));
 await assert.rejects(runScheduled(slot,scheduler,{
  now:()=>at,sleep:async ms=>{at+=ms;},setTimer:(abort,ms)=>{timer={abort,ms};},clearTimer:()=>{},
  fetchImpl:async url=>{
   assert.equal(new URL(url).pathname,'/health');
   attempts++;at+=Math.min(timer.ms,14_000);if(timer.ms<=14_000)timer.abort();
   return new Response('offline',{status:502});
  },
 }),{category:'wake_timeout'});
 assert.ok(attempts>1);
 const [summary]=logs;
 assert.equal(summary.wake_duration_ms,WAKE_TIMEOUT_MS);
 assert.deepEqual([summary.wake_ready,summary.sync_status,summary.companion_status,summary.extras_status],[false,null,null,null]);
});

test('attestation rejects unsigned, expired, replayed, wrong-SHA and excess requests',()=>{
 let time=Date.UTC(2026,11,28),calculated=0;
 const key='1'.repeat(64),proof='2'.repeat(64);
 const environment={WHOOP_RELEASE_ATTESTATION_KEY:key,RENDER_SERVICE_ID:serviceId,RENDER_GIT_COMMIT:sha,PHASE4_RELEASE_SHA:sha};
 const handler=createReleaseAttestation({environment,now:()=>time,readHead:()=>sha,proofFor:()=>{calculated++;return proof;}});
 const request=(n,{target=sha,at=time,identity=serviceId,credential=key}={})=>{
  const timestamp=String(at),nonce=n.toString(16).padStart(32,'0');
  return {method:'POST',url:RELEASE_ATTESTATION_PATH,headers:{
   'x-release-sha':target,'x-release-timestamp':timestamp,'x-release-nonce':nonce,
   'x-release-signature':signReleaseAttestation(credential,{serviceId:identity,sha:target,timestamp,nonce}),
  }};
 };
 assert.equal(createReleaseAttestation({environment:{...environment,WHOOP_RELEASE_ATTESTATION_KEY:null}}),null);
 assert.equal(handler({...request(1),method:'GET'}).status,400);
 assert.equal(handler(request(1,{credential:'f'.repeat(64)})).status,403);
 assert.equal(handler(request(1,{at:time-31_000})).status,403);
 assert.equal(handler(request(1,{identity:'srv-other'})).status,403);
 assert.deepEqual(handler(request(2,{target:'b'.repeat(40)})),{status:409,body:{ok:false}});
 assert.deepEqual(handler(request(1)),{status:200,body:{ok:true,serviceId,sha,proof}});
 assert.equal(handler(request(1)).status,409);
 assert.equal(handler(request(3)).status,200);
 assert.equal(handler(request(4)).status,200);
 assert.equal(handler(request(5)).status,429);
 time+=60_001;
 assert.equal(handler(request(5)).status,200);
 assert.equal(calculated,4);
 assert.equal(createReleaseAttestation({environment,now:()=>time,readHead:()=>'b'.repeat(40),proofFor:()=>assert.fail()})(request(5)).status,409);
});

test('Telegram transport and receipt share an opaque trace, including a lost response',async t=>{
 const logs=[];
 t.mock.method(process.stdout,'write',chunk=>{logs.push(JSON.parse(chunk));return true;});
 const text='private synthetic test text',botToken='synthetic-bot-token',chatId='239183289';
 const db={authorizeReportDelivery:async()=>true,markClaimSent:async()=>true,markClaimAmbiguous:async()=>true};
 const telegram=createTelegram({botToken,chatId,fetchImpl:async()=>Response.json({ok:true,result:{message_id:22119,date:1798387200,chat:{id:Number(chatId),type:'private'}}})});
 const claimKey={userId:'synthetic-individual',reportType:'daily',localDateKey:'2026-12-28'},claim={owner:'synthetic-owner'};
 const result=await deliverReport({db,claimKey,claim,telegram,text});
 assert.equal(result.messageId,22119);
 const trace=logs.filter(row=>row.event.startsWith('telegram_delivery_'));
 assert.deepEqual(trace.map(row=>row.event.replace('telegram_delivery_','')),
  ['request_start','response_headers','response_body_read','response_parsed','ack_valid','receipt_start','receipt_written']);
 assert.equal(new Set(trace.map(row=>row.attempt_id)).size,1);
 assert.doesNotMatch(JSON.stringify(trace),new RegExp([text,botToken,chatId,'22119','synthetic-individual'].join('|')));
 logs.length=0;
 const broken=createTelegram({botToken,chatId,fetchImpl:async()=>new Response('broken response',{status:200})});
 await deliverReport({db,claimKey,claim,telegram:broken,text});
 const failed=logs.filter(row=>row.event.startsWith('telegram_delivery_'));
 assert.ok(failed.some(row=>row.event==='telegram_delivery_response_parse_failed'));
 assert.ok(failed.some(row=>row.event==='telegram_delivery_receipt_written'&&row.outcome==='AMBIGUOUS'));
 assert.ok(!failed.some(row=>row.event==='telegram_delivery_ack_valid'));
});

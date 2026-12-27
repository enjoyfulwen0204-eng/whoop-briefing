import {readyRender} from './render-health-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createStage7Development} from '../src/stage7Development.js';
import {createStage7Runtime} from '../src/stage7Runtime.js';
import {interruptedCorrection,journalEnrollment} from './stage7CorrectionFixture.js';
import {randomUUID} from 'node:crypto';
import worker,{READINESS_CRON,MORNING_CRON} from '../cloudflare/briefing-scheduler/worker.js';
import {createBriefingEndpoint} from '../src/briefingEndpoint.js';
import {journalCronSlot} from '../src/stage7CorrectionRecovery.js';
import {claimedJournalRecoveryTick} from '../src/scheduledJournalRecovery.js';
import {canonicalPhaseRequest,claimPhaseRequest,configurationProof} from '../src/phase4ExecutionStore.js';
import {publicBetaConfiguration} from '../src/publicBetaConfig.js';
import {runningReleaseSha} from '../src/phase4Release.js';
import {runExecutionPhase} from '../src/phase4Execution.js';

test('only the specified tenant and admitted case can resume, and failures stop at three across restarts',async t=>{
  const f=await interruptedCorrection(t);
  const run=(companion,args={})=>companion.recoverCorrection({...f.actor,...args});
  const job=await f.command();
  assert.deepEqual(await run(f.companion,{expectedPurgeId:'wrong-job'}),{status:'NOT_OWNED'});
  await assert.rejects(run(f.companion,{chatId:'456'}),/STAGE7_ACTOR_FENCED/);
  assert.equal((await f.command()).attempt,1);
  assert.deepEqual(await run(f.companion,{expectedPurgeId:job.purge_id}),{status:'RETRY_LATER'});
  assert.deepEqual(await run(f.companion),{status:'RETRY_LATER'});
  assert.equal((await f.command()).attempt,2);
  f.advance(3600000);
  const c=await createStage7Development({...f,...await f.restart()});
  assert.deepEqual(await run(c),{status:'RETRY_STOPPED'});
  await f.allow(); f.advance(3600000);
  assert.deepEqual(await run(c),{status:'RETRY_STOPPED'});
  assert.equal((await f.command()).attempt,3);
  assert.equal(await f.fence(),1);
});

test('the claimed natural SYNC recovers its admitted card before member resource reads, then normal companion expiry deletes it once',async t=>{
  const f=await interruptedCorrection(t);
  await f.allow();
  // Old broad redaction used a different retry counter and error code.
  await f.db.raw.execute("UPDATE health_plaintext_purges SET attempt=8,last_error_code='REDACTION_FAILED' WHERE user_id='a'");
  const environment={...await journalEnrollment(f),BRIEFING_CONTINUATION_SCOPE:'sync'};
  const env={telegramBotToken:'synthetic'};
  const releaseSha=runningReleaseSha(environment);
  const configProof=configurationProof(f.keys,publicBetaConfiguration(environment),environment,releaseSha);
  // The next natural tick can be past the card's three-hour window.
  f.advance(15*3600000);
  const endpointUrl='https://synthetic.invalid/internal/briefing/run',secret='local-synthetic-worker-auth-123456789';
  const minute=journalCronSlot(Date.now()+3600000),tick=minute+2123,origin=minute+7000;
  t.mock.method(Date,'now',()=>origin);
  const calls=[],reads=[];let dispatch;
  const endpoint=createBriefingEndpoint({secret,environment,discoverContinuation:async()=>({status:200,body:{ok:true,state:'NONE',requestBody:null}}),
    runPhase:({request,body})=>runExecutionPhase({db:f.db,keys:f.keys,environment,env,request,body,now:f.now(),
      deps:{runBriefing:async()=>{
        const locked=await f.fence();reads.push(locked);
        if(!locked)await f.db.getAllSyncState('a');
        return {users:1,failed:0,syncComplete:true,syncOutcome:'NO_NEW_DATA_SUCCESS'};
      }}})});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(new URL(url).hostname==='synthetic.invalid'){
      const req={method:options.method,url:new URL(url).pathname,headers:options.headers};
      if(req.url==='/health')return readyRender();
      if(req.url==='/internal/briefing/run'){
        dispatch={req,body:options.body};const malformed={...JSON.parse(dispatch.body),requestId:'p4s1_energy_'+(tick-3600000)+'_'+randomUUID()+'_sync'};
        const forged=await endpoint({...req,headers:{...req.headers,'x-briefing-request-id':malformed.requestId}},canonicalPhaseRequest(malformed));
        assert.equal(forged.status,401);assert.equal(await f.fence(),1);
      }
      const reply=await endpoint(req,options.body);return Response.json(reply.body,{status:reply.status});
    }
    calls.push({method:new URL(url).pathname.split('/').at(-1),body:JSON.parse(options.body)});
    return Response.json({ok:true,result:true});
  });
  const fire=async scheduledTime=>{let work;worker.scheduled({cron:new Date(scheduledTime).getUTCHours()<4?MORNING_CRON:READINESS_CRON,scheduledTime},{
    BRIEFING_ENDPOINT_URL:endpointUrl,BRIEFING_TRIGGER_SECRET:secret,BRIEFING_RELEASE_SHA:releaseSha,BRIEFING_CONFIG_PROOF:configProof,
    BRIEFING_EXECUTION_MODE:'OFF',BRIEFING_CONTINUATION_DISCOVERY:'on',BRIEFING_CONTINUATION_SCOPE:'sync'
  },{waitUntil:promise=>{work=promise;}});
  await work;};
  await fire(tick-3600000);assert.deepEqual(reads,[1]);assert.equal(await f.fence(),1);
  await fire(tick);
  assert.ok(JSON.parse(dispatch.body).requestId.startsWith('p4s1_energy_'+tick+'_'));
  assert.deepEqual(reads,[1,0]);assert.deepEqual(calls,[]);
  assert.equal((await endpoint(dispatch.req,dispatch.body)).status,200);
  assert.deepEqual(reads,[1,0]);
  await f.verify();
  const runtime=await createStage7Runtime({db:f.db,keys:f.keys,environment,env,now:f.now});
  await runtime.tick(f.actor);await runtime.tick(f.actor);
  assert.deepEqual(calls,[{method:'deleteMessage',body:{chat_id:'123',message_id:Number(f.first.editMessageId)}}]);
  assert.equal((await f.readRoot()).state,'EXPIRED');
  await f.verify();
});

test('the server-owned initial claim and its exact natural slot admit recovery; resumed generations, stale roots and invented markers cannot',async t=>{
  const {recoveryFixture,fixtureKeys}=await import('./round4Fixture.js');
  const {db}=await recoveryFixture(t);
  const minute=journalCronSlot(Date.now()+3600000),slot=minute+2123,origin=minute+7000,nonce=randomUUID();
  t.mock.method(Date,'now',()=>origin);
  const base={phase:'SYNC',triggerSource:'cloudflare',releaseSha:runningReleaseSha(),executionMode:'OFF',configProof:'a'.repeat(64)};
  const request={...base,requestId:'p4s1_energy_'+slot+'_'+nonce+'_sync'};
  const claim=r=>claimPhaseRequest(db,r,canonicalPhaseRequest(r),{keys:fixtureKeys});
  const current=await claim(request);
  assert.equal(+claimedJournalRecoveryTick(current,true),slot);
  assert.equal(claimedJournalRecoveryTick(current,false),null);
  await db.raw.execute({sql:'UPDATE phase4_executions SET lease_until=0,deadline_at=0 WHERE execution_id=?',args:[request.requestId]});
  const resumed=await claim(request);
  assert.equal(resumed.generation,2);assert.equal(claimedJournalRecoveryTick(resumed,true),null);
  for(const requestId of ['p4s1_energy_'+(slot-3600000)+'_'+nonce+'_sync','p4s1_energy_'+(slot+60000)+'_'+nonce+'_sync',
    'p4s1_energy_'+(minute+59000)+'_'+nonce+'_sync','p4s1_energy_'+slot+'_synthetic_marker_sync','p4s1_'+nonce+'_sync']){
    assert.equal(claimedJournalRecoveryTick(await claim({...base,requestId}),true),null);
  }
  const normal=await claim({...base,requestId:'energy_'+slot+'_'+randomUUID()+'_sync'});
  assert.equal(+claimedJournalRecoveryTick(normal,false),slot);
  assert.equal(claimedJournalRecoveryTick(normal,true),null);
  assert.equal(claimedJournalRecoveryTick({...normal,workCommitted:true},false),null);
});

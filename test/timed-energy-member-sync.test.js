import {readyRender} from './render-health-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{READINESS_CRON} from '../cloudflare/briefing-scheduler/worker.js';
import {createBriefingEndpoint} from '../src/briefingEndpoint.js';
import {runExecutionPhase} from '../src/phase4Execution.js';
import {configurationProof} from '../src/phase4ExecutionStore.js';
import {publicBetaConfiguration} from '../src/publicBetaConfig.js';
import {runningReleaseSha} from '../src/phase4Release.js';
import {extrasReports} from '../src/timedEnergy.js';
import {energyMemberKey,memberSyncReady} from '../src/timedEnergySync.js';
import {executionReceiptOwners} from '../src/erasureReceiptPlan.js';
import {resolveErasureKv} from '../src/erasureKvOwnership.js';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';
import {bodyInput,seedBodyInput} from './bodyEnergyFixture.js';

const tick=new Date('2026-11-03T07:10:00Z'),now=()=>new Date(+tick+20_000);
const ids=['a','b','c'];
const environment={BODY_ENERGY_ON_DEMAND:'on'};
const releaseSha=runningReleaseSha(environment);

async function fixture(t){
  const f=await syntheticStage7V33Fixture(t,{now});
  await f.db.createUser({id:'c',displayName:'Synthetic C',timezone:'Asia/Taipei',status:'ACTIVE'},{now:now()});
  await f.core.initializeTenant('c','SHADOW');
  for(const [i,id] of ids.entries()){
    await f.db.linkTelegram({userId:id,chatId:String(101+i),now:now()});
    await f.db.ensureOnboarding(id,{state:'READY',now:now()});
    const input=bodyInput({asOf:+tick-60000,days:1});
    input.userId=id;
    for(const rows of [...Object.values(input.sources),input.access,input.sync,input.capabilities]){
      for(const row of rows)row.user_id=id;
    }
    await seedBodyInput(f.db,input);
  }
  const configProof=configurationProof(f.keys,publicBetaConfiguration(environment),environment,releaseSha);
  const sent=[];
  const run=async(request,{beforeSettlement,outcome='REQUIRED_RESOURCE_FAILED',memberResult}={})=>runExecutionPhase({
    request,db:f.db,keys:f.keys,environment,env:{dryRun:true},now:now(),deps:{
      runUser:async({user})=>memberResult?memberResult(user.id):({sync:user.id==='c'?{complete:false,outcome}:
        {complete:true,outcome:'NO_NEW_DATA_SUCCESS'}}),
      runBriefing:async({deps})=>{
        for(const id of ids)await deps.runUser({db:f.db,user:await f.db.getUser(id),now:now()});
        await beforeSettlement?.();
        return {users:3,failed:1,syncComplete:false,syncOutcome:outcome};
      },
    }});
  const ready=async(request,id)=>memberSyncReady({db:f.db,keys:f.keys,user:await f.db.getUser(id),request,now});
  const extras=async request=>{
    const outcomes={};
    for(const id of ids){
      const user=await f.db.getUser(id),input={db:f.db,keys:f.keys,user,request,tick,now,locale:'en',
        enrollment:{eligible:async()=>true,read:async()=>({timedEnergy:true})},
        syncReady:()=>memberSyncReady({db:f.db,keys:f.keys,user,request,now}),
        getBody:async()=>({identityCurrent:async()=>true,inspect:async()=>({healthDate:'2026-11-03',wakeAt:'synthetic',
          identity:[1],calculation:{quality_state:'AVAILABLE',value:50,drivers:{initial_charge:75}}})}),
        telegram:{send:async(_,{authorize})=>{await authorize();sent.push(id);return {sent:true,messageId:100+sent.length};}}};
      outcomes[id]=(await extrasReports(input,{step:(_,fn)=>fn(),predict:async()=>({status:'NOT_DUE'})})).timed_energy;
    }
    return outcomes;
  };
  return {...f,configProof,sent,run,ready,extras};
}

test('a natural tick with one failed SYNC still delivers scheduled energy exactly once to its two ready members',async t=>{
  const f=await fixture(t),calls=[];
  const env={BRIEFING_ENDPOINT_URL:'https://scheduler.invalid/internal/briefing/run',BRIEFING_TRIGGER_SECRET:'s'.repeat(32),
    BRIEFING_RELEASE_SHA:releaseSha,BRIEFING_CONFIG_PROOF:f.configProof,BRIEFING_EXECUTION_MODE:'OFF',BRIEFING_COMPANION_ENABLED:'on'};
  let extrasRequest,outcomes;
  const success=request=>({status:200,body:{ok:true,kind:request.kind,releaseSha,source:'cloudflare',drainAuthorized:false,failed:0}});
  const endpoint=createBriefingEndpoint({secret:env.BRIEFING_TRIGGER_SECRET,environment,
    runPhase:async({request})=>{
      const result=await f.run(request);
      assert.equal(result.status,424);assert.equal(result.body.result.settlementState,'FINALIZED_FAILURE');
      return result;
    },
    runCompanion:async({request})=>success(request),
    runExtras:async({request})=>{extrasRequest=request;outcomes=await f.extras(request);return success(request);},
  });
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const path=new URL(url).pathname;if(path==='/health')return readyRender();
    const request=JSON.parse(options.body);
    calls.push({path,id:request.requestId});
    const http={url:path,method:options.method,headers:Object.fromEntries(new Headers(options.headers))};
    if(path==='/internal/briefing/extras'){
      const changedBody=JSON.stringify({...request,requestId:'energy_'+(+tick)+'_'+crypto.randomUUID()});
      assert.equal((await endpoint(http,changedBody)).status,401);
      assert.equal(extrasRequest,undefined);
    }
    const result=await endpoint(http,options.body);
    return Response.json(result.body,{status:result.status});
  });
  let task;
  worker.scheduled({cron:READINESS_CRON,scheduledTime:+tick},env,{waitUntil:p=>{task=p;}});
  await assert.rejects(task,{category:'sync_incomplete'});
  assert.deepEqual(calls.map(c=>c.path),['/internal/briefing/run','/internal/briefing/companion','/internal/briefing/extras']);
  assert.equal(calls[0].id,calls[2].id+'_sync');
  assert.deepEqual(outcomes,{a:'DELIVERED',b:'DELIVERED',c:'MEMBER_SYNC_NOT_READY'});
  assert.deepEqual(f.sent,['a','b']);
  assert.deepEqual(await f.extras(extrasRequest),{a:'ALREADY_RESERVED',b:'ALREADY_RESERVED',c:'MEMBER_SYNC_NOT_READY'});
  assert.deepEqual(f.sent,['a','b']);

  const keys=ids.map(id=>energyMemberKey(f.keys,id));
  const retained=(await f.db.raw.execute({sql:'SELECT key,value FROM telegram_state WHERE key IN (?,?,?) ORDER BY key',args:keys})).rows;
  assert.equal(retained.length,2);
  const ownership=resolveErasureKv({keys:f.keys,users:ids.map(id=>({id,lifecycle_generation:1})),entries:retained});
  assert.deepEqual([...ownership.owners.get(keys[0])],['a']);assert.deepEqual([...ownership.owners.get(keys[1])],['b']);
  const [execution]=(await f.db.raw.execute({sql:'SELECT * FROM phase4_executions WHERE execution_id=?',args:[calls[0].id]})).rows;
  const receipts=(await f.db.raw.execute({sql:'SELECT * FROM phase4_execution_work_receipts WHERE execution_id=?',args:[calls[0].id]})).rows;
  const owners=executionReceiptOwners({keys:f.keys,users:ids.map(id=>({id,lifecycle_generation:1})),executions:[execution],receipts});
  for(const [i,key] of keys.slice(0,2).entries())assert.equal(owners.get(JSON.parse(retained.find(r=>r.key===key).value).receipt),ids[i]);
  const original=await f.db.getState(keys[1]);
  await f.db.setState(keys[1],'corrupt');
  assert.equal(await f.ready(extrasRequest,'b'),false);
  await f.db.setState(keys[1],await f.db.getState(keys[0]));
  assert.equal(await f.ready(extrasRequest,'b'),false);
  await f.db.setState(keys[1],original);
  assert.equal(await f.ready({...extrasRequest,configProof:'0'.repeat(64)},'a'),false);
  assert.equal(await f.ready({...extrasRequest,requestId:'energy_'+(+tick)+'_'+crypto.randomUUID()},'a'),false);
  assert.equal(await f.ready({...extrasRequest,requestId:extrasRequest.requestId.replace(String(+tick),String(+tick-3600000))},'a'),false);
  await f.db.raw.execute("UPDATE phase4_user_state SET source_generation=source_generation+1 WHERE user_id='a'");
  assert.equal(await f.ready(extrasRequest,'a'),false);
  await f.db.raw.execute("UPDATE phase4_user_state SET source_generation=source_generation-1 WHERE user_id='a'");
  await f.db.raw.execute("UPDATE phase4_user_state SET pending_purge_count=1 WHERE user_id='a'");
  assert.equal(await f.ready(extrasRequest,'a'),false);
  await f.db.raw.execute("UPDATE user_whoop_tokens SET auth_generation=auth_generation+1 WHERE user_id='b'");
  assert.equal(await f.ready(extrasRequest,'b'),false);
});

test('active or indeterminate parents cannot authorize a send with an already committed member marker',async t=>{
  const f=await fixture(t);
  const root='energy_'+(+tick)+'_'+crypto.randomUUID();
  const request={requestId:root+'_sync',phase:'SYNC',executionMode:'OFF',releaseSha,configProof:f.configProof,triggerSource:'cloudflare'};
  const extras={...request,requestId:root};
  const result=await f.run(request,{beforeSettlement:async()=>{
    assert.equal(await f.ready(extras,'a'),false);
    throw Object.assign(Error('COMMIT_INDETERMINATE'),{code:'COMMIT_INDETERMINATE'});
  }});
  assert.notEqual(result.status,200);
  assert.equal(await f.ready(extras,'a'),false);
  assert.ok(await f.db.getState(energyMemberKey(f.keys,'a'))); // a known member alone cannot authorize an unknown parent
});

test('a settled member can receive energy when another times out and the released parent is resumable',async t=>{
  const f=await fixture(t),root='energy_'+(+tick)+'_'+crypto.randomUUID();
  const request={requestId:root+'_sync',phase:'SYNC',executionMode:'OFF',releaseSha,configProof:f.configProof,triggerSource:'cloudflare'};
  const result=await f.run(request,{outcome:'TIMEOUT'});
  assert.notEqual(result.status,200);
  assert.deepEqual(await f.extras({...request,requestId:root}),{a:'DELIVERED',b:'DELIVERED',c:'MEMBER_SYNC_NOT_READY'});
  assert.deepEqual(f.sent,['a','b']);
});

test('fast reconciliation gates the member whose check failed or whose due work is incomplete',async t=>{
  const f=await fixture(t),root='energy_'+(+tick)+'_'+crypto.randomUUID();
  const request={requestId:root+'_sync',phase:'SYNC',executionMode:'OFF',releaseSha,configProof:f.configProof,triggerSource:'cloudflare'};
  const states={
    a:{reconciliation:{due:false,complete:true},errors:[]},
    b:{reconciliation:{due:true,complete:false},errors:[]},
    c:{reconciliation:{due:null,status:'due_check_failed'},errors:[{stage:'fast_reconciliation_due'}]},
  };
  await f.run(request,{outcome:'PARTIAL',memberResult:id=>({...states[id],sync:{complete:true,outcome:'NO_NEW_DATA_SUCCESS'}})});
  assert.deepEqual(await f.extras({...request,requestId:root}),{a:'DELIVERED',b:'MEMBER_SYNC_NOT_READY',c:'MEMBER_SYNC_NOT_READY'});
  assert.deepEqual(f.sent,['a']);
});

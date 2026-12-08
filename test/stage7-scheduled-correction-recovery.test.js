import test from 'node:test';
import assert from 'node:assert/strict';
import {createStage7Development} from '../src/stage7Development.js';
import {createStage7Runtime} from '../src/stage7Runtime.js';
import {interruptedCorrection,journalEnrollment} from './stage7CorrectionFixture.js';
import {configurationProof} from '../src/phase4ExecutionStore.js';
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
  const environment=await journalEnrollment(f);
  const env={telegramBotToken:'synthetic'};
  const releaseSha=runningReleaseSha(environment);
  const configProof=configurationProof(f.keys,publicBetaConfiguration(environment),environment,releaseSha);
  // The next natural tick can be past the card's three-hour window.
  f.advance(15*3600000);
  const request={phase:'SYNC',triggerSource:'cloudflare',requestId:'natural_journal_correction_sync',releaseSha,executionMode:'OFF',configProof};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({method:new URL(url).pathname.split('/').at(-1),body:JSON.parse(options.body)});
    return Response.json({ok:true,result:true});
  });
  let syncRead=false;
  const result=await runExecutionPhase({db:f.db,keys:f.keys,environment,env,request,now:f.now(),
    deps:{runBriefing:async()=>{
      await f.db.getAllSyncState('a');
      syncRead=true;
      return {users:1,failed:0,syncComplete:true,syncOutcome:'NO_NEW_DATA_SUCCESS'};
    }}});
  assert.equal(result.status,200);
  assert.equal(syncRead,true);
  assert.deepEqual(calls,[]);
  await f.verify();
  const runtime=await createStage7Runtime({db:f.db,keys:f.keys,environment,env,now:f.now});
  await runtime.tick(f.actor);await runtime.tick(f.actor);
  assert.deepEqual(calls,[{method:'deleteMessage',body:{chat_id:'123',message_id:Number(f.first.editMessageId)}}]);
  assert.equal((await f.readRoot()).state,'EXPIRED');
  await f.verify();
});

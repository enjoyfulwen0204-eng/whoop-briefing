import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,hypothesis,family} from './stage5AssociationFixture.js';
import {call} from './stage5ClosureFixture.js';
import {finalizedFixtureDrain} from './finalizedStage6Fixture.js';
import {bindProducingExecution} from '../src/phase4ExecutionContext.js';
import {workStepOptions} from '../src/phase4WorkStep.js';
import {hasServingJournalStage5Dependency} from '../src/journalCorrectionStage5.js';
import {invalidateJournalCorrection} from '../src/journalCorrectionAnalytics.js';

test('an authenticated journal association is a Stage 5 dependency only for its published member, generation and source',async t=>{
 const f=await setup(t,{targetVersion:34,days:60,wallClock:Date.parse('2026-09-26T00:00:00Z')});
 await f.stores.release(f.context);f.context=null;
 const at=f.core.timestamp(),userId='a',priorArtifactId=f.factRefs.at(-1).id;
 const before=await f.core.userState(userId),generation=before.source_generation+1;
 const dependency=(extra={})=>hasServingJournalStage5Dependency(f.core,{userId,priorArtifactId,at,generation,...extra});
 const summary=()=>f.stores.withContext('a',{executionMode:'SHADOW'},ctx=>f.stores.betaSummary.readCurrent(ctx,{asOfUtc:at}));
 await finalizedFixtureDrain(f.db,{drain:async()=>{
   await f.stores.withContext('a',{executionMode:'SHADOW'},ctx=>f.core.run(ctx,
     ()=>bindProducingExecution(f.core.client,ctx),workStepOptions('synthetic-journal-correction-publication',
      [ctx.userId,ctx.inputGeneration],{discardResult:true})));
   for(const start of [30,0]){
     const indices=Array.from({length:30},(_,i)=>start+i);
     await call(f,'intelligence','analyzeAssociationFamily',family('synthetic-correction-'+start,hypothesis(f,indices),at));
   }
   await f.db.raw.execute("UPDATE phase4_computation_state SET last_completed_generation=input_generation WHERE user_id='a' AND execution_mode='SHADOW'");
   assert.equal(await dependency(),false,'established producer has not finalized');
   assert.equal((await summary()).insights.length,0);
   return {outcome:'COMPLETE',processedItems:2,completedJobs:1,failedJobs:0,remainingJobs:0,completion:'COMPLETE'};
 }},{});
 assert.ok((await summary()).insights.length>0,'the typed Stage 5 reader displays the authenticated result');
 assert.equal(await dependency(),true);
 assert.equal(await dependency({userId:'b'}),false);
 assert.equal(await dependency({priorArtifactId:'unrelated-fact'}),false);
 assert.equal(await dependency({generation:generation+1}),false,'a previously lagging SHADOW generation is not serving');
 await assert.rejects(f.db.transaction(async()=>{
   await f.db.raw.execute({sql:`UPDATE phase4_user_state SET source_generation=?,purge_generation=purge_generation+1,
      pending_purge_count=1 WHERE user_id=?`,args:[generation,userId]});
   await invalidateJournalCorrection(f.core,{userId,priorArtifactId,priorCategory:'caffeine',healthDate:'2026-09-24',
     at,generation,purgeGeneration:before.purge_generation+1});
 }),{code:'JOURNAL_SHADOW_REBUILD_UNAVAILABLE'});
 assert.deepEqual(await f.core.userState(userId),before);
 assert.ok((await summary()).insights.length>0,'a held correction leaves the serving result and its original receipts intact');
});

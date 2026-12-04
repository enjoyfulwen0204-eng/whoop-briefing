import test from 'node:test';
import assert from 'node:assert/strict';
import {journalFixture} from './retainedProactiveJournalFixture.js';
import {withDurableExecution} from '../src/phase4ExecutionContext.js';
import {request as syncRequest,claim as claimSync,authority} from './v32ReviewFixture.js';

for(const state of ['PROPOSED','FAILED_DEFINITE','DELIVERY_STARTED','AMBIGUOUS','DELIVERED'])test('durable SYNC replay cannot send a retained solo journal: '+state,async t=>{
 const f=await journalFixture(t);
 await f.enableDaily();
 const old=await f.oldSingle(state);
 const claim=await claimSync(f.db,syncRequest()),context={claim,keys:f.keys,pending:new Set(),authority};
 const run=()=>withDurableExecution(context,()=>f.dispatch(old.deliveryId));
 for(let i=0;i<2;i++){
  const result=await run();
  assert.equal(result.status,['PROPOSED','FAILED_DEFINITE'].includes(state)?'SUPPRESSED':state);
 }
 assert.equal(f.provider.calls.length,0);
 const row=(await f.db.raw.execute('SELECT attempt_count,message_id FROM journal_prompt_deliveries')).rows[0];
 assert.equal(row.attempt_count,state==='PROPOSED'?0:1);assert.equal(row.message_id,state==='DELIVERED'?'701':null);
 const day=await f.prepare();assert.equal(day.status,'EXISTING');assert.equal(day.deliveryId,old.deliveryId);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,1);
});

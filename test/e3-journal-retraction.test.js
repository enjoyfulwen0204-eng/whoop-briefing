import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts,callbackFor} from './e3JournalFixture.js';
import {createStage7Development} from '../src/stage7Development.js';
import {createStage7InteractionPrivacy} from '../src/stage7InteractionPrivacy.js';
import {dailyBatch} from '../src/stage7DailyBatch.js';
import {proactiveQuota,proactiveSlotAllowed} from '../src/proactiveQuota.js';

test('batch fact retraction survives an interruption after T0 and resumes the next question without reviving the fact',async t=>{
 const f=await batchFixture(t);let card=await f.tap(f.first,'Yes');
 const fact=(await activeFacts(f))[0];card=await f.tap(card,'Edit');
 const callback=callbackFor(card,'Retract','durable-batch-undo');
 const faulty=await createStage7Development({...f,stores:{...f.stores,privacy:{...f.stores.privacy,
  complete:async()=>{throw Error('SYNTHETIC_CRASH_AFTER_UNDO_T0');},
 }}});
 await assert.rejects(faulty.handle({user:f.user,chatId:'123',callback}),/SYNTHETIC_CRASH_AFTER_UNDO_T0/);
 assert.equal((await f.db.raw.execute("SELECT pending_purge_count n FROM phase4_user_state WHERE user_id='a'")).rows[0].n,1);
 const staged=(await f.db.raw.execute("SELECT * FROM quick_action_interactions WHERE state='CONFIRM' AND json_extract(diagnostics_json,'$.missingCorrection') IS NOT NULL")).rows;
 assert.equal(staged.length,1);assert.equal(staged[0].selected_choice,'SKIPPED');assert.equal(staged[0].note,null);assert.equal(staged[0].logical_fact_id,null);
 const restarted=await f.restart(),c=await createStage7Development({...restarted,db:f.db});
 await c.resumePending({user:f.user,chatId:'123'});
 assert.equal((await f.db.raw.execute("SELECT pending_purge_count n FROM phase4_user_state WHERE user_id='a'")).rows[0].n,0);
 assert.equal((await activeFacts(f)).length,0);assert.equal((await f.db.raw.execute("SELECT count(*) n FROM journal_events WHERE fact_status='SUPERSEDED' AND content_state='REDACTED' AND registered_choice IS NULL")).rows[0].n,1);
 assert.equal((await f.db.raw.execute({sql:'SELECT count(*) n FROM journal_event_tombstones WHERE logical_fact_id=?',args:[fact.logical_fact_id]})).rows[0].n,1);
 const actor=await c.interactions.authenticate({user:f.user,chatId:'123'}),root=await c.interactions.read('a',f.root.interaction_id);
 card=await c.card(actor,root);assert.match(card.text,/2\/3/);assert.equal(card.editMessageId,f.first.editMessageId);
 assert.equal(dailyBatch(root).index,1);assert.equal((await c.interactions.read('a',dailyBatch(root).ids[0])).state,'SKIPPED');
 await c.resumePending({user:f.user,chatId:'123'});assert.match((await c.handle({user:f.user,chatId:'123',callback})).text,/expired/);
 assert.equal((await activeFacts(f)).length,0);
 card=await c.handle({user:f.user,chatId:'123',callback:callbackFor(card,'No','post-undo-second')});
 card=await c.handle({user:f.user,chatId:'123',callback:callbackFor(card,'Skip','post-undo-third')});
 assert.match(card.text,/All 3 questions done/);assert.equal((await activeFacts(f)).length,1);
 assert.notEqual((await activeFacts(f))[0].logical_fact_id,fact.logical_fact_id);
});

test('retracting an explicit missing answer removes its copies and keeps the remaining two slots usable with no fact',async t=>{
 const f=await batchFixture(t),firstId=dailyBatch(f.root).ids[0];
 let card=await f.tap(f.first,'Not sure');card=await f.tap(card,'Edit');
 const editId=dailyBatch(await f.readRoot()).focus,old=callbackFor(card,'Retract','missing-undo');
 card=await f.companion.handle({user:f.user,chatId:'123',callback:old});
 assert.match(card.text,/2\/3/);assert.equal(card.editMessageId,f.first.editMessageId);assert.equal((await activeFacts(f)).length,0);
 for(const id of [firstId,editId]){
  const row=await f.companion.interactions.read('a',id);assert.equal(row.content_state,'REDACTED');assert.equal(row.selected_choice,null);assert.equal(row.note,null);
  assert.equal((await f.db.raw.execute({sql:'SELECT count(*) n FROM journal_callback_tokens WHERE interaction_id=?',args:[id]})).rows[0].n,0);
 }
 assert.match((await f.companion.handle({user:f.user,chatId:'123',callback:old})).text,/expired/);
 card=await f.tap(card,'Not sure');card=await f.tap(card,'Skip');assert.match(card.text,/All 3 questions done/);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
 assert.equal(f.provider.calls.length,1);
});

test('physical privacy redaction of a batch parent fences still-present child tokens and creates no fact',async t=>{
 const f=await batchFixture(t),callback=callbackFor(f.first,'Yes','redacted-parent'),childId=dailyBatch(f.root).ids[0];
 await createStage7InteractionPrivacy(f.core).retract(f.actor.control,f.root);
 assert.equal((await f.readRoot()).content_state,'REDACTED');
 // This deliberately checks the independent child even if it remains retained.
 const child=await f.companion.interactions.read('a',childId);assert.ok(child);
 assert.equal(await f.companion.interactions.resolve(f.actor,callback),null);
 assert.match((await f.companion.handle({user:f.user,chatId:'123',callback})).text,/expired/);
 assert.equal((await activeFacts(f)).length,0);assert.equal(f.provider.calls.length,1);
});

test('three questions share one optional reservation, quiet hours block sending and the second optional send exhausts the daily ceiling',async t=>{
 let now=new Date('2026-09-19T13:50:00Z');
 const f=await batchFixture(t,{now:()=>now,dispatch:false}),request={user:f.user,chatId:'123',deliveryId:f.prepared.deliveryId};
 const quota=()=>proactiveQuota(f.db.raw,{userId:'a',timezone:'Asia/Taipei',now});
 now=new Date('2026-09-19T14:00:00Z');
 assert.equal((await f.dispatcher.dispatch(request)).status,'QUIET_HOURS');assert.equal(f.provider.calls.length,0);
 assert.equal((await quota()).total,0);assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_delivery_attempts')).rows[0].n,0);
 now=new Date('2026-09-20T00:00:00Z');
 assert.equal((await f.dispatcher.dispatch(request)).status,'DELIVERED');assert.equal((await quota()).total,1);
 let card=await f.companion.card(await f.companion.interactions.authenticate({user:f.user,chatId:'123'}),await f.readRoot());
 for(let i=0;i<3;i++)card=await f.tap(card,'Skip');
 assert.equal((await quota()).total,1);assert.equal(f.provider.calls.length,1);
 assert.equal(proactiveSlotAllowed(await quota(),'WEEKLY'),true);
 const base=(await f.db.raw.execute({sql:'SELECT * FROM journal_prompt_deliveries WHERE delivery_id=?',args:[f.prepared.deliveryId]})).rows[0];
 const delivery={...base,delivery_id:f.core.newId(),semantic_key:f.core.newId(),occasion_key:null,kind:'WEEKLY',interaction_id:null,...f.companion.interactions.privacyFields(f.actor.state)};
 await f.companion.interactions.insert('journal_prompt_deliveries',delivery);
 await f.companion.interactions.insert('journal_delivery_attempts',{user_id:'a',delivery_id:delivery.delivery_id,attempt_id:f.core.newId(),attempt_number:1,state:'DELIVERED',started_at:f.core.timestamp()});
 assert.equal((await quota()).total,2);
 assert.equal(proactiveSlotAllowed(await quota(),'DAILY'),false);assert.equal(proactiveSlotAllowed(await quota(),'WEEKLY'),false);
 assert.equal(await f.companion.weekly.optionalSlotAvailable(await f.companion.interactions.authenticate({user:f.user,chatId:'123'}),{kind:'COACH',delivery_id:'synthetic-third'}),false);
});

test('weekly counts exactly three batch answers after an edited missing response, excluding the controller and prior aliases',async t=>{
 let now=new Date('2026-09-19T00:00:00Z');const f=await batchFixture(t,{now:()=>now});
 let card=f.first;for(let i=0;i<3;i++)card=await f.tap(card,'Skip');
 card=await f.tap(card,'Edit');card=await f.tap(card,'Not sure');assert.match(card.text,/All 3 questions done/);
 now=new Date('2026-09-21T04:00:00Z');
 const summary=(await f.companion.weekly.build(await f.companion.interactions.authenticate({user:f.user,chatId:'123'}))).summary;
 assert.equal(summary.startDate,'2026-09-14');assert.equal(summary.endDate,'2026-09-20');
 assert.equal(summary.responses.NOT_SURE,1);assert.equal(summary.responses.SKIPPED,2);assert.equal(summary.responses.NO_RESPONSE,0);
 assert.equal(['YES','NO','NOT_SURE','SKIPPED'].reduce((n,key)=>n+summary.responses[key],0),3);
 assert.equal(summary.responses.NOT_ASKED,6);assert.equal(summary.daysRecorded,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './stage7WeeklyAutomaticFixture.js';
import {createSyntheticJournalTelegram,createStage7Dispatcher} from '../src/stage7Dispatcher.js';
import {createStage7ProductionProvider} from '../src/stage7TransportAuthority.js';

for(const outcome of ['AMBIGUOUS','MALFORMED','FAILED_DEFINITE'])test(`weekly durable settlement preserves ${outcome} without fabricated success`,async t=>{
 const f=await fixture(t),p=await f.prepare(),provider=createSyntheticJournalTelegram({outcomes:[outcome]}),dispatcher=createStage7Dispatcher({...f,provider}),request={...f.request,deliveryId:p.deliveryId};
 const first=await dispatcher.dispatch(request);assert.equal(first.status,outcome==='MALFORMED'?'AMBIGUOUS':outcome);
 const next=await f.prepare();
 if(outcome==='FAILED_DEFINITE'){
  assert.equal(next.deliveryId,p.deliveryId);assert.equal((await dispatcher.dispatch(request)).status,'DELIVERED');assert.equal(provider.calls.length,2);
 }else{
  assert.equal(next.status,'AMBIGUOUS');assert.equal(next.deliveryId,null);assert.equal((await dispatcher.dispatch(request)).status,'AMBIGUOUS');assert.equal(provider.calls.length,1);
 }
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,1);
});

test('weekly privacy lineage retracts the copied summary and preserves its permanent week barrier',async t=>{
 const f=await fixture(t),p=await f.prepare(),row=await f.read(p.deliveryId);
 assert.ok((await f.db.raw.execute({sql:"SELECT 1 FROM phase4_source_links WHERE user_id='a' AND artifact_type='journal_prompt_deliveries' AND artifact_id=? AND source_type='JOURNAL_FACT' AND unlinked_at IS NULL",args:[row.privacy_artifact_id]})).rows.length);
 const edit=await f.tap(f.saved,'Edit');await f.tap(edit,'Retract');
 const after=await f.read(p.deliveryId);assert.equal(after.content_state,'REDACTED');assert.equal(after.payload_json,null);assert.equal(after.schedule_json,null);
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 assert.equal((await dispatcher.dispatch({...f.request,deliveryId:p.deliveryId})).status,'SUPPRESSED');assert.equal(provider.calls.length,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,1);
});

for(const mutation of ['source','preference','enrollment','locale'])test(`weekly final registered-provider fence rejects ${mutation} drift after card selection`,async t=>{
 const f=await fixture(t),p=await f.prepare();let apiCalls=0;
 t.mock.method(globalThis,'fetch',async()=>{apiCalls++;throw Error('SYNTHETIC_NETWORK_FORBIDDEN');});
 const admission=await f.db.admitRuntime(),provider=createStage7ProductionProvider({...f,admission,env:{telegramBotToken:'SYNTHETIC_NOT_A_TOKEN'},userIds:['a'],beforeSend:async authority=>{
  const actor=await f.freshActor(),current=await f.companion.weekly.due(actor,await f.read(p.deliveryId));
  if(current.status!=='READY'||current.projectionDigest!==authority.weeklyProjectionDigest)throw Error('SYNTHETIC_WEEKLY_FINAL_FENCE');
 }});
 const due=f.companion.weekly.due;let selected=false;
 f.companion.weekly.due=async(...args)=>{
  const result=await due(...args);
  if(!selected&&result.status==='READY'){
   selected=true;
   if(mutation==='source')await f.db.raw.execute("UPDATE journal_events SET note='synthetic changed',raw_answer_excerpt='synthetic changed' WHERE user_id='a'");
   if(mutation==='preference'){const prefs=await f.companion.preferences(f.actor);await f.companion.changePreferences(f.actor,prefs,{weekly_enabled:0});}
   if(mutation==='enrollment')await f.db.raw.execute("UPDATE user_onboarding SET state='SYNCING' WHERE user_id='a'");
   if(mutation==='locale')await f.db.setLocale('a','vi',{now:f.core.now()});
  }
  return result;
 };
 const dispatcher=createStage7Dispatcher({...f,provider}),result=await dispatcher.dispatch({...f.request,deliveryId:p.deliveryId});
 assert.equal(result.status,'FAILED_DEFINITE');assert.equal(apiCalls,0);
 assert.equal((await f.db.raw.execute('SELECT state FROM journal_delivery_attempts')).rows[0].state,'FAILED_DEFINITE');
});

test('recovered weekly DELIVERY_STARTED becomes ambiguous and is never replayed',async t=>{
 const f=await fixture(t),p=await f.prepare();
 await f.db.raw.execute({sql:"UPDATE journal_prompt_deliveries SET state='DELIVERY_STARTED' WHERE delivery_id=?",args:[p.deliveryId]});
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 assert.equal((await dispatcher.recover({...f.request,deliveryId:p.deliveryId})).status,'AMBIGUOUS');
 assert.equal((await f.prepare()).status,'AMBIGUOUS');assert.equal((await dispatcher.dispatch({...f.request,deliveryId:p.deliveryId})).status,'AMBIGUOUS');assert.equal(provider.calls.length,0);
});

test('weekly shares the existing two-optional-message daily ceiling with actual Daily delivery',async t=>{
 const f=await fixture(t),provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 await f.core.transaction(async()=>{const prefs=await f.companion.preferences(f.actor);await f.companion.changePreferences(f.actor,prefs,{daily_enabled:1,topics_json:'["caffeine"]'});});
 const daily=await f.companion.prepareAfterBrief({...f.request,healthDay:'2026-09-21'});
 const sent=await dispatcher.dispatch({...f.request,deliveryId:daily.deliveryId});assert.equal(sent.status,'DELIVERED');
 const dailyRow=await f.companion.interactions.read('a',daily.interactionId);let card=await f.companion.card(await f.freshActor(),dailyRow);
 for(let i=0;i<3;i++)card=await f.tap(card,'Not sure');
 const weekly=await f.prepare();assert.equal(weekly.status,'PROPOSED');
 assert.equal((await dispatcher.dispatch({...f.request,deliveryId:weekly.deliveryId})).status,'DELIVERED');assert.equal(provider.calls.length,2);
 const actor=await f.freshActor();
 assert.equal(await f.companion.weekly.optionalSlotAvailable(actor,{kind:'COACH',delivery_id:'synthetic-next-coach'}),false);
 assert.equal(await f.companion.weekly.optionalSlotAvailable(actor,{kind:'WEEKLY',delivery_id:'synthetic-next-weekly'}),false);
 f.setTime('2026-09-22T04:10:00Z');assert.equal(await f.companion.weekly.optionalSlotAvailable(await f.freshActor(),{kind:'WEEKLY',delivery_id:'synthetic-next-weekly'}),true);
});

test('historical optional attempts cannot hide weekly participation beyond the first three rows',async t=>{
 const f=await fixture(t),proposal=await f.prepare(),base=await f.read(proposal.deliveryId);
 // Explicit historical fixture only: adjacent-day identities may share a local
 // day after a timezone edit. This is not a provider acceptance or live receipt.
 for(const [index,kind]of ['DAILY','COACH','DAILY','WEEKLY'].entries()){
  const delivery={...base,delivery_id:f.core.newId(),semantic_key:f.core.newId(),kind,state:'DELIVERED',attempt_count:1,message_id:String(900+index),...f.companion.interactions.privacyFields(f.actor.state)};
  await f.companion.interactions.insert('journal_prompt_deliveries',delivery);
  await f.companion.interactions.insert('journal_delivery_attempts',{user_id:'a',delivery_id:delivery.delivery_id,attempt_id:f.core.newId(),attempt_number:1,state:'DELIVERED',started_at:f.core.timestamp(),settled_at:f.core.timestamp(),message_id:delivery.message_id});
 }
 assert.equal(await f.companion.weekly.optionalSlotAvailable(await f.freshActor(),{kind:'COACH',delivery_id:'synthetic-next-coach'}),false);
 await f.db.raw.execute("UPDATE journal_delivery_attempts SET started_at='2026-09-20T00:00:00Z' WHERE delivery_id IN (SELECT delivery_id FROM journal_prompt_deliveries WHERE kind='WEEKLY')");
 assert.equal(await f.companion.weekly.optionalSlotAvailable(await f.freshActor(),{kind:'COACH',delivery_id:'synthetic-next-coach'}),false,'Daily and Coach also share the two-message ceiling without a weekly attempt');
});

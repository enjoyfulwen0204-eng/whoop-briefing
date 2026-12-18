import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts,callbackFor} from './e3JournalFixture.js';
import {confirmedLegacyBrief} from './confirmedLegacyBriefFixture.js';
import {createStage7Development} from '../src/stage7Development.js';
import {createStage7DailyExpiry,STAGE7_CLOSED_CALLBACK} from '../src/stage7DailyExpiry.js';
import {activeQuestionLane,companionEngagementBusy} from '../src/companionEngagementGuard.js';
import {TOPICS} from '../src/stage7Registry.js';
import {createTelegramApi} from '../src/bot/api.js';

const start=Date.parse('2026-09-19T00:00:00.000Z');
const hour=3600000;
const minute=60000;
const expiry=50*minute;
async function fixture(t,options={}){
  let elapsed=0;
  const f=await batchFixture(t,{ready:true,targetVersion:33,...options,now:()=>new Date(start+elapsed)});
  const gate=createStage7DailyExpiry(f);
  const input={user:f.user,chatId:'123'};
  return {...f,gate,input,at:ms=>{elapsed=ms;},sweep:del=>gate.sweep(input,del)};
}
const never=async()=>assert.fail('unexpected delete request');

async function stageAcceptedYes(f){
  const callback=callbackFor(f.first,'Yes','accepted-before-restart');
  const {row,receipt}=await f.companion.interactions.resolve(f.actor,callback);
  return f.companion.interactions.update(f.actor,row,{state:'CONFIRM',selected_choice:'YES',correction_key:receipt,
    diagnostics_json:JSON.stringify({...JSON.parse(row.diagnostics_json),directAnswer:{tokenRevision:row.revision,action:'YES'},afterSave:null})});
}

test('expiry first recovers a durably accepted answer to the focused question',async t=>{
  const f=await fixture(t);
  await stageAcceptedYes(f);f.at(expiry);
  assert.deepEqual(await f.sweep(async()=>{}),{closed:1,deleted:1,failed:0});
  const facts=await activeFacts(f);
  assert.equal(facts.length,1);assert.equal(facts[0].answer_polarity,'YES');
  assert.equal((await f.readRoot()).state,'EXPIRED');
});

test('an obsolete staged answer cannot stall expiry after another question gained focus',async t=>{
  const f=await fixture(t),row=await stageAcceptedYes(f),root=await f.readRoot();
  const diagnostics=JSON.parse(root.diagnostics_json);
  diagnostics.dailyBatch.focus=diagnostics.dailyBatch.ids[1];
  await f.companion.interactions.update(f.actor,root,{diagnostics_json:JSON.stringify(diagnostics)});
  f.at(expiry);
  assert.deepEqual(await f.sweep(async()=>{}),{closed:1,deleted:1,failed:0});
  const expired=await f.companion.interactions.read('a',row.interaction_id);
  assert.equal(JSON.parse(expired.diagnostics_json).unanswered,true);assert.equal(expired.selected_choice,null);
  assert.equal((await activeFacts(f)).length,0);
});

test('withdrawing an answer independently leaves the tombstone untouched and expires the remaining card',async t=>{
  const f=await fixture(t);
  await f.tap(f.first,'Yes');
  const [fact]=await activeFacts(f),childId=JSON.parse((await f.readRoot()).diagnostics_json).dailyBatch.ids[0];
  const purge=await f.stores.journal.remove(f.actor.control,{logicalFactId:fact.logical_fact_id,idempotencyKey:'independent-withdrawal'});
  await f.stores.privacy.complete(f.actor.control,purge.purgeId);
  const tombstone=async()=>(await f.db.raw.execute({sql:`SELECT content_state,state,revision FROM quick_action_interactions
    WHERE user_id='a' AND interaction_id=?`,args:[childId]})).rows[0];
  const before=await tombstone();assert.equal(before.content_state,'REDACTED');
  f.at(expiry);
  assert.deepEqual(await f.sweep(async authority=>{
    assert.equal(authority.messageId,f.first.editMessageId);assert(await f.gate.authorizeDelete(authority));
  }),{closed:1,deleted:1,failed:0});
  assert.deepEqual(await tombstone(),before);
  assert.equal((await activeFacts(f)).length,0);assert.equal((await f.readRoot()).state,'EXPIRED');
});

test('fifty minutes start at confirmed delivery, even for an existing 48-hour card; preserve accepted and unknown answers',async t=>{
  const f=await fixture(t,{dispatch:false});
  f.at(hour);
  assert.equal((await f.dispatcher.dispatch({...f.input,deliveryId:f.prepared.deliveryId})).status,'DELIVERED');
  let card=await f.companion.card(f.actor,await f.readRoot());
  card=await f.tap(card,'No');
  const before=await activeFacts(f);
  assert.equal(before.length,1);
  f.at(hour+49*minute);assert.deepEqual(await f.sweep(never),{closed:0,deleted:0,failed:0});
  f.at(hour+expiry-1);assert.deepEqual(await f.sweep(never),{closed:0,deleted:0,failed:0});
  f.at(hour+expiry);
  const result=await f.sweep(async authority=>{
    assert.equal(authority.messageId,card.editMessageId);
    assert.equal(await f.gate.authorizeDelete(authority),true);
    assert.equal(await f.gate.authorizeDelete({...authority}),false);
    // The old keyboard is pressed while Telegram is processing deleteMessage.
    assert.equal(await f.companion.handle({...f.input,callback:callbackFor(card,'Yes','during-delete')}),STAGE7_CLOSED_CALLBACK);
  });
  assert.deepEqual(result,{closed:1,deleted:1,failed:0});
  assert.deepEqual(await activeFacts(f),before);
  const root=await f.readRoot(),ids=JSON.parse(root.diagnostics_json).dailyBatch.ids;
  assert.equal(root.state,'EXPIRED');
  const rows=await Promise.all(ids.map(id=>f.companion.interactions.read('a',id)));
  assert.equal(rows[0].state,'COMPLETED');
  for(const row of rows.slice(1)){
    assert.equal(row.state,'EXPIRED');assert.equal(row.selected_choice,null);
    assert.equal(row.logical_fact_id,null);assert.equal(JSON.parse(row.diagnostics_json).unanswered,true);
  }
  assert.equal(await companionEngagementBusy({core:f.core,db:f.db,actor:f.actor}),false);
  assert.equal((await f.companion.prepareAfterBrief({...f.input,healthDay:'2026-09-19'})).status,'EXISTING');
  assert.equal(await f.companion.handle({...f.input,callback:callbackFor(card,'Yes','after-delete')}),STAGE7_CLOSED_CALLBACK);
  assert.deepEqual(await f.sweep(never),{closed:0,deleted:0,failed:0});
});

test('delete failure closes an unanswered card in quiet hours; permits tomorrow and preserves today’s delivery',async t=>{
  const f=await fixture(t,{topics:TOPICS});f.at(14*hour); // 22:00 Taipei
  const api=createTelegramApi({botToken:'local',fetchImpl:async()=>Response.json({
    ok:false,error_code:400,description:'Bad Request: message to delete not found',
  },{status:400})});
  assert.deepEqual(await f.sweep(a=>api.deleteMessage(a.chatId,a.messageId)),{closed:1,deleted:0,failed:1});
  assert.deepEqual(JSON.parse((await f.readRoot()).diagnostics_json).dailyExpiry,{status:'FAILED',reason:'DELETE_MESSAGE_NOT_FOUND'});
  assert.equal((await activeFacts(f)).length,0);
  assert.equal((await f.companion.prepareAfterBrief({...f.input,healthDay:'2026-09-19'})).status,'QUIET_HOURS');
  f.at(24*hour);
  await f.db.raw.execute({sql:`INSERT INTO report_claims(user_id,report_type,local_date,owner,claimed_at,expires_at,lifecycle_generation,delivery_state,telegram_message_id)
    VALUES('a','daily','2026-09-20','synthetic',?,?,?,'DELIVERED',12)`,args:[f.core.timestamp(),f.core.timestamp(),f.user.lifecycleGeneration]});
  await confirmedLegacyBrief(f,{day:'2026-09-20',messageId:12});
  const tomorrow=await f.companion.prepareAfterBrief({...f.input,healthDay:'2026-09-20'});
  assert.equal(tomorrow.status,'PROPOSED');
  assert.notEqual(tomorrow.deliveryId,f.prepared.deliveryId);
});

test('a completely answered card survives cleanup',async t=>{
  const f=await fixture(t);
  let card=f.first;
  for(let i=0;i<3;i++)card=await f.tap(card,'Skip');
  assert.equal((await f.readRoot()).state,'COMPLETED');
  f.at(5*hour);
  assert.deepEqual(await f.sweep(never),{closed:0,deleted:0,failed:0});
});

test('skip today before and after expiry cannot strand or reopen the delivered card',async t=>{
  const f=await fixture(t);
  await f.tap(await f.command(),'Skip today');
  assert.equal((await f.readRoot()).state,'SKIPPED');
  f.at(expiry);
  assert.deepEqual(await f.sweep(async()=>{}),{closed:1,deleted:1,failed:0});
  const expired=await f.readRoot();
  await f.tap(await f.command(),'Skip today');
  assert.equal((await f.readRoot()).state,'EXPIRED');assert.equal((await f.readRoot()).revision,expired.revision);
  assert.equal(await f.companion.handle({...f.input,callback:callbackFor(f.first,'Yes')}),STAGE7_CLOSED_CALLBACK);
});

test('an answer awaiting optional caffeine detail remains a YES with no guessed time of day',async t=>{
  const f=await fixture(t,{topics:['caffeine','stress','sickness'],trackingTopics:['caffeine']});
  const detail=await f.tap(f.first,'Yes');
  assert.match(detail.text,/last caffeine intake/);
  const original=(await activeFacts(f))[0];
  f.at(expiry);
  assert.deepEqual(await f.sweep(async()=>{}),{closed:1,deleted:1,failed:0});
  const [after]=await activeFacts(f);
  assert.equal(after.logical_fact_id,original.logical_fact_id);
  assert.equal(after.answer_polarity,'YES');assert.equal(after.subtype,null);assert.equal(after.revision,original.revision);
});

test('a READY to READY reenrollment change fences deletion of the previous enrollment’s message',async t=>{
  const f=await fixture(t);f.at(expiry);
  let fenced=false;
  const run=await f.sweep(async authority=>{
    assert.equal(await f.gate.authorizeDelete(authority),true);
    await f.db.setOnboardingState('a','SYNCING',{now:new Date(start+expiry+1000)});
    await f.db.setOnboardingState('a','READY',{now:new Date(start+expiry+2000)});
    await assert.rejects(()=>f.gate.authorizeDelete(authority),/STAGE7_ENROLLMENT_FENCED/);
    fenced=true;throw Error('synthetic fenced');
  });
  assert.equal(fenced,true);assert.deepEqual(run,{closed:1,deleted:0,failed:1});
});

test('two independent receivers share a deletion lease; after a lost response the same message can be reconciled',async t=>{
  const f=await fixture(t);f.at(expiry);
  const restarted=await f.restart();
  const other=createStage7DailyExpiry({core:restarted.core,db:f.db,companion:await createStage7Development({...restarted,db:f.db})});
  let first,release,enter;
  const started=new Promise(resolve=>{enter=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const delayed=f.sweep(async authority=>{
    first=authority;assert(await f.gate.authorizeDelete(authority));enter();await hold;
  });
  await started;
  try{
    assert.deepEqual(await other.sweep(f.input,never),{closed:0,deleted:0,failed:0});
    f.at(4*hour);
    const seen=[];
    assert.deepEqual(await other.sweep(f.input,async second=>{
      assert.equal(await other.authorizeDelete(second),true);
      assert.equal(await f.gate.authorizeDelete(first),false);
      seen.push(second.messageId);throw Error('synthetic already removed');
    }),{closed:0,deleted:0,failed:1});
    assert.deepEqual(seen,[first.messageId]);
  }finally{release();await delayed;}
  assert.equal(JSON.parse((await f.readRoot()).diagnostics_json).dailyExpiry.status,'FAILED');
  assert.deepEqual(await other.sweep(f.input,never),{closed:0,deleted:0,failed:0});
});

test('a previous Stage 4 slot stops occupying the journal lane at its own deadline',async t=>{
  const f=await fixture(t);
  await f.db.raw.execute({sql:`INSERT INTO phase4_question_interaction_slots(user_id,execution_mode,state,origin,
    updated_at,reserved_at,revision,lifecycle_generation,auth_generation,question_request_id)
    VALUES('a','SHADOW','RESERVED','PHASE4',?,?,0,1,1,'synthetic-slot')
    ON CONFLICT(user_id,execution_mode) DO UPDATE SET state='RESERVED',origin='PHASE4',revision=revision+1,
    updated_at=excluded.updated_at,reserved_at=excluded.reserved_at,question_request_id=excluded.question_request_id,
    lifecycle_generation=1,auth_generation=1`,args:[f.core.timestamp(),f.core.timestamp()]});
  assert.equal(await activeQuestionLane(f.core,'a'),true);
  f.at(hour);assert.equal(await activeQuestionLane(f.core,'a'),false);
});

test('the first due sweep follows the ten-minute morning cadence and the hourly afternoon cadence',async t=>{
  for(const [name,delivery,slots] of [
    ['morning',1*minute,[10,20,30,40,50,60]],
    ['afternoon',5*hour+15*minute,[6*60+10]],
  ]){
    await t.test(name,async child=>{
      const f=await fixture(child,{dispatch:false});
      f.at(delivery);
      assert.equal((await f.dispatcher.dispatch({...f.input,deliveryId:f.prepared.deliveryId})).status,'DELIVERED');
      const seen=[];
      for(const slot of slots){
        f.at(slot*minute);
        const result=await f.sweep(async()=>seen.push(slot));
        const due=slot*minute-delivery>=expiry;
        assert.deepEqual(result,due?{closed:1,deleted:1,failed:0}:{closed:0,deleted:0,failed:0});
      }
      assert.deepEqual(seen,[slots.at(-1)]);
    });
  }
});

test('unfinished card and preferences explain the one-hour cleanup in all three locales',async t=>{
  for(const [locale,pattern] of [['zh-TW',/約 1 小時/],['en',/about 1 hour/],['vi',/khoảng 1 giờ/]]){
    await t.test(locale,async child=>{
      const f=await fixture(child,{locale});
      assert.match(f.first.text,pattern);
      const prefs=await f.companion.preferences(f.actor);
      const {journalCard}=await import('../src/stage7Cards.js');
      assert.match(journalCard({kind:'PREFERENCES'},{locale,preferences:prefs}).text,pattern);
    });
  }
});
